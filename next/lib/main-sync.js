/**
 * main-sync.js — bring a repo's local `main` up to date with `origin/main`
 * under a per-repo lock (S-865).
 *
 * Several `bl` processes may sync the same checkout at once: `bl run` with
 * several targets starts one child per target, and two stories on one primary
 * repo reach `ensureWorktree` together. Two concurrent `git pull` runs in one
 * repo interleave their writes to `FETCH_HEAD`, and each then fails with
 * `Cannot fast-forward to multiple branches`; concurrent fetches can also
 * collide on a ref lock. So the fetch and the fast-forward run under
 * `<git-common-dir>/bl-main-sync.lock` (shared by the main checkout and its
 * linked worktrees, never inside the working tree), and the fast-forward
 * merges `origin/main` rather than reading `FETCH_HEAD`.
 *
 * The caller decides what each outcome means: `ensureWorktree` refuses to cut
 * a worktree when the fast-forward fails, `cleanupOneRepo` returns
 * `{ ok: false }`; a failed fetch (offline, auth) is a loud warning naming the
 * local `main` commit that is used instead; no `origin` remote is a note.
 *
 * Carried from `src/main-sync.js` (F-135 D4): every line it writes goes
 * through `info` from `stderr.js`, where the original used `console.error`
 * for its warnings and errors.
 */

import { resolve } from 'path';
import { info } from './stderr.js';
import { awaitLock, LockWaitTimeout } from './lock-wait.js';
import { assertHeld, release, tryLockOnce } from './kernel-lock.js';
import { describeExit, git } from './child.js';

export const MAIN_SYNC_LOCK = 'bl-main-sync.lock';
/** The ref that holds `origin`'s `main`: the destination of `MAIN_REFSPEC`. */
export const ORIGIN_MAIN_REF = 'refs/remotes/origin/main';
/**
 * `main` is always fetched by this explicit refspec: `git fetch origin main`
 * updates `origin/main` only when `remote.origin.fetch` happens to cover it,
 * and a configured-refspec fetch (`git fetch --prune origin`) may not fetch
 * `main` at all. Either way the fast-forward would then merge a stale
 * `origin/main` and report `updated`.
 */
export const MAIN_REFSPEC = `+refs/heads/main:${ORIGIN_MAIN_REF}`;
const LOCK_TIMEOUT_MS = 120_000;

/**
 * @typedef {object} MainSyncResult
 * @property {"updated"|"no-remote"|"fetch-failed"|"ahead"|"ff-failed"|"lock-timeout"} state
 *   `updated`: `main` equals `origin/main` now. `no-remote`: there is no
 *   `origin` remote; nothing was fetched. `fetch-failed`: `git fetch` failed
 *   (offline, auth, missing remote path). `ahead` (only with `checkAhead`):
 *   local `main` has commits `origin/main` lacks. `ff-failed`: the fetch
 *   succeeded but `main` cannot be fast-forwarded to `origin/main`.
 *   `lock-timeout`: another live process held the lock for `lockTimeoutMs`.
 * @property {string} [head] short SHA of local `main` after the sync
 *   (`updated`, `fetch-failed`, `ff-failed`, `ahead`).
 * @property {string} [message] git's stderr (`fetch-failed`, `ff-failed`).
 * @property {number} [ahead] commits `main` has beyond `origin/main` (`ahead`).
 * @property {number|string} [holder] PID of the lock's holder (`lock-timeout`).
 * @property {string} [lockPath] the lock file (`lock-timeout`).
 */

/**
 * @typedef {object} MainSyncOptions
 * @property {boolean} [checkAhead=false] after the fetch, refuse with `ahead`
 *   when local `main` has commits `origin/main` lacks (the fast-forward would
 *   fail anyway; the caller wants the clearer "push first" message).
 * @property {boolean} [prune=false] first fetch `origin`'s configured refspecs
 *   with `--prune`, so remote-tracking refs of deleted branches go away too.
 *   `main` is still fetched explicitly afterwards (`--prune` only prunes what
 *   the given refspecs cover, so the two cannot be one fetch).
 * @property {number} [lockTimeoutMs=120000] how long to wait for the lock.
 */

// SIGINT or SIGTERM that ends one of these git children ends `bl`
// (`src/child.js`, F-114 D2): it is not a failed fetch to go on from. A raise
// inside `withMainSyncLock` ends this process, and the kernel frees its lock.

/** The lock file for `repoPath`, in its git common dir. */
export function mainSyncLockPath(repoPath) {
  const r = git(repoPath, ['rev-parse', '--git-common-dir']);
  if (r.status !== 0) {
    throw new Error(`${repoPath} is not a git repository: ${describeExit(r, 'git rev-parse')}`);
  }
  return resolve(repoPath, r.stdout.trim(), MAIN_SYNC_LOCK);
}

/**
 * Throw unless this process holds `repoPath`'s main sync lock (`assertHeld`).
 * Every bl git call that changes the backlog's index, working tree or local
 * `main` in a pull makes this check first (F-126 D1): `store/sync.js`
 * `pullLocked`, under `pullBacklog` and the retry of `pushBacklog`. The
 * network calls of the pull and the push hold no main sync lock (F-227 L2,
 * A1), and change other refs: the fetch of `pullBacklog` moves
 * `refs/remotes/origin/main` and adds the tags that follow the fetched
 * commits, and a push moves `refs/remotes/origin/main`. Git's own ref locks
 * keep those refs right.
 *
 * @param {string} repoPath
 */
export function assertMainSyncLock(repoPath) {
  assertHeld(mainSyncLockPath(repoPath), 'the main sync lock', repoPath);
}

function shortMain(repoPath) {
  const r = git(repoPath, ['rev-parse', '--short', 'main']);
  return r.status === 0 ? r.stdout.trim() : 'unknown';
}

function syncLocked(repoPath, { checkAhead, prune }) {
  if (git(repoPath, ['remote', 'get-url', 'origin']).status !== 0) {
    return { state: 'no-remote' };
  }
  let fetch = prune ? git(repoPath, ['fetch', '--prune', 'origin']) : null;
  if (fetch == null || fetch.status === 0) {
    fetch = git(repoPath, ['fetch', 'origin', MAIN_REFSPEC]);
  }
  if (fetch.status !== 0) {
    return {
      state: 'fetch-failed',
      message: describeExit(fetch, 'git fetch'),
      head: shortMain(repoPath),
    };
  }
  if (checkAhead) {
    const count = git(repoPath, ['rev-list', 'origin/main..main', '--count']);
    const ahead = count.status === 0 ? parseInt(count.stdout, 10) : 0;
    if (ahead > 0) return { state: 'ahead', ahead, head: shortMain(repoPath) };
  }
  const ff = git(repoPath, ['merge', '--ff-only', 'origin/main']);
  if (ff.status !== 0) {
    return {
      state: 'ff-failed',
      message: describeExit(ff, 'git merge'),
      head: shortMain(repoPath),
    };
  }
  return { state: 'updated', head: shortMain(repoPath) };
}

/**
 * Fetch `origin/main` and fast-forward the checked-out `main` of `repoPath` to
 * it, under the per-repo lock. The checkout must be on `main`; callers guard
 * that. Never throws for git failures: they come back as states. A git
 * command ended by SIGINT or SIGTERM is not a state: it ends `bl`
 * (`src/child.js`). Throws when
 * `repoPath` is not a git repository or the lock file cannot be written.
 *
 * @param {string} repoPath
 * @param {MainSyncOptions} [opts]
 * @returns {Promise<MainSyncResult>}
 */
export async function syncMain(repoPath, opts = {}) {
  const { checkAhead = false, prune = false } = opts;
  return withMainSyncLock(repoPath, () => syncLocked(repoPath, { checkAhead, prune }), opts);
}

/**
 * Run `fn` holding `repoPath`'s main sync lock, and return what it returns.
 * When another live process holds the lock for `lockTimeoutMs`, `fn` does
 * not run and the result is `{ state: "lock-timeout", holder, lockPath }`.
 * `bl`'s backlog pull (`store/sync.js` `pullBacklog`) takes it too for its
 * rebase, so the rebase of a pull never interleaves with a `syncMain` of the
 * same checkout. The fetch of a pull holds no lock (F-227 L2), so it can
 * meet the fetch of a `syncMain`: git's own ref lock keeps
 * `refs/remotes/origin/main` right, and the fetch that loses fails.
 *
 * The wait goes through `awaitLock` (`lock-wait.js`, F-105 W1): the first try
 * that finds a live holder says so once on stderr, and Ctrl+C during the wait
 * ends `bl` at once. `fn` stays synchronous (F-105 W4): every caller runs
 * git in it. The lock is a kernel lock (`kernel-lock.js`, F-104): a killed
 * holder leaves none, release closes the descriptor, and the file stays (D3).
 * It is not re-entrant (`tryLockOnce`): two callers in one process take turns
 * as two processes do, and the second says that it waits.
 *
 * @template T
 * @param {string} repoPath
 * @param {() => T} fn
 * @param {{ lockTimeoutMs?: number }} [opts]
 * @returns {Promise<T | { state: "lock-timeout", holder: number|string, lockPath: string }>}
 */
export async function withMainSyncLock(repoPath, fn, opts = {}) {
  const { lockTimeoutMs = LOCK_TIMEOUT_MS } = opts;
  const lockPath = mainSyncLockPath(repoPath);
  const take = () => tryLockOnce(lockPath, `bl main sync ${repoPath}`);
  let handle;
  try {
    ({ taken: handle } = await awaitLock(lockPath, take, { deadlineMs: lockTimeoutMs, announce: info }));
  } catch (e) {
    if (!(e instanceof LockWaitTimeout)) throw e;
    return { state: 'lock-timeout', holder: e.holder, lockPath };
  }
  try {
    return fn();
  } finally {
    release(handle);
  }
}

/**
 * Run the synchronous `fn` holding `repoPath`'s main sync lock, taken with one
 * try (F-126 D7): code that cannot await a lock wait, such as a signal
 * listener, uses it. Returns `{ value }`, what `fn` returned, or `{ holder }`
 * when another process holds the lock and `fn` did not run.
 *
 * @template T
 * @param {string} repoPath
 * @param {() => T} fn
 * @returns {{ value: T } | { holder: number | string }}
 */
export function withMainSyncLockNow(repoPath, fn) {
  const lock = tryLockOnce(mainSyncLockPath(repoPath), `bl main sync ${repoPath}`);
  if (!('taken' in lock)) return { holder: lock.holder };
  try {
    return { value: fn() };
  } finally {
    release(lock.taken);
  }
}

/**
 * `git fetch origin main` into `repoPath`'s `origin/main`, from synchronous
 * code: under the main sync lock taken with one try (`withMainSyncLockNow`),
 * so the fetch never meets the rebase of a pull or a commit of the same
 * checkout (F-126 D1). It can meet the fetch of a pull, which holds no lock
 * (F-227 L2): git's own ref lock keeps `refs/remotes/origin/main` right, and
 * the fetch that loses fails.
 *
 * @param {string} repoPath
 * @param {import('./child.js').ChildOptions} [opts]
 * @returns {{ value: import('child_process').SpawnSyncReturns<string> } | { holder: number | string }}
 */
export function fetchMainNow(repoPath, opts = {}) {
  return withMainSyncLockNow(repoPath, () => git(repoPath, ['fetch', '-q', 'origin', MAIN_REFSPEC], opts));
}

/**
 * Print a `syncMain` result for `label` (a repo path or name) and say whether
 * the caller may go on. `updated` and `no-remote` are notes; `fetch-failed` is
 * a warning that names the local `main` commit used instead; `ahead`,
 * `ff-failed` and `lock-timeout` are errors and return false. A git command
 * ended by SIGINT or SIGTERM gives no result to report: it ends `bl`.
 *
 * @param {MainSyncResult} result
 * @param {string} label
 * @returns {boolean} true when the caller may continue from local `main`.
 */
export function reportMainSync(result, label) {
  const indented = (text) =>
    String(text ?? '')
      .split('\n')
      .map((l) => `  ${l}`)
      .join('\n');
  switch (result.state) {
    case 'updated':
      info(`  main at ${result.head}`);
      return true;
    case 'no-remote':
      info('  (no origin remote — using local main)');
      return true;
    case 'fetch-failed':
      info(`Warning: fetch of origin/main failed in ${label}; continuing from local main at ${result.head}:`);
      info(indented(result.message));
      return true;
    case 'ahead':
      info(`Error: local main is ${result.ahead} commit(s) ahead of origin/main in ${label}.`);
      info('Push your local commits first so the worktree branch has a clean base:');
      info('  git push origin main\n');
      return false;
    case 'ff-failed':
      info(`Error: could not fast-forward main to origin/main in ${label}:`);
      info(indented(result.message));
      return false;
    case 'lock-timeout':
      info(
        `Error: timed out waiting for the main sync lock ${result.lockPath} in ${label} (held by PID ${result.holder}).`,
      );
      return false;
    default:
      info(`Error: unexpected main sync state '${result.state}'.`);
      return false;
  }
}
