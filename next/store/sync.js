/**
 * sync.js — pull the backlog from `origin` and push it back (F-153 D2,
 * Decisions A1 and A5).
 *
 * Carried from `src/backlog-commit.js` (`pullBacklog`, `pullLocked`,
 * `pullUndoable`, `pushBacklog`, `pushIfAhead`, `reportBacklogPull`,
 * `pushWarning`), adapted:
 *
 * - The pull calls `configureMergeDrivers` (`graphs.js`, F-148 D6) before its
 *   rebase, so the graph files merge by key. Any conflict aborts the rebase:
 *   the rewrite's backlog has no generated file to settle by taking a side.
 * - The fetch and the push hold neither the backlog lock nor the main sync
 *   lock while they wait on the network (F-227 L2). A push through
 *   `pushIfAhead` holds the push lock (F-227 A1). A fetch or a push changes
 *   no index, work tree or local branch: it moves `refs/remotes/origin/main`,
 *   and a fetch adds the tags that follow the fetched commits. No store write
 *   and no view reads those refs. Only a pull that may have something to
 *   rebase, or that read a branch other than `main`, takes the backlog lock
 *   and the main sync lock, for its rebase. The retry after a push that
 *   origin refused because it moved pulls the same way.
 * - The fetch and the push get an SSH connect timeout of `CONNECT_TIMEOUT_S`
 *   seconds, unless the operator set an SSH command of their own
 *   (`networkEnv`).
 *
 * A failed pull or push is a warning, and the command goes on from the local
 * backlog. The one exception is a pull that cannot prove that it put the
 * checkout back (`unsafe`): the command does not go on. A backlog with no
 * `origin` remote is pulled and pushed by nobody, and nothing is printed.
 *
 * After each commit, the store write (`write.js`) and `bl sync --commit` start
 * the detached push, `bl-push` (`startPush`, F-227 L3), and do not wait for it.
 * `bl-push` and `bl sync` push through `pushIfAhead`, under the push lock
 * (`PUSH_LOCK_FILE`, F-227 A1), so one clone runs one backlog push at a time.
 * `bl-migrate` pushes through `pushBacklog` and waits for it. The `sync` op
 * and the flow runner pull. No other module runs `git push` or `git rebase` in
 * the backlog. The lock order is the item lock, then the push lock, then the
 * backlog lock, then the main sync lock: a process never takes the push lock
 * while it holds the backlog lock or the main sync lock.
 */

import { createHash } from 'crypto';
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'fs';
import { join } from 'path';
import { BL_PUSH_PATH, describeExit, git as runGit, interruptKept, raiseAfter, startDetached } from '../lib/child.js';
import { recorderKeepDays } from '../lib/command-history.js';
import { heldDescriptor, holderOf } from '../lib/kernel-lock.js';
import { LOCK_DIR, LOCK_FILE, withLock } from '../lib/lock.js';
import { LockWaitTimeout, withFileLock } from '../lib/lock-wait.js';
import {
  MAIN_REFSPEC,
  ORIGIN_MAIN_REF,
  assertMainSyncLock,
  mainSyncLockPath,
  withMainSyncLock,
} from '../lib/main-sync.js';
import { info, warn } from '../lib/stderr.js';
import { configureMergeDrivers } from './graphs.js';

/**
 * How long `ssh` waits to connect to the backlog's remote, in seconds
 * (Decision A5). Without it, `ssh` waits for the TCP connect timeout, about
 * two minutes on Linux, on a network that is half up.
 */
const CONNECT_TIMEOUT_S = 10;

/**
 * The push lock of a backlog clone, backlog-relative (F-227 A1): a backlog
 * push holds it (`pushIfAhead`), so two pushes of one clone never overlap.
 */
export const PUSH_LOCK_FILE = join(LOCK_DIR, 'push.lock');

/** The SSH command of a backlog fetch or push when the operator set none. */
export const SSH_COMMAND = `ssh -o ConnectTimeout=${CONNECT_TIMEOUT_S}`;

/**
 * The environment of every git child of this module: no credential prompt
 * waits, and `git rebase --continue` opens no editor. It is read at each call,
 * so it holds the environment of the moment.
 * @returns {NodeJS.ProcessEnv}
 */
const gitEnv = () => ({ ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true' });

/**
 * `git …args` in the backlog `root`, with `env` (`gitEnv` by default).
 * SIGINT or SIGTERM that ends it ends `bl` (`lib/child.js`, F-114 D2), or,
 * inside `raiseAfter`, once the undo has run.
 * @param {string} root
 * @param {readonly string[]} args
 * @param {NodeJS.ProcessEnv} [env]
 */
const git = (root, args, env = gitEnv()) => runGit(root, args, { env });

/**
 * `git …args` in the backlog `root`, with `env`, for work that a bl lock
 * guards: a push or a step of a pull's rebase. Git gets the descriptor of
 * each lock of `root` that this process holds (the push lock, the backlog
 * lock, the main sync lock; `heldDescriptor`) as its descriptor 3 and up,
 * which its own children inherit. The kernel frees a lock only when every
 * copy of its descriptor is closed, so each lock lasts as long as git runs,
 * also when this process is killed first, for example a `bl-push` (F-227
 * A1). A `bl` process that waits for a lock then waits for git too. Git's
 * automatic maintenance is off for it: its `gc` goes on in the background
 * after git ends, and would keep the locks.
 * @param {string} root
 * @param {readonly string[]} args
 * @param {NodeJS.ProcessEnv} [env]
 */
function lockedGit(root, args, env = gitEnv()) {
  const fds = [join(root, PUSH_LOCK_FILE), join(root, LOCK_FILE), mainSyncLockPath(root)]
    .map(heldDescriptor)
    .filter((fd) => fd !== undefined);
  // One more `-c maintenance.auto=false`, after any that the environment gives already.
  const n = Number(env.GIT_CONFIG_COUNT ?? 0);
  const config = {
    GIT_CONFIG_COUNT: String(n + 1),
    [`GIT_CONFIG_KEY_${n}`]: 'maintenance.auto',
    [`GIT_CONFIG_VALUE_${n}`]: 'false',
  };
  return runGit(root, args, { env: { ...env, ...config }, stdio: ['ignore', 'pipe', 'pipe', ...fds] });
}

/**
 * The environment of a fetch or a push in `root` (Decision A5): `gitEnv`, with
 * `GIT_SSH_COMMAND` set to `SSH_COMMAND` when the operator set no SSH command
 * of their own. Their own is `GIT_SSH_COMMAND`, `core.sshCommand` or
 * `GIT_SSH`, which git reads in that order; git then gets it unchanged.
 * @param {string} root
 * @returns {NodeJS.ProcessEnv}
 */
function networkEnv(root) {
  const env = gitEnv();
  if (env.GIT_SSH_COMMAND || env.GIT_SSH) return env;
  if (git(root, ['config', '--get', 'core.sshCommand'], env).status === 0) return env;
  return { ...env, GIT_SSH_COMMAND: SSH_COMMAND };
}

/**
 * Whether the backlog at `root` is a git repo of its own with an `origin`
 * remote. In a backlog inside another checkout, git would find that
 * checkout's `origin`, so a backlog with no `.git` of its own has none.
 * @param {string} root
 */
const hasOrigin = (root) => existsSync(join(root, '.git')) && git(root, ['remote', 'get-url', 'origin']).status === 0;

/** The branch the backlog has checked out, or `''` on a detached `HEAD`. */
const branchOf = (/** @type {string} */ root) =>
  String(git(root, ['symbolic-ref', '--short', '-q', 'HEAD']).stdout ?? '').trim();

/**
 * A `not-main` pull when the backlog is not on `main`, else null. Off the
 * locks, a read that is not `main` may be another process's rebase, which
 * detaches `HEAD`; a caller acts on it only under the backlog lock and the
 * main sync lock.
 * @param {string} root
 * @returns {BacklogPull | null}
 */
function notOnMain(root) {
  const branch = branchOf(root);
  return branch === 'main' ? null : { state: 'not-main', branch: branch || '(detached HEAD)' };
}

/**
 * The branch and `HEAD` of the backlog at `root`, or `''` when it is no git
 * repo of its own (`hasOrigin`).
 * @param {string} root
 */
const checkoutTip = (root) =>
  existsSync(join(root, '.git'))
    ? `${branchOf(root)} ${String(git(root, ['rev-parse', '-q', '--verify', 'HEAD']).stdout ?? '').trim()}`
    : '';

/**
 * The result of `fn`, which reads the backlog at `root`, from a checkout that
 * no rebase changed while `fn` ran. The rebase of a pull, also the pull of
 * another process's detached push (`pullLocked`), holds the backlog lock. It
 * detaches `HEAD` and leaves the files of `origin/main` in the work tree
 * until it ends. So the branch and `HEAD` are read under the backlog lock,
 * which waits for such a rebase to end, and again after `fn`. When the two
 * reads differ, `fn` runs again. `fn` holds no lock, so it may run gates and
 * other slow checks. A caller that decides from the backlog after a wake reads
 * through it (`runFlow`).
 * @template T
 * @param {string} root
 * @param {() => T | Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function onSettledCheckout(root, fn) {
  for (;;) {
    const before = await withLock(root, () => checkoutTip(root));
    const result = await fn();
    if (checkoutTip(root) === before) return result;
  }
}

/**
 * Why a pull or a push did not go through: another process held the lock
 * file `lockPath` past the wait. Each caller puts its own warning around it.
 * @param {string} lockPath
 * @param {number | string} holder
 */
const lockTimeout = (lockPath, holder) => `timed out waiting for ${lockPath} (PID ${holder})`;

/** `acquireLock`'s exit on a timeout of the backlog lock, inside `withBacklogLocks`. */
class BacklogLockTimeout extends Error {}

/**
 * Run the synchronous `fn` holding the backlog lock, then the main sync lock
 * of `root`, and give what it returns. When either lock stays taken past its
 * wait, `fn` does not run and the result is `{ state: 'lock-timeout',
 * lockPath, holder }`. For the backlog lock, `acquireLock` has then printed
 * the line that names its holder.
 * @template T
 * @param {string} root
 * @param {() => T} fn
 * @returns {Promise<T | { state: 'lock-timeout', lockPath: string, holder: number | string }>}
 */
async function withBacklogLocks(root, fn) {
  try {
    return await withLock(root, async () => await withMainSyncLock(root, fn), {
      exit: () => {
        throw new BacklogLockTimeout();
      },
    });
  } catch (e) {
    if (!(e instanceof BacklogLockTimeout)) throw e;
    const lockPath = join(root, LOCK_FILE);
    return { state: 'lock-timeout', lockPath, holder: holderOf(lockPath) ?? 'unknown' };
  }
}

/**
 * @typedef {object} BacklogPull
 * @property {"no-remote"|"not-main"|"fetch-failed"|"current"|"pulled"|"failed"|"conflict"|"lock-timeout"|"unsafe"} state
 *   `no-remote`: the backlog has no `origin` remote of its own; nothing ran.
 *   `not-main`: the checkout is not on `main`; only the fetch may have run,
 *   and nothing was rebased. `fetch-failed`:
 *   `git fetch` failed (offline, auth). `current`: `origin/main` has nothing
 *   that `main` lacks; the work tree was not touched. `pulled`: rebased onto
 *   `origin/main`. `failed`: the rebase did not start or could not finish,
 *   and the checkout is back as it was. `conflict`: a commit, or the
 *   uncommitted edits, conflicted with `origin/main`; `main` and the edits
 *   are back as they were. `lock-timeout`: another process held the backlog
 *   lock or the main sync lock past its wait. `unsafe`: a pull that did not
 *   go through could not put the checkout back (a rebase still in progress,
 *   `main` moved, unmerged paths, edits left in the stash or changed); no
 *   command may go on from it.
 * @property {string} [before] `HEAD` before the rebase (`pulled`)
 * @property {string} [head] `HEAD` after the rebase (`pulled`)
 * @property {string[]} [paths] the conflicting paths (`conflict`)
 * @property {string} [branch] the checked-out branch (`not-main`)
 * @property {string} [lockPath] the lock file (`lock-timeout`)
 * @property {number|string} [holder] the lock's holder (`lock-timeout`)
 * @property {string} [message] git's output (`fetch-failed`, `failed`,
 *   `conflict`), or what is wrong with the checkout (`unsafe`)
 */

/**
 * Whether `origin/main` holds commits that the local `main` lacks. A count
 * that git cannot give says yes, so the pull goes on under the locks. It
 * counts from the `main` ref, not from `HEAD`: off the locks, another
 * process's rebase may have detached `HEAD` at `origin/main` since the branch
 * was read, and `main` moves only when that rebase ends.
 * @param {string} root
 */
function originBrings(root) {
  const behind = git(root, ['rev-list', '--count', `refs/heads/main..${ORIGIN_MAIN_REF}`]);
  return !(behind.status === 0 && parseInt(behind.stdout, 10) === 0);
}

/**
 * The equivalent of `git pull --rebase --autostash origin main` for the
 * backlog at `root` (F-153 D2, F-227 D2). It fetches `main` by its explicit
 * refspec (`MAIN_REFSPEC`) with no lock held, so another process can commit
 * and read while the fetch waits on the network; two fetches at once leave
 * the ref right, and the one that loses gives `fetch-failed`. When the
 * checkout is on `main` and `origin/main` brings nothing, it gives `current`
 * with no lock. Else it rebases under the backlog lock and the main sync lock
 * (`pullLocked`), which read the branch and the count again. Gives
 * `no-remote` without a fetch. Never throws for a git failure: each comes
 * back as a state.
 * @param {string} root
 * @returns {Promise<BacklogPull>}
 */
export async function pullBacklog(root) {
  if (!hasOrigin(root)) return { state: 'no-remote' };
  const fetch = git(root, ['fetch', '-q', 'origin', MAIN_REFSPEC], networkEnv(root));
  if (fetch.status !== 0) return { state: 'fetch-failed', message: describeExit(fetch, 'git fetch') };
  if (branchOf(root) === 'main' && !originBrings(root)) return { state: 'current' };
  return /** @type {Promise<BacklogPull>} */ (withBacklogLocks(root, () => pullLocked(root)));
}

/**
 * The rebase of a pull, for a caller that holds the backlog lock and the main
 * sync lock (`pullBacklog`), after its fetch. A checkout that is not on
 * `main`, read under the locks or just before the rebase (the operator takes
 * no lock to check out a branch), is `not-main`, and nothing is rebased. When
 * `origin/main` brings nothing (`originBrings`), no rebase runs and no edit is
 * stashed. Else it names the merge drivers
 * (`configureMergeDrivers`) and runs `git rebase --autostash origin/main`.
 * Any conflict aborts the rebase, which puts back the work tree and the
 * stashed edits. When the edits conflict with what was pulled, `main` goes
 * back to where it was and the edits come back from the stash. A pull that
 * does not go through is checked against the state it started from
 * (`restored`), and is `unsafe` when it differs.
 *
 * SIGINT or SIGTERM that ends one of its git children ends `bl` only once the
 * pull returns (`raiseAfter`, F-114 D2a). First the checkout goes back as the
 * pull found it. If that undo leaves the checkout `unsafe`, the pull reports
 * it (`reportPull`) before the raise, because no caller sees the result after
 * it. Throws when this process does not hold the main sync lock.
 * @param {string} root
 * @returns {BacklogPull}
 */
function pullLocked(root) {
  assertMainSyncLock(root);
  return raiseAfter(() => {
    const res = pullUndoable(root);
    if (res.state === 'unsafe' && interruptKept()) reportPull(res, root);
    return res;
  });
}

/** @param {string} root @returns {BacklogPull} */
function pullUndoable(root) {
  const off = notOnMain(root);
  if (off) return off;
  if (!originBrings(root)) return { state: 'current' };
  const before = git(root, ['rev-parse', 'HEAD']).stdout.trim();
  // What a pull that does not go through has to give back.
  const dirty = dirtySnapshot(root);
  const index = indexState(root);
  if (!dirty || index === null) return { state: 'failed', message: 'git status failed' };
  const indexFile = gitPath(root, 'index');
  const indexBytes = indexFile && existsSync(indexFile) ? readFileSync(indexFile) : null;
  const stash = stashTip(root);
  const back = (/** @type {BacklogPull} */ res) => {
    putIndexBack(root, { before, stash, indexFile, indexBytes });
    return restored(root, { before, dirty, index, stash }, res);
  };
  // An interrupt ended a step above (F-114 D2a), so what it read is not to be
  // trusted. Nothing has moved yet: stop before the rebase.
  if (interruptKept()) return { state: 'failed', message: 'interrupted before the rebase' };
  // So the replay merges each graph file by key (F-148 D6).
  configureMergeDrivers(root);
  // The rebase moves the checked-out branch: only `main` may move.
  const moved = notOnMain(root);
  if (moved) return moved;
  const r = lockedGit(root, ['rebase', '--autostash', 'origin/main']);
  if (r.status !== 0) {
    if (!rebaseInProgress(root)) return back({ state: 'failed', message: describeExit(r, 'git rebase') });
    const paths = conflictedPaths(root);
    const abort = lockedGit(root, ['rebase', '--abort']);
    const message =
      describeExit(r, 'git rebase') +
      (abort.status === 0 ? '' : `\n(git rebase --abort also failed: ${describeExit(abort, 'git rebase --abort')})`);
    return back(paths.length === 0 ? { state: 'failed', message } : { state: 'conflict', paths, message });
  }
  let stashed = stashTip(root) !== stash;
  const head = git(root, ['rev-parse', 'HEAD']).stdout.trim();
  if (!stashed && !interruptKept()) return { state: 'pulled', before, head };
  // An interrupt ended a step since the rebase went through (F-114 D2a), so
  // `main` goes back where it was too. The stash is read once more: an
  // interrupted read says nothing.
  if (interruptKept()) stashed = stashTip(root) !== stash;
  // Re-applying the autostash conflicted: git kept the edits in the stash
  // and left conflict markers. Put `main` back where it was and the edits
  // back from the stash; the pulled commits wait for the next pull.
  if (stashed) {
    const paths = conflictedPaths(root);
    const reset = lockedGit(root, ['reset', '-q', '--hard', before]);
    const pop = reset.status === 0 ? lockedGit(root, ['stash', 'pop', '-q', '--index']) : reset;
    return back({
      state: 'conflict',
      paths,
      message:
        pop.status === 0
          ? 'your uncommitted backlog edits conflict with what was pulled'
          : describeExit(pop, 'git stash pop'),
    });
  }
  // The edits are in the work tree: `reset --keep` moves `main` back and
  // keeps them, or refuses, and `restored` then reports the checkout unsafe.
  const reset = lockedGit(root, ['reset', '-q', '--keep', before]);
  return back({
    state: 'failed',
    message: reset.status === 0 ? 'interrupted after the rebase' : describeExit(reset, 'git reset --keep'),
  });
}

/**
 * The paths of `git status --porcelain=v1 -z --untracked-files=all` output. A
 * rename or a copy, in the index column or in the work-tree column, gives its
 * source as the next field; both are returned.
 * @param {string} out
 * @returns {string[]}
 */
export function parsePorcelainZ(out) {
  const fields = String(out ?? '')
    .split('\0')
    .filter((f) => f.length > 0);
  const paths = [];
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    const code = f.slice(0, 2);
    paths.push(f.slice(3));
    if (/[RC]/.test(code)) {
      i += 1;
      if (fields[i]) paths.push(fields[i]);
    }
  }
  return paths;
}

/**
 * The content hash of the backlog file `rel`, or a marker for a path that is
 * absent, not a file or not readable.
 * @param {string} root
 * @param {string} rel
 */
function hashPath(root, rel) {
  const abs = join(root, rel);
  if (!existsSync(abs)) return '(absent)';
  try {
    if (!statSync(abs).isFile()) return '(dir)';
    return createHash('sha1').update(readFileSync(abs)).digest('hex');
  } catch {
    return '(unreadable)';
  }
}

/**
 * Each dirty path of the backlog → its content hash (`hashPath`), or null
 * when `git status` fails.
 * @param {string} root
 * @returns {Map<string, string> | null}
 */
export function dirtySnapshot(root) {
  const r = git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (r.error || r.status !== 0) return null;
  const snap = new Map();
  for (const p of parsePorcelainZ(r.stdout)) snap.set(p, hashPath(root, p));
  return snap;
}

/** Whether a rebase is in progress in the backlog. */
function rebaseInProgress(/** @type {string} */ root) {
  for (const dir of ['rebase-merge', 'rebase-apply']) {
    const r = git(root, ['rev-parse', '--git-path', dir]);
    if (r.status === 0 && existsSync(join(root, r.stdout.trim()))) return true;
  }
  return false;
}

/** The unmerged paths of the backlog's index. */
function conflictedPaths(/** @type {string} */ root) {
  const r = git(root, ['diff', '--name-only', '-z', '--diff-filter=U']);
  return String(r.stdout ?? '')
    .split('\0')
    .filter((p) => p.length > 0);
}

/** The stash's top commit, or `''` when there is none. */
function stashTip(/** @type {string} */ root) {
  return String(git(root, ['rev-parse', '-q', '--verify', 'refs/stash']).stdout ?? '').trim();
}

/** The absolute path of the repo's `.git/<name>`, or null when git cannot say. */
function gitPath(/** @type {string} */ root, /** @type {string} */ name) {
  const r = git(root, ['rev-parse', '--path-format=absolute', '--git-path', name]);
  return r.status === 0 ? r.stdout.trim() : null;
}

/**
 * What the index holds beyond the work tree's content: each entry's mode,
 * blob and stage (`ls-files -s`), each path's status code (staged or not,
 * intent-to-add) and the work tree's file modes (`diff --raw`). Null when
 * git fails.
 * @param {string} root
 */
function indexState(root) {
  const out = [];
  for (const args of [
    ['ls-files', '-s', '-z'],
    ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
    ['diff', '--raw', '-z', '--no-renames'],
  ]) {
    const r = git(root, args);
    if (r.error || r.status !== 0) return null;
    out.push(r.stdout);
  }
  return out.join('\n');
}

/**
 * `git rebase --abort` re-applies the autostash unstaged, so a staged edit,
 * deletion or mode change comes back as a work-tree edit or not at all.
 * Once `main` is back at `before` with the stash as it was, write the
 * pre-pull index back; `restored` then checks it.
 * @param {string} root
 * @param {{ before: string, stash: string, indexFile: string|null, indexBytes: Buffer|null }} start
 */
function putIndexBack(root, { before, stash, indexFile, indexBytes }) {
  if (!indexFile || !indexBytes || rebaseInProgress(root) || stashTip(root) !== stash) return;
  if (String(git(root, ['rev-parse', 'HEAD']).stdout ?? '').trim() !== before) return;
  try {
    writeFileSync(`${indexFile}.bl-pull`, indexBytes);
    renameSync(`${indexFile}.bl-pull`, indexFile);
  } catch {
    // `restored` reports the staged edits as changed.
  }
}

/**
 * @typedef {{ before: string, dirty: Map<string, string>, index: string, stash: string }} PullStart
 *   the checkout as a pull found it
 */

/**
 * `res` when the checkout is back as the pull found it: on `main` at
 * `before`, no rebase in progress, nothing unmerged, the stash as it was, and
 * the same uncommitted edits (by content) and index. Else `unsafe`, naming
 * the first difference.
 * @param {string} root
 * @param {PullStart} start
 * @param {BacklogPull} res
 * @returns {BacklogPull}
 */
function restored(root, start, res) {
  const problem = restoreProblem(root, start);
  if (!problem) return res;
  return { state: 'unsafe', message: res.message ? `${problem}\n${res.message}` : problem };
}

/** @param {string} root @param {PullStart} start @returns {string|null} */
function restoreProblem(root, { before, dirty, index, stash }) {
  if (rebaseInProgress(root)) return 'a rebase is still in progress';
  const branch = branchOf(root);
  if (branch !== 'main') return `HEAD is ${branch || 'detached'}, not main`;
  if (String(git(root, ['rev-parse', 'HEAD']).stdout ?? '').trim() !== before) {
    return `main is no longer at ${before.slice(0, 7)}`;
  }
  if (conflictedPaths(root).length > 0) return 'the index has unmerged paths';
  if (stashTip(root) !== stash) return 'git kept uncommitted edits in the stash (git stash list)';
  const now = dirtySnapshot(root);
  const same = now && now.size === dirty.size && [...dirty].every(([p, h]) => now.get(p) === h);
  if (!same) return 'the uncommitted edits are not as they were before the pull';
  return indexState(root) === index ? null : 'the staged edits are not as they were before the pull';
}

/**
 * Whether `git push`'s stderr says that origin's `main` moved past ours
 * (git's `[rejected] ... (fetch first)` or `(non-fast-forward)`), the one
 * refusal a rebase can fix. A hook's `[remote rejected]`, an auth failure or
 * a network failure is not.
 * @param {unknown} stderr
 */
export function isNonFastForwardRejection(stderr) {
  return /^\s*!\s+\[rejected\].*\((fetch first|non-fast-forward)\)/m.test(String(stderr ?? ''));
}

/**
 * @typedef {object} BacklogPush
 * @property {boolean} pushed
 * @property {boolean} [skipped] no `origin` remote; nothing was pushed
 * @property {string} [error] why the push did not go through: git's output,
 *   or what stopped the rebase before the second push
 * @property {string[]} [paths] the paths that rebase conflicted in
 * @property {string} [branch] the checked-out branch, when it is not `main`
 *   and nothing was pushed
 */

/**
 * `git push -q origin main` in the backlog at `root`, with neither the
 * backlog lock nor the main sync lock held (Decision A5; `pushIfAhead` holds
 * the push lock around it, F-227 A1), so another `bl` process can take the backlog lock and the
 * main sync lock while the push waits on the network. If origin refuses the
 * push because its `main` moved (`isNonFastForwardRejection`) and the
 * checkout is on `main`, it pulls (`pullBacklog`): the fetch with neither of those locks,
 * the rebase onto `origin/main` under the backlog lock and the main sync
 * lock. Then it pushes once more. Any other refusal, and a push that a
 * signal ended, is not retried.
 * Without an `origin` remote nothing is pushed (`skipped`). When the checkout
 * is on another branch or a detached `HEAD`, read under the backlog lock and
 * the main sync lock, nothing is pushed either (`offMain`). A
 * failed push prints its one warning here (`pushWarning`), so no caller
 * repeats it, and never throws: the commit stands, and the next push carries
 * it.
 * Each `git push` keeps the locks that this process holds (`lockedGit`).
 * @param {string} root
 * @returns {Promise<BacklogPush>}
 */
export async function pushBacklog(root) {
  if (!hasOrigin(root)) return { pushed: false, skipped: true };
  // Read off `main`, the branch is read again under the locks (`notOnMain`).
  const off = notOnMain(root) && (await withBacklogLocks(root, () => notOnMain(root)));
  if (off) {
    /** @type {BacklogPush} */
    const res =
      off.state === 'not-main'
        ? offMain(/** @type {string} */ (off.branch))
        : { pushed: false, error: lockTimeout(off.lockPath, off.holder) };
    pushWarning(root, res);
    return res;
  }
  const env = networkEnv(root);
  const r = gitPush(root, env);
  if (r.status === 0) return { pushed: true };
  /** @type {BacklogPush} */
  let res = { pushed: false, error: describeExit(r, 'git push') };
  // git exits 1 when it refuses a push. A push that a signal ended has no exit
  // status: it failed, whatever it wrote. The rebase reads the branch under
  // the locks and runs only on `main` (`pullLocked`).
  if (r.status === 1 && isNonFastForwardRejection(r.stderr)) res = await pushAgain(root, env);
  if (!res.pushed) pushWarning(root, res);
  return res;
}

/**
 * `git push -q origin main` in the backlog at `root`, with `env`, under the
 * locks that this process holds (`lockedGit`): the push lock of `pushIfAhead`
 * lasts as long as the push, also when its `bl-push` is killed while git
 * still runs (F-227 A1).
 * @param {string} root
 * @param {NodeJS.ProcessEnv} env
 */
const gitPush = (root, env) => lockedGit(root, ['push', '-q', 'origin', 'main'], env);

/**
 * A push that did not run because the backlog is on `branch`, not `main`: a
 * commit there is not on `main`, so a push of `main` would not carry it.
 * @param {string} branch
 * @returns {BacklogPush}
 */
const offMain = (branch) => ({ pushed: false, error: 'the backlog is not on main', branch });

/**
 * The retry of a push that origin refused because it moved: the pull
 * (`pullBacklog`), then one more push with neither the backlog lock nor the
 * main sync lock held. A pull that finds
 * `main` already on top of `origin/main` (`current`: another process pulled
 * since the refusal) pushes once more too. A fetch that fails leaves the
 * commit for the next push.
 * @param {string} root
 * @param {NodeJS.ProcessEnv} env  the push's environment (`networkEnv`)
 * @returns {Promise<BacklogPush>}
 */
async function pushAgain(root, env) {
  const pull = await pullBacklog(root);
  if (pull.state === 'not-main') return offMain(/** @type {string} */ (pull.branch));
  if (pull.state !== 'pulled' && pull.state !== 'current') {
    const why = pull.paths?.length
      ? `conflicts in ${pull.paths.join(', ')}`
      : pull.state === 'unsafe'
        ? 'could not put the checkout back'
        : pull.state === 'lock-timeout'
          ? lockTimeout(pull.lockPath, pull.holder)
          : `ended ${pull.state}`;
    return {
      pushed: false,
      error: `origin/main moved and the rebase onto it ${why}${pull.message ? `\n${pull.message}` : ''}`,
      ...(pull.paths ? { paths: pull.paths } : {}),
    };
  }
  const again = gitPush(root, env);
  return again.status === 0 ? { pushed: true } : { pushed: false, error: describeExit(again, 'git push') };
}

/**
 * Push `main` when it holds commits that `origin/main` lacks: `pushBacklog`,
 * under the push lock `PUSH_LOCK_FILE` (F-227 A1) and no other lock. It
 * counts the commits under the push lock, so a process that waited for
 * another's push pushes only what that push did not carry. Gives null when
 * `main` holds none, and `skipped` with no `origin` remote. A clone with no
 * `origin/main` yet (never fetched) pushes with no count. A count that git
 * cannot give is a failed push with its warning, never taken as zero. A wait
 * for the push lock that passes `LOCK_WAIT_MS` is a failed push with its
 * warning too.
 * @param {string} root
 * @returns {Promise<BacklogPush | null>}
 */
export async function pushIfAhead(root) {
  if (!hasOrigin(root)) return { pushed: false, skipped: true };
  try {
    return await withFileLock(join(root, PUSH_LOCK_FILE), 'a backlog push', async () => await pushCounted(root));
  } catch (e) {
    if (!(e instanceof LockWaitTimeout)) throw e;
    /** @type {BacklogPush} */
    const res = { pushed: false, error: lockTimeout(e.lock, e.holder) };
    pushWarning(root, res);
    return res;
  }
}

/**
 * The count and the push of `pushIfAhead`, under the push lock.
 * @param {string} root
 * @returns {Promise<BacklogPush | null>}
 */
async function pushCounted(root) {
  // A clone that has not fetched yet has no `origin/main`, so there is nothing to count against:
  // the push itself finds out what origin lacks (F-227 L3).
  if (git(root, ['show-ref', '--verify', '-q', ORIGIN_MAIN_REF]).status === 1) {
    return await pushBacklog(root);
  }
  const ahead = git(root, ['rev-list', '--count', 'origin/main..main']);
  const count = String(ahead.stdout ?? '').trim();
  // A query that fails or answers something else is not "nothing ahead".
  if (ahead.status !== 0 || !/^\d+$/.test(count)) {
    const why = ahead.status !== 0 ? describeExit(ahead, 'git rev-list') : `git rev-list answered '${count}'`;
    // One line: `pushWarning` would otherwise pick git's `fatal:` line alone.
    const res = {
      pushed: false,
      error: `cannot count the commits origin/main lacks (${why.replace(/\s*\n\s*/g, '; ')})`,
    };
    pushWarning(root, res);
    return res;
  }
  if (count === '0') return null;
  return await pushBacklog(root);
}

/**
 * Start the detached push of the backlog at `root` (F-227 L3, D4): `bl-push`
 * (`BL_PUSH_PATH`) through `startDetached`, which gives it a session of its
 * own and no stdio. It runs `pushIfAhead` and outlives this process. The
 * caller does not wait for the push, only for the start. When this process
 * records (`withRecorder`), `bl-push` gets its `keep_days` and records its
 * git commands too. With no `origin` remote, nothing starts. A process that
 * cannot start gives the warning of a failed push; the commit stays, and the
 * next push carries it.
 * @param {string} root
 * @returns {Promise<void>}
 */
export async function startPush(root) {
  if (!hasOrigin(root)) return;
  const keepDays = recorderKeepDays();
  const args = [BL_PUSH_PATH, root, ...(keepDays === undefined ? [] : [String(keepDays)])];
  try {
    await startDetached(process.execPath, args, root);
  } catch (e) {
    pushWarning(root, { pushed: false, error: `bl-push did not start: ${/** @type {Error} */ (e).message}` });
  }
}

/**
 * Print the one warning of a backlog push that failed: why, in one line, and
 * how to push. A conflict names the pull that settles it.
 * @param {string} root
 * @param {BacklogPush} p
 */
function pushWarning(root, p) {
  if (p.branch !== undefined) {
    warn(`backlog commit not pushed: the backlog is on ${p.branch}, not main, and bl pushes only main`);
    return;
  }
  const lines = String(p.error ?? '').split('\n');
  const why = (
    lines.find((l) => /^\s*!\s|^(error|fatal):|^origin\/main moved|^cannot count/.test(l)) ?? lines[0]
  ).trim();
  if (p.paths?.length) {
    warn(
      `backlog commit not pushed (${why}); rebase aborted, the commit and your edits are as they were. Resolve with: git -C "${root}" pull --rebase --autostash origin main`,
    );
    return;
  }
  warn(
    `backlog commit not pushed (${why}); the next backlog push carries it, or push it now: git -C "${root}" push origin main`,
  );
}

/**
 * Print a `pullBacklog` result. `pulled`, `current` and `no-remote` print
 * nothing. `unsafe` is an error that says the command does not go on; every
 * other state is a warning that it goes on from the local backlog.
 * @param {BacklogPull} res
 * @param {string} root  the backlog, for the command the line gives
 */
export function reportPull(res, root) {
  const local = 'continuing from the local backlog';
  const first = (/** @type {unknown} */ m) =>
    String(m ?? '')
      .trim()
      .split('\n')[0];
  switch (res.state) {
    case 'pulled':
    case 'current':
    case 'no-remote':
      return;
    case 'not-main':
      warn(`backlog is on ${res.branch}, not main; not pulling, ${local}`);
      return;
    case 'fetch-failed':
      warn(`backlog fetch of origin/main failed (${first(res.message)}); ${local}`);
      return;
    case 'conflict':
      warn(
        `backlog pull conflicts with origin/main in ${res.paths?.join(', ')}; rebase aborted, your edits are as they were, ${local}. Resolve with: git -C "${root}" pull --rebase --autostash origin main`,
      );
      return;
    case 'lock-timeout':
      warn(`backlog pull ${lockTimeout(res.lockPath, res.holder)}; ${local}`);
      return;
    case 'unsafe':
      info(
        `error: backlog pull could not put the checkout back (${first(res.message)}); not running the command. Inspect with: git -C "${root}" status`,
      );
      return;
    default:
      warn(`backlog pull failed (${first(res.message)}); ${local}`);
  }
}
