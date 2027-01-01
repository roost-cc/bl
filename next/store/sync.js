/**
 * sync.js — pull the backlog from `origin` and push it back.
 *
 * Carried from `src/backlog-commit.js` (`pullBacklog`, `pullLocked`,
 * `pullUndoable`, `pushBacklog`, `pushIfAhead`, `reportBacklogPull`,
 * `pushWarning`), adapted:
 *
 * - The pull rebases in a temporary worktree that no session reads, then
 *   moves `main` with one `git update-ref`, and the checkout follows, as a
 *   store write does (`follow.js`). So the shared checkout never holds a
 *   rebase: a reader sees `HEAD` on `main`, and each file as it was before
 *   the pull, or as the rebased commit has it. A pull whose commits or whose
 *   changed paths conflict with the checkout changes nothing.
 * - The pull calls `configureMergeDrivers` (`graphs.js`) before its
 *   rebase, so the graph files merge by key. Any other conflict ends the
 *   pull: the rewrite's backlog has no generated file to settle by taking a
 *   side.
 * - The fetch and the push hold neither the backlog lock nor the main sync
 *   lock while they wait on the network. A push through
 *   `pushIfAhead` holds the push lock. A fetch or a push changes
 *   no index, work tree or local branch: it moves `refs/remotes/origin/main`,
 *   and a fetch adds the tags that follow the fetched commits. No store write
 *   and no view reads those refs. Only a pull that may have something to
 *   rebase, or that read a branch other than `main`, takes the backlog lock
 *   and the main sync lock, for its rebase and its move of `main`. The retry
 *   after a push that origin refused because it moved pulls the same way.
 * - The fetch and the push get an SSH connect timeout of `CONNECT_TIMEOUT_S`
 *   seconds, unless the operator set an SSH command of their own
 *   (`networkEnv`).
 *
 * A failed pull or push is a warning, and the command goes on from the local
 * backlog. A backlog with no `origin` remote is pulled and pushed by nobody,
 * and nothing is printed.
 *
 * After each commit, the store write (`write.js`) and `bl sync --commit` start
 * the detached push, `bl-push` (`startPush`), and do not wait for it.
 * `bl-push` and `bl sync` push through `pushIfAhead`, under the push lock
 * (`PUSH_LOCK_FILE`), so one clone runs one backlog push at a time.
 * The `sync` op and the flow runner pull. No other module runs `git push` or
 * `git rebase` in the backlog. The lock order is the item lock, then the push lock, then the
 * backlog lock, then the main sync lock: a process never takes the push lock
 * while it holds the backlog lock or the main sync lock.
 */

import { existsSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  BL_PUSH_PATH,
  describeExit,
  git as runGit,
  gitOut,
  interruptKept,
  raiseAfter,
  startDetached,
} from '../lib/child.js';
import { recorderKeepDays } from '../lib/command-history.js';
import { holderOf, lockedStdio } from '../lib/kernel-lock.js';
import { LOCK_DIR, LOCK_FILE } from '../lib/lock.js';
import { checkedOutBranch, committedBytes, modesOf, moveBranch } from './commit.js';
import {
  FOLLOWS_LATER,
  checkoutBytes,
  followEntry,
  journalAdd,
  journalSettle,
  pathRecord,
  same,
  underBacklogLock,
} from './follow.js';
import { gitList, gitPaths, parsePorcelainZ, within } from './paths.js';
import { digest } from './signatures.js';
import { LockWaitTimeout, withFileLock } from '../lib/lock-wait.js';
import { MAIN_REFSPEC, ORIGIN_MAIN_REF, assertMainSyncLock, withMainSyncLock } from '../lib/main-sync.js';
import { warn } from '../lib/stderr.js';
import { configureMergeDrivers } from './graphs.js';

/**
 * How long `ssh` waits to connect to the backlog's remote, in seconds.
 * Without it, `ssh` waits for the TCP connect timeout, about
 * two minutes on Linux, on a network that is half up.
 */
const CONNECT_TIMEOUT_S = 10;

/**
 * The push lock of a backlog clone, backlog-relative: a backlog
 * push holds it (`pushIfAhead`), so two pushes of one clone never overlap.
 */
export const PUSH_LOCK_FILE = join(LOCK_DIR, 'push.lock');

/** The SSH command of a backlog fetch or push when the operator set none. */
export const SSH_COMMAND = `ssh -o ConnectTimeout=${CONNECT_TIMEOUT_S}`;

/**
 * The environment of every git child of this module: no credential prompt
 * waits, and no git child opens an editor. It is read at each call,
 * so it holds the environment of the moment.
 * @returns {NodeJS.ProcessEnv}
 */
const gitEnv = () => ({ ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true' });

/**
 * `git …args` in the backlog `root`, with `env` (`gitEnv` by default).
 * SIGINT or SIGTERM that ends it ends `bl` (`lib/child.js`), or,
 * inside `raiseAfter`, once the pull has returned.
 * @param {string} root
 * @param {readonly string[]} args
 * @param {NodeJS.ProcessEnv} [env]
 */
const git = (root, args, env = gitEnv()) => runGit(root, args, { env });

/**
 * `git …args` in the backlog `root`, with `env`, for work that the push lock
 * guards: a push. When this process holds the push lock of `root`, git gets
 * its descriptor (`heldDescriptor`) as its descriptor 3, which its own
 * children inherit. The kernel frees a lock only when every copy of its
 * descriptor is closed, so the lock lasts as long as git runs, also when this
 * process is killed first, for example a `bl-push`. A `bl` process that waits
 * for the push lock then waits for git too. Git's automatic maintenance is off
 * for it: its `gc` goes on in the background after git ends, and would keep
 * the lock.
 * @param {string} root
 * @param {readonly string[]} args
 * @param {NodeJS.ProcessEnv} [env]
 */
function lockedGit(root, args, env = gitEnv()) {
  // One more `-c maintenance.auto=false`, after any that the environment gives already.
  const n = Number(env.GIT_CONFIG_COUNT ?? 0);
  const config = {
    GIT_CONFIG_COUNT: String(n + 1),
    [`GIT_CONFIG_KEY_${n}`]: 'maintenance.auto',
    [`GIT_CONFIG_VALUE_${n}`]: 'false',
  };
  return runGit(root, args, { env: { ...env, ...config }, stdio: lockedStdio([join(root, PUSH_LOCK_FILE)]) });
}

/**
 * The environment of a fetch or a push in `root`: `gitEnv`, with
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

/**
 * A `not-main` pull when the backlog is not on `main`, else null. Off the
 * locks, a read that is not `main` may be a passing state, such as a rebase
 * by hand; a caller acts on it only under the backlog lock and the main sync
 * lock. When git fails to read the branch, it gives `failed` with git's
 * message.
 * @param {string} root
 * @returns {BacklogPull | null}
 */
function notOnMain(root) {
  let branch;
  try {
    branch = checkedOutBranch(root);
  } catch (e) {
    return { state: 'failed', message: /** @type {Error} */ (e).message };
  }
  return branch === 'main' ? null : { state: 'not-main', branch: branch || '(detached HEAD)' };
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
 * the line that names its holder. The finish of a journal that a killed `bl`
 * left (`underBacklogLock`) throws for its own failures, a timeout of the main
 * sync lock in it too.
 * @template T
 * @param {string} root
 * @param {() => T} fn
 * @returns {Promise<T | { state: 'lock-timeout', lockPath: string, holder: number | string }>}
 */
async function withBacklogLocks(root, fn) {
  try {
    return await underBacklogLock(root, async () => await withMainSyncLock(root, fn), {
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
 * @property {"no-remote"|"not-main"|"fetch-failed"|"current"|"pulled"|"failed"|"conflict"|"lock-timeout"} state
 *   `no-remote`: the backlog has no `origin` remote of its own; nothing ran.
 *   `not-main`: the checkout is not on `main`; only the fetch may have run,
 *   and nothing was rebased. `fetch-failed`:
 *   `git fetch` failed (offline, auth). `current`: `origin/main` has nothing
 *   that `main` lacks; the work tree was not touched. `pulled`: `main` is
 *   rebased onto `origin/main`, and the checkout followed it. `failed`: the
 *   rebase did not start or could not finish, and nothing was changed.
 *   `conflict`: a commit conflicted with `origin/main`, or an uncommitted
 *   edit or an untracked file is in a path that the pull changes; nothing
 *   was changed. `lock-timeout`: another process held the backlog lock or
 *   the main sync lock past its wait.
 * @property {string} [before] `main` before the pull (`pulled`)
 * @property {string} [head] `main` after the pull, the rebased commit (`pulled`)
 * @property {string[]} [paths] the conflicting paths (`conflict`)
 * @property {string} [branch] the checked-out branch (`not-main`)
 * @property {string} [lockPath] the lock file (`lock-timeout`)
 * @property {number|string} [holder] the lock's holder (`lock-timeout`)
 * @property {string} [message] git's output (`fetch-failed`, `failed`,
 *   `conflict`)
 */

/**
 * Whether `origin/main` holds commits that the local `main` lacks. A count
 * that git cannot give says yes, so the pull goes on under the locks. It
 * counts from the `main` ref, which a pull moves, not from `HEAD`: a rebase
 * by hand may have detached `HEAD` since the branch was read.
 * @param {string} root
 */
function originBrings(root) {
  const behind = git(root, ['rev-list', '--count', `refs/heads/main..${ORIGIN_MAIN_REF}`]);
  return !(behind.status === 0 && parseInt(behind.stdout, 10) === 0);
}

/**
 * The equivalent of `git pull --rebase origin main` for the backlog at
 * `root`, with the rebase in a temporary worktree. It fetches `main` by its explicit
 * refspec (`MAIN_REFSPEC`) with no lock held, so another process can commit
 * and read while the fetch waits on the network; two fetches at once leave
 * the ref right, and the one that loses gives `fetch-failed`. When the
 * checkout is on `main` and `origin/main` brings nothing, it gives `current`
 * with no lock. Else it rebases under the backlog lock and the main sync lock
 * (`pullLocked`), which read the branch and the count again. Gives
 * `no-remote` without a fetch. Never throws for a failure of the pull before
 * `main` moves, of a git child or of a file read: each comes back as a state.
 * The follow after `main`
 * moved throws when it fails (`followEntry`), and so does a move of `main`
 * whose outcome bl cannot know (the code `EUNCERTAIN`, `moveBranch`): its
 * journal entry stays. The finish of a journal that a
 * killed `bl` left, under the backlog lock (`underBacklogLock`), throws for a
 * git failure of its follow, or when the main sync lock stays taken past its
 * wait.
 * @param {string} root
 * @returns {Promise<BacklogPull>}
 */
export async function pullBacklog(root) {
  if (!hasOrigin(root)) return { state: 'no-remote' };
  const fetch = git(root, ['fetch', '-q', 'origin', MAIN_REFSPEC], networkEnv(root));
  if (fetch.status !== 0) return { state: 'fetch-failed', message: describeExit(fetch, 'git fetch') };
  if (notOnMain(root) === null && !originBrings(root)) return { state: 'current' };
  return /** @type {Promise<BacklogPull>} */ (withBacklogLocks(root, () => pullLocked(root)));
}

/**
 * The rebase of a pull, for a caller that holds the backlog lock and the main
 * sync lock (`pullBacklog`), after its fetch. A checkout that is not on
 * `main`, read under the locks, is `not-main`, and nothing is rebased. When
 * `origin/main` brings nothing (`originBrings`), no rebase runs. Else:
 *
 * 1. It rebases `main` onto `origin/main` in a temporary worktree (`rebased`).
 *    A rebase that stops gives `conflict` or `failed`, and the checkout, its
 *    index and `main` were never touched.
 * 2. For each path that differs between `main` and the rebased commit, it
 *    compares the checkout and its index with `main` (`pullReady`). An
 *    uncommitted edit, or an untracked file where the pull adds one, gives
 *    `conflict` with those paths, and `main` does not move. A git child or a
 *    file read that fails up to here gives `failed`.
 * 3. It notes in the journal the rebased commit and, for each such path, the
 *    hash of what the checkout holds (`journalAdd`). Then it moves `main` with
 *    one `git update-ref`, and the checkout follows (`followEntry`).
 *
 * So a reader of the checkout sees `HEAD` on `main`, and each file as it was
 * before the pull until the follow replaces it. A `bl` that a kill ends
 * after `main` moved leaves the journal entry, and the next `bl` command
 * finishes the follow.
 *
 * SIGINT or SIGTERM that ends one of its git children ends `bl` only once the
 * pull returns (`raiseAfter`). Before `main` moves, the pull removes the
 * temporary worktree and gives `failed`; after it, the follow ends first.
 * Throws when this process does not hold the main sync lock.
 * @param {string} root
 * @returns {BacklogPull}
 */
function pullLocked(root) {
  assertMainSyncLock(root);
  return raiseAfter(() => pullUndoable(root));
}

/** @param {string} root @returns {BacklogPull} */
function pullUndoable(root) {
  /** @type {BacklogPull | { before: string, head: string, files: Record<string, string|null> }} */
  let ready;
  try {
    ready = pullReady(root);
  } catch (e) {
    // A git child or a file read that fails before `main` moves changes nothing.
    return { state: 'failed', message: /** @type {Error} */ (e).message };
  }
  if ('state' in ready) return ready;
  const { before, head, files } = ready;
  try {
    moveBranch(root, 'refs/heads/main', head, before, 'bl pull', () => FOLLOWS_LATER);
  } catch (e) {
    // `main` may hold the rebased commit: its journal entry stays for the next take of the lock.
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'EUNCERTAIN') throw e;
    journalSettle(root, head, []);
    return { state: 'failed', message: /** @type {Error} */ (e).message };
  }
  followEntry(root, head, files);
  return { state: 'pulled', before, head };
}

/**
 * Steps 1 and 2 of `pullLocked`, and the journal entry of step 3: gives
 * `main` before the pull, the rebased commit and the journal's `files`, or the
 * state that ends the pull. A path is edited when `git status` lists it, a
 * path inside it or a directory that holds it: a change in the index or the
 * work tree, of the bytes, the mode or the kind of entry, or an untracked
 * file. A path is edited too when the regular file at it holds other bytes
 * than `main` holds there, or `main` has none: an edit that git status does
 * not list, such as one that git ignores. The journal notes the hash of the
 * bytes that this compare read. Throws when a git child or a file read
 * fails; `main` has not moved.
 * @param {string} root
 * @returns {BacklogPull | { before: string, head: string, files: Record<string, string|null> }}
 */
function pullReady(root) {
  const off = notOnMain(root);
  if (off) return off;
  if (!originBrings(root)) return { state: 'current' };
  // An interrupt ended a step above, so what it read is not to be trusted.
  if (interruptKept()) return { state: 'failed', message: 'interrupted before the rebase' };
  const before = gitOut(root, ['rev-parse', 'refs/heads/main']);
  const rebase = rebased(root);
  if (!('head' in rebase)) return rebase;
  const { head } = rebase;
  const changed = gitPaths(root, ['diff', '--name-only', '-z', '--no-renames', before, head]);
  const listed = parsePorcelainZ(gitList(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']));
  const modes = modesOf(root, before, changed);
  /** @type {Record<string, string|null>} */
  const files = pathRecord();
  const edited = changed.filter((path) => {
    // The bytes that the journal notes are the bytes compared with `main`: an edit that git status does
    // not list counts, and one saved after this read makes the follow hold the file.
    const now = checkoutBytes(root, path);
    files[path] = now ? digest(now) : null;
    if (listed.some((p) => within(p, path) || within(path, p))) return true;
    // A directory, a link or a file under a file: the follow compares it when it reaches it.
    if (now === undefined) return false;
    if (!modes.has(path)) return now !== null;
    return modes.get(path) === undefined || !same(now, committedBytes(root, path, before));
  });
  if (edited.length > 0) {
    return {
      state: 'conflict',
      paths: edited,
      message: 'your uncommitted backlog edits conflict with what was pulled',
    };
  }
  // An interrupt ended a step of the rebase or of the compare: `main` does not move.
  if (interruptKept()) return { state: 'failed', message: 'interrupted before main moved' };
  journalAdd(root, { commit: head, files });
  return { before, head, files };
}

/**
 * Rebase `main` of the backlog `root` onto `origin/main` in a temporary
 * worktree: a new directory under the system's temporary directory, checked
 * out at `main` with `HEAD` detached and no hook. No session reads it, so the
 * shared checkout never holds a rebase, and a git child that outlives a killed
 * `bl` changes only that worktree. Its graph files merge by key
 * (`configureMergeDrivers`). Gives the rebased commit, or `conflict` with the
 * unmerged paths, or `failed`. The worktree is removed in each case. A
 * worktree that a killed `bl` left is dropped from git's list by the `git
 * worktree prune` of a later pull once the system removed its directory.
 * @param {string} root
 * @returns {{ head: string } | BacklogPull}
 */
function rebased(root) {
  git(root, ['worktree', 'prune']);
  const dir = mkdtempSync(join(tmpdir(), 'bl-pull-'));
  try {
    const add = git(root, [
      '-c',
      'core.hooksPath=/dev/null',
      'worktree',
      'add',
      '-q',
      '--detach',
      dir,
      'refs/heads/main',
    ]);
    if (add.status !== 0) return { state: 'failed', message: describeExit(add, 'git worktree add') };
    configureMergeDrivers(root);
    // `--no-update-refs`: no branch but the detached `HEAD` moves in the rebase.
    const r = git(dir, ['rebase', '--no-update-refs', 'origin/main']);
    if (r.status !== 0) {
      const paths = gitPaths(dir, ['diff', '--name-only', '-z', '--diff-filter=U']);
      const message = describeExit(r, 'git rebase');
      return paths.length === 0 ? { state: 'failed', message } : { state: 'conflict', paths, message };
    }
    return { head: gitOut(dir, ['rev-parse', 'HEAD']) };
  } finally {
    git(root, ['worktree', 'remove', '--force', dir]);
    // The directory of a `git worktree add` that failed.
    rmSync(dir, { recursive: true, force: true });
  }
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
 * backlog lock nor the main sync lock held (`pushIfAhead` holds
 * the push lock around it), so another `bl` process can take the backlog lock and the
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
 * Each `git push` keeps the push lock that this process holds (`lockedGit`).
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
        : { pushed: false, error: off.state === 'failed' ? off.message : lockTimeout(off.lockPath, off.holder) };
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
 * push lock that this process holds (`lockedGit`): the push lock of `pushIfAhead`
 * lasts as long as the push, also when its `bl-push` is killed while git
 * still runs.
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
 * under the push lock `PUSH_LOCK_FILE` and no other lock. It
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
  // the push itself finds out what origin lacks.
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
 * Start the detached push of the backlog at `root`: `bl-push`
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
      `backlog commit not pushed (${why}); nothing was changed, the commit and your edits are as they were. Resolve with: git -C "${root}" pull --rebase --autostash origin main`,
    );
    return;
  }
  warn(
    `backlog commit not pushed (${why}); the next backlog push carries it, or push it now: git -C "${root}" push origin main`,
  );
}

/**
 * Print a `pullBacklog` result. `pulled`, `current` and `no-remote` print
 * nothing. Every other state is a warning that the command goes on from the
 * local backlog.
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
        `backlog pull conflicts with origin/main in ${res.paths?.join(', ')}; nothing was changed, your edits are as they were, ${local}. Resolve with: git -C "${root}" pull --rebase --autostash origin main`,
      );
      return;
    case 'lock-timeout':
      warn(`backlog pull ${lockTimeout(res.lockPath, res.holder)}; ${local}`);
      return;
    default:
      warn(`backlog pull failed (${first(res.message)}); ${local}`);
  }
}
