/**
 * commit.js — commit exactly a list of backlog paths, or exactly a set of texts.
 *
 * Two builds make the tree of a commit in a temporary index that starts as
 * `HEAD`:
 *
 * - `commitPaths` takes, for each file under `<paths>`, what is on disk, as
 *   `git commit -- <paths>` does, and checks the tree against the texts the
 *   caller wrote. What the operator staged for another path stays staged and
 *   out of the commit. After the move of `main`, it sets the index entries of
 *   `<paths>` to the commit with one `git reset`.
 * - `commitTexts` takes the texts it is given, and reads no checkout file of
 *   their paths. It changes no checkout file and no index entry: the caller
 *   makes the checkout follow the commit.
 *
 * Both then share one end (`commitBuilt`): the trailers, `git commit-tree`, the
 * caller's callback, and the move of `main` in one compare-and-swap (`git
 * update-ref <branch> <new> <parent>`), under the main sync lock
 * (`lib/main-sync.js` `withMainSyncLock`), a kernel lock that a killed process
 * does not leave. bl holds no git lock file across a commit: each git command
 * takes and drops its own, so a `bl` that is killed during a commit leaves
 * none that blocks the next one. A commit that fails its check never reaches
 * `main`, so nothing is ever undone, and a kill at any point leaves no rejected
 * commit on `main`. No git commit hook runs. A tree that is the tree of `HEAD`
 * makes no commit. The callers start the detached push after they release
 * their locks (`sync.js` `startPush`).
 *
 * A backlog that is not a git repo of its own is an error; today's no-repo
 * mode is not carried. Both builds refuse, before they build anything, when
 * `HEAD` of the backlog is on no branch, as in a rebase or a `git checkout
 * --detach` that a person did not end: a commit there is on no branch, and the
 * end or the abort of the rebase drops it. A checkout of another branch is
 * not refused; the commit stays on that branch. The move names the branch
 * that `HEAD` named at the check, not `HEAD`, so the commit is on that branch
 * also when a person detaches `HEAD` after the check. The store write
 * (`write.js`) calls `commitTexts`, and `sync --commit`
 * (`commands/ops/sync.js`) calls `commitPaths`.
 */

import { existsSync, lstatSync, mkdtempSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, relative } from 'path';
import { describeExit, git, gitOut } from '../lib/child.js';
import { lockedStdio } from '../lib/kernel-lock.js';
import { LOCK_FILE } from '../lib/lock.js';
import { mainSyncLockPath, withMainSyncLock } from '../lib/main-sync.js';
import { shellWord } from '../lib/shell-word.js';
import { tryWarn } from '../lib/stderr.js';
import { gitList, literal } from './paths.js';

/**
 * The keys of bl's commit trailers: the item,
 * the flow and the step. The store write, the flow runner and the history
 * reader name them only through here.
 */
export const TRAILER = Object.freeze({ item: 'Bl-Item', flow: 'Bl-Flow', step: 'Bl-Step' });

/**
 * Commit `paths` in one commit with `message` and one trailer for each of
 * `trailers`, in their order. Throws, and leaves `main`, the index and the
 * files as they were, when the backlog is not a git repo of its own, when its
 * `HEAD` is on no branch, when another process holds the main sync lock past
 * its wait, when `refusals` refuses a file under `paths`, when a git command
 * that builds the commit fails, when the new tree, or `HEAD` when nothing
 * changed, holds another text for a file of `checked` (the error has the code
 * `ECHANGED`), or when `main` moved while bl committed. Gives the new commit,
 * or null when the paths hold what `HEAD` holds and nothing was committed. Once
 * `update-ref` moved `main`, it never throws: when the index entries of
 * `paths` cannot be set to the commit, or when its temporary index cannot be
 * removed, it warns and gives the commit. When `update-ref` failed in a way
 * that may have moved `main` and `HEAD` cannot be read to know, it gives
 * neither a commit nor a failure: it throws with the code `EUNCERTAIN`, sets
 * no index entry, and the caller leaves the files as they are.
 *
 * @param {string} root  the backlog's root
 * @param {readonly string[]} paths  backlog-relative, at least one
 * @param {string} message
 * @param {readonly string[]} trailers  each `Key: value`
 * @param {ReadonlyMap<string, string|null>} [checked]  each file under `paths`
 *   whose text the caller wrote or checked → that text, or null for a file it
 *   found absent. Another writer may change a file between the check and the
 *   commit; the commit must hold what was checked.
 * @returns {Promise<string|null>}
 */
export async function commitPaths(root, paths, message, trailers, checked = new Map()) {
  return withCommitLock(root, (ref) => {
    const parent = headOf(root);
    const refused = refusals(root, paths, parent);
    if (refused.length > 0) throw new Error(`backlog commit failed: ${refused.join('; ')}`);
    const made = commitBuilt(root, parent, (index) => treeOfFiles(root, paths, checked, index), {
      ref,
      message,
      trailers,
      beforeMove: () => {},
      settle: (commit) => `if it holds ${commit}, set the index entries with: ${resetCommand(root, paths)}`,
    });
    resetEntries(root, paths, made);
    return made;
  });
}

/**
 * Commit `texts` in one commit with `message` and one trailer for each of
 * `trailers`, in their order: the tree holds, for each path of `texts`, its
 * text, and for every other path what `HEAD` holds. It reads no checkout file
 * of those paths, and changes no checkout file and no index entry: the
 * caller makes the checkout follow the commit. git makes each object as
 * `git add` would make it of a file with that text at that path (`git
 * hash-object --path`, with the path's filters). A path that `HEAD` holds as an
 * executable file stays executable; every other path gets mode 100644.
 *
 * It calls `beforeMove(commit)` after the commit object exists and before
 * `main` moves; when the callback throws, `main` does not move and its error
 * goes up as it is. When the tree is the tree of `HEAD`, it makes no commit,
 * calls `beforeMove(HEAD)` and gives null. It throws as `commitPaths` does
 * when the backlog is not a git repo of its own or its `HEAD` is on no
 * branch, when a path of `texts` has a merge conflict that is not resolved
 * in the index, when the main sync lock times out, when a git command that builds
 * the commit fails, or when `main` moved while bl committed; and with the code
 * `EUNCERTAIN` when `bl` cannot know whether `main` moved.
 *
 * @param {string} root  the backlog's root
 * @param {ReadonlyMap<string, string>} texts  backlog-relative path → text, at least one
 * @param {string} message
 * @param {readonly string[]} trailers  each `Key: value`
 * @param {(commit: string) => void} beforeMove
 * @returns {Promise<string|null>}
 */
export async function commitTexts(root, texts, message, trailers, beforeMove) {
  return withCommitLock(root, (ref) => {
    const parent = headOf(root);
    const refused = unmergedRefusals(root, [...texts.keys()]);
    if (refused.length > 0) throw new Error(`backlog commit failed: ${refused.join('; ')}`);
    return commitBuilt(root, parent, (index) => treeOfTexts(root, parent, texts, index), {
      ref,
      message,
      trailers,
      beforeMove,
    });
  });
}

/**
 * `fn` under the main sync lock, once the backlog is known to be a git repo of
 * its own whose `HEAD` is on a branch. `fn` gets the ref of that branch and
 * moves that ref, not `HEAD`: a `HEAD` that a person detaches after this check
 * then does not take the commit off the branch. Throws when the lock times
 * out, and when `HEAD` is detached; the error names the backlog and `git
 * status`.
 * @template T
 * @param {string} root
 * @param {(ref: string) => T} fn
 * @returns {Promise<T>}
 */
async function withCommitLock(root, fn) {
  if (!existsSync(join(root, '.git'))) throw new Error(`the backlog ${root} is not a git repo of its own`);
  const res = await withMainSyncLock(root, () => {
    const ref = branchRef(root);
    if (ref === '') {
      throw new Error(
        `backlog commit refused: HEAD of the backlog ${root} is on no branch, so the commit would be on no ` +
          `branch and the end of a rebase would drop it; end the rebase or the checkout that ` +
          `git -C ${shellWord(root)} status shows, then run the command again`,
      );
    }
    return fn(ref);
  });
  if (/** @type {any} */ (res)?.state === 'lock-timeout') {
    const { lockPath, holder } = /** @type {{ lockPath: string, holder: number|string }} */ (res);
    throw new Error(`timed out waiting for the main sync lock ${lockPath} (held by PID ${holder})`);
  }
  return /** @type {T} */ (res);
}

/**
 * The end that both commits share. It reads `parent` into a temporary index,
 * lets `build` change that index and give its tree, makes the commit with the
 * trailers, calls `beforeMove` and moves `main` with one `git update-ref <ref>
 * <new> <parent>`. Gives the new commit, or null when the tree is the tree of
 * `parent` (it then calls `beforeMove(parent)` and moves nothing). The
 * temporary index is a file in a new directory, which the `finally` removes.
 *
 * Every failure before `update-ref` leaves `main` and the real index as they
 * were. A `git read-tree` that did not start (the command history could not
 * record it, or git could not launch) built nothing: its error goes up as it
 * is, and so do an error of `beforeMove` and an `EUNCERTAIN` outcome. Every
 * other failure is a `backlog commit failed: …` error, which keeps the code
 * `ECHANGED` of a `build` that found a changed file.
 *
 * @param {string} root
 * @param {string} parent  the commit `HEAD` named before, or `''` before the first commit
 * @param {(index: { env: NodeJS.ProcessEnv }) => string} build
 * @param {{ ref: string, message: string, trailers: readonly string[], beforeMove: (commit: string) => void,
 *   settle?: (commit: string) => string }} how  `ref` is the branch that `HEAD` named; `settle` gives the
 *   end of the `EUNCERTAIN` message: what the operator does when `main` holds the commit
 * @returns {string|null}
 */
function commitBuilt(root, parent, build, { ref, message, trailers, beforeMove, settle }) {
  const dir = mkdtempSync(join(tmpdir(), 'bl-index-'));
  /** @type {unknown} */
  let callbackError;
  const callBeforeMove = (/** @type {string} */ commit) => {
    try {
      beforeMove(commit);
    } catch (error) {
      callbackError = error;
      throw error;
    }
  };
  try {
    const index = { env: { ...process.env, GIT_INDEX_FILE: join(dir, 'index') } };
    const read = gitResult(root, parent === '' ? ['read-tree', '--empty'] : ['read-tree', parent], index);
    if (read.error) throw read.error;
    try {
      if (read.status !== 0) throw new Error(describeExit(read, 'git read-tree'));
      const base = gitOut(root, ['write-tree'], index);
      const tree = build(index);
      if (tree === base) {
        callBeforeMove(parent);
        return null;
      }
      return commitAndMove(root, ref, parent, tree, message, trailers, callBeforeMove, settle);
    } catch (e) {
      // The caller's own error, and an outcome that bl cannot know, go up as they are.
      if (e === callbackError || /** @type {NodeJS.ErrnoException} */ (e).code === 'EUNCERTAIN') throw e;
      const error = new Error(`backlog commit failed: ${/** @type {Error} */ (e).message}`);
      throw /** @type {NodeJS.ErrnoException} */ (e).code === 'ECHANGED'
        ? Object.assign(error, { code: 'ECHANGED' })
        : error;
    }
  } finally {
    // A temporary index that stays is only a warning: `main` may already hold the commit.
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      tryWarn(`bl could not remove its temporary index ${dir}: ${/** @type {Error} */ (error).message}`);
    }
  }
}

/**
 * Build the tree of `texts` in the temporary index that `index.env` names,
 * which holds `parent`, and give it. No checkout file of `texts` is read.
 * @param {string} root
 * @param {string} parent  the commit `HEAD` named before, or `''` before the first commit
 * @param {ReadonlyMap<string, string>} texts
 * @param {{ env: NodeJS.ProcessEnv }} index
 * @returns {string}
 */
function treeOfTexts(root, parent, texts, index) {
  const paths = [...texts.keys()];
  const modes = modesOf(root, parent, paths);
  const entries = paths.flatMap((path) => {
    const blob = gitOut(
      root,
      ['hash-object', '-w', `--path=${path}`, '--stdin'],
      stdin(/** @type {string} */ (texts.get(path))),
    );
    return ['--cacheinfo', `${gitModeOf(modes.get(path))},${blob},${path}`];
  });
  gitOut(root, ['update-index', '--add', ...entries], index);
  return gitOut(root, ['write-tree'], index);
}

/**
 * Build the tree of the files under `paths` as the disk holds them, in the
 * temporary index that `index.env` names, which holds `parent`, check it, and
 * give it. Throws with the code `ECHANGED` for a text of `checked` that the
 * tree does not hold.
 *
 * @param {string} root
 * @param {readonly string[]} paths
 * @param {ReadonlyMap<string, string|null>} checked
 * @param {{ env: NodeJS.ProcessEnv }} index  the options of a git call on the temporary index
 * @returns {string}
 */
function treeOfFiles(root, paths, checked, index) {
  // `git add` refuses a file in an ignored directory, also a tracked one, unless
  // forced. So it gets the files under `paths` that the real index tracks or
  // that are untracked and not ignored, and that are on disk, forced: the list
  // holds no ignored file that git does not track.
  const onDisk = (/** @type {string} */ file) => lstatSync(join(root, file), { throwIfNoEntry: false }) !== undefined;
  const listed = gitList(root, ['ls-files', '-z', '-c', '-o', '--exclude-standard', '--', ...literal(paths)]);
  const files = [...new Set(listed.split('\0'))].filter((file) => file !== '' && onDisk(file));
  if (files.length > 0) gitOut(root, ['add', '-f', '--', ...literal(files)], index);
  // A file of `HEAD` under `paths` that is gone from the disk goes out of the tree.
  const gone = gitList(root, ['ls-files', '-z', '-c', '--', ...literal(paths)], index)
    .split('\0')
    .filter((file) => file !== '' && !onDisk(file));
  if (gone.length > 0) gitOut(root, ['add', '-u', '--', ...literal(gone)], index);
  const tree = gitOut(root, ['write-tree'], index);
  const unchecked = notAsChecked(root, tree, checked);
  if (unchecked.length > 0) {
    throw Object.assign(new Error(`${unchecked.join(', ')} changed after bl checked it`), { code: 'ECHANGED' });
  }
  return tree;
}

/**
 * Make the commit of `tree` on `parent` with `message` and `trailers`, call
 * `beforeMove` with it, and move the branch `ref` (`main`) to it. Gives the new
 * commit. Throws why `main` did not move, or with the code `EUNCERTAIN` when it
 * cannot know whether `update-ref` moved `main`; `settle` then gives the end of
 * the message.
 *
 * @param {string} root
 * @param {string} ref  the branch that `HEAD` named, such as `refs/heads/main`
 * @param {string} parent  the commit `HEAD` named before, or `''` before the first commit
 * @param {string} tree
 * @param {string} message
 * @param {readonly string[]} trailers
 * @param {(commit: string) => void} beforeMove
 * @param {((commit: string) => string)|undefined} settle
 * @returns {string}
 */
function commitAndMove(root, ref, parent, tree, message, trailers, beforeMove, settle) {
  // As `git commit -m <message> --trailer …` makes its message: the trailers, then git's whitespace cleanup.
  const withTrailers = gitList(
    root,
    ['interpret-trailers', ...trailers.flatMap((t) => ['--trailer', t])],
    stdin(message),
  );
  const text = gitList(root, ['stripspace'], stdin(withTrailers));
  const made = gitOut(root, ['commit-tree', tree, ...(parent === '' ? [] : ['-p', parent]), '-F', '-'], stdin(text));
  const subject = text.split('\n')[0];
  beforeMove(made);
  moveBranch(root, ref, made, parent, `commit: ${subject}`, settle);
  return made;
}

/**
 * Move the branch `ref` of `root` from `parent` to `made` with one
 * `git update-ref`, whose reflog line is `reason`. Throws why `ref` did not
 * move, or with the code `EUNCERTAIN` when bl cannot read `ref` to know
 * whether `update-ref` moved it; `settle` then gives the end of the message.
 * An `update-ref` that fails, or whose output bl cannot read, may still have
 * moved `ref`: it moved when `ref` names `made`. The `update-ref` child gets
 * the descriptors of the backlog lock and the main sync lock that this process
 * holds, so the locks last until it ends: after a kill of `bl`, the next take
 * of the backlog lock waits for it before it asks whether `main` holds `made`.
 * @param {string} root
 * @param {string} ref
 * @param {string} made
 * @param {string} parent  the commit `ref` named before, or `''` when it named none
 * @param {string} reason
 * @param {((commit: string) => string)|undefined} settle
 */
export function moveBranch(root, ref, made, parent, reason, settle) {
  const stdio = lockedStdio([join(root, LOCK_FILE), mainSyncLockPath(root)]);
  const moved = gitResult(root, ['update-ref', '-m', reason, ref, made, parent], { stdio });
  if (moved.error || moved.status !== 0) {
    // An update-ref whose output could not be read back moved `main` all the same.
    let head;
    try {
      head = objectOf(root, ref);
    } catch (error) {
      // The update-ref may or may not have moved `main`: neither a commit nor a failure that puts the files back.
      throw Object.assign(
        new Error(
          `git update-ref may have moved main to ${made}, and bl could not read HEAD to know: ` +
            `${/** @type {Error} */ (error).message}; bl leaves the files as they are. Check main with ` +
            `git -C ${shellWord(root)} log -1${settle === undefined ? '' : `; ${settle(made)}`}`,
        ),
        { code: 'EUNCERTAIN' },
      );
    }
    if (head === made) return;
    throw new Error(head === parent ? describeExit(moved, 'git update-ref') : 'main moved while bl committed');
  }
}

/**
 * Set the real index entries under `paths` to `HEAD`, the commit
 * `made` or, when nothing was committed, the commit whose tree already holds
 * the paths, as `git commit -- <paths>` does. A path that the operator staged
 * outside `paths` stays staged. When git cannot set them, `main` already
 * holds the checked tree: it warns with the command that sets them, and does
 * not throw, because the caller would then put the files back over a commit
 * that holds them. git takes its own index lock for the one `git reset`.
 * @param {string} root
 * @param {readonly string[]} paths
 * @param {string|null} made
 */
function resetEntries(root, paths, made) {
  try {
    gitOut(root, ['reset', '-q', '--', ...literal(paths)]);
  } catch (error) {
    tryWarn(
      `${made === null ? 'bl had nothing to commit' : `bl committed ${made}`}, but git could not set the index ` +
        `entries of its paths: ${/** @type {Error} */ (error).message}; set them with: ${resetCommand(root, paths)}`,
    );
  }
}

/** The command that sets the index entries of `paths` in `root` to `HEAD`, for the operator to run. */
const resetCommand = (/** @type {string} */ root, /** @type {readonly string[]} */ paths) =>
  ['git', '-C', root, 'reset', '-q', '--', ...paths].map(shellWord).join(' ');

/**
 * The exit status of `git …args`, a query that answers with exit 0 or 1
 * (such as `check-ignore` or `rev-parse --verify`); throws when it ends any
 * other way.
 * @param {string} root
 * @param {readonly string[]} args
 * @param {import('../lib/child.js').ChildOptions} [opts]
 * @returns {{ status: 0|1, stdout: string }}
 */
function gitAnswer(root, args, opts) {
  const r = git(root, args, opts);
  if (r.error || (r.status !== 0 && r.status !== 1)) throw new Error(describeExit(r, `git ${args[0]}`));
  return { status: r.status, stdout: String(r.stdout ?? '') };
}

/**
 * Why `commitPaths` cannot commit `paths`, one reason for each file, before
 * it changes anything. Each file is on disk under `paths`, and
 * git ignores it and the index does not track it:
 *
 * - `HEAD` holds it (`git rm --cached`): its deletion is staged, but the
 *   commit takes the file on disk, as `git commit -- <path>` does;
 * - `paths` names it: `git add` does not take it, so no commit would hold it.
 *
 * Any other ignored file inside a directory of `paths` is left out of the
 * commit. An unmerged entry under `paths` (stages 1 to 3) is refused too:
 * `git add` would commit the file with its conflict markers.
 * @param {string} root
 * @param {readonly string[]} paths
 * @param {string} parent  the commit `HEAD` names, or `''` before the first commit
 * @returns {string[]}
 */
function refusals(root, paths, parent) {
  const ignored = gitList(root, ['ls-files', '-z', '-o', '-i', '--exclude-standard', '--', ...literal(paths)])
    .split('\0')
    .filter(Boolean);
  const inHead =
    ignored.length === 0 || parent === ''
      ? []
      : gitList(root, ['ls-tree', '-r', '-z', '--name-only', parent, '--', ...literal(ignored)]).split('\0');
  return [
    ...ignored.flatMap((file) => {
      if (inHead.includes(file)) {
        return [`git ignores ${file} and its deletion is staged, but the commit would take the file on disk again`];
      }
      return paths.includes(file) ? [`git ignores ${file} and does not track it, so bl cannot commit it`] : [];
    }),
    ...unmergedRefusals(root, paths),
  ];
}

/**
 * One refusal for each file under `paths` whose index entry is unmerged
 * (stages 1 to 3): a commit of it would drop the conflict that git status
 * shows, and the follow's `git reset` would clear its stages.
 * @param {string} root
 * @param {readonly string[]} paths
 * @returns {string[]}
 */
function unmergedRefusals(root, paths) {
  const unmerged = new Set(entriesOf(gitList(root, ['ls-files', '-u', '-z', '--', ...literal(paths)])));
  return [...unmerged].map((file) => `${file} has a merge conflict that is not resolved`);
}

/**
 * `git …args` in `root`, as a child result also when `git()` throws: before
 * the child starts (the command history recorder could not make its files)
 * or after it ran (its output could not be read back). The caller then
 * checks what the command did.
 * @param {string} root
 * @param {readonly string[]} args
 * @param {import('../lib/child.js').ChildOptions} [opts]
 */
function gitResult(root, args, opts) {
  try {
    return git(root, args, opts);
  } catch (error) {
    return { status: null, error };
  }
}

/** The object that `rev` names in `root`, or `''` when it names none; throws when git fails. */
const objectOf = (/** @type {string} */ root, /** @type {string} */ rev) =>
  gitAnswer(root, ['rev-parse', '-q', '--verify', rev]).stdout.trim();

/** The commit `HEAD` names in `root`, or `''` before the first commit. */
export const headOf = (/** @type {string} */ root) => objectOf(root, 'HEAD');

/**
 * The ref of the branch that `root` has checked out (`refs/heads/main`), or `''` on a detached `HEAD`:
 * `git symbolic-ref -q` exits 1 for it. Throws when git fails another way: a failure says nothing
 * about `HEAD`.
 */
const branchRef = (/** @type {string} */ root) => gitAnswer(root, ['symbolic-ref', '-q', 'HEAD']).stdout.trim();

/** The branch that `root` has checked out, or `''` on a detached `HEAD`; throws as `branchRef` does. */
export const checkedOutBranch = (/** @type {string} */ root) => branchRef(root).replace(/^refs\/heads\//, '');

/**
 * Whether the commit `ancestor` is in the history of the commit `head` in
 * `root` (`git merge-base --is-ancestor`). A commit that git does not have is
 * not, and neither is any commit when git does not have `head`. Throws when
 * git fails to answer: a failed answer says nothing about the history.
 * @param {string} root
 * @param {string} ancestor
 * @param {string} head
 */
export function isAncestor(root, ancestor, head) {
  const r = git(root, ['merge-base', '--is-ancestor', ancestor, head]);
  if (!r.error && (r.status === 0 || r.status === 1)) return r.status === 0;
  // git fails also for a commit that it does not have.
  if ([ancestor, head].some((commit) => objectOf(root, `${commit}^{commit}`) === '')) return false;
  throw new Error(describeExit(r, 'git merge-base'));
}

/**
 * The records of the `-z` output of `git ls-files -s`, `git ls-files -u` or
 * `git ls-tree`: each record is `<info>\t<path>`, where `info` starts with
 * `<mode> `, so the path is all that follows the first tab, and a path may
 * hold tabs too.
 * @param {string} out
 * @returns {{ info: string, path: string }[]}
 */
export const recordsOf = (out) =>
  out
    .split('\0')
    .filter(Boolean)
    .map((entry) => {
      const tab = entry.indexOf('\t');
      return { info: entry.slice(0, tab), path: entry.slice(tab + 1) };
    });

/** The paths of the `-z` output of `git ls-files -u`. */
const entriesOf = (/** @type {string} */ out) => recordsOf(out).map(({ path }) => path);

/** The permission bits of the git modes of a regular file. */
const FILE_MODES = new Map([
  ['100644', 0o644],
  ['100755', 0o755],
]);

/**
 * The git mode of a regular file whose permission bits are `bits` (`FILE_MODES`): 100755 for an
 * executable file, and 100644 for every other one, also when `bits` is undefined.
 * @param {number|undefined} bits
 */
const gitModeOf = (bits) => [...FILE_MODES].find(([, fileBits]) => fileBits === bits)?.[0] ?? '100644';

/**
 * The mode of each entry that `commit` has at one of `paths` (`git ls-tree`):
 * the permission bits of a regular file, or undefined for an entry of another
 * kind (a link, a submodule or a directory). A path where `commit` has no
 * entry is not in the map; `''`, before the first commit, has no entry.
 * @param {string} root
 * @param {string} commit
 * @param {readonly string[]} paths  backlog-relative
 * @returns {Map<string, number|undefined>}
 */
export function modesOf(root, commit, paths) {
  if (commit === '') return new Map();
  const out = gitList(root, ['ls-tree', '-z', commit, '--', ...literal(paths)]);
  return new Map(recordsOf(out).map(({ info, path }) => [path, FILE_MODES.get(info.split(' ')[0])]));
}

/**
 * The files of `checked` whose object in `tree` is not the object git makes
 * of the text the caller checked, or present where the caller found none.
 * git makes the object as `git add` does (`git hash-object --path`), with its
 * line-ending conversion and its filters. `git add` keeps the CRLF of a file
 * whose entry in the index already holds CRLF, but `hash-object` reads no
 * index: so an object that git checks out as the checked text (`git cat-file
 * --filters`) holds it too. A link inside the backlog is compared at the file
 * it resolves to, whose text the caller read. A file that git ignores and
 * does not track is left out: `git add` does not take it. Such a file is
 * inside a directory of `paths`, because `refusals` refuses one that `paths`
 * names.
 * @param {string} root
 * @param {string} tree  the tree of the new commit, or of `HEAD` when nothing changed
 * @param {ReadonlyMap<string, string|null>} checked
 */
function notAsChecked(root, tree, checked) {
  const files = [...checked.keys()];
  if (files.length === 0) return [];
  // check-ignore exits 1 when it finds no ignored path.
  const ignored = new Set(
    gitAnswer(root, ['check-ignore', '-z', '--stdin'], stdin(files.join('\0'))).stdout.split('\0'),
  );
  return files.flatMap((file) => {
    if (ignored.has(file)) return [];
    const text = checked.get(file) ?? null;
    const at = resolved(root, file);
    const committed = objectOf(root, `${tree}:${at}`);
    if (text === null) return committed === '' ? [] : [file];
    if (committed === gitOut(root, ['hash-object', `--path=${at}`, '--stdin'], stdin(text))) return [];
    if (committed === '') return [file];
    return committedText(root, file, tree) === text ? [] : [file];
  });
}

/**
 * The text of the backlog file `path` in `tree`, as git checks it out (`git
 * cat-file --filters`), or null when `tree` has no such file. A link inside
 * the backlog is read at the file it resolves to.
 * @param {string} root
 * @param {string} path  relative to `root`
 * @param {string} [tree]  a tree or a commit; `HEAD` when not given
 * @returns {string|null}
 */
export function committedText(root, path, tree = 'HEAD') {
  return committedBytes(root, resolved(root, path), tree)?.toString('utf8') ?? null;
}

/**
 * The bytes of the entry `path` of `tree`, as git checks it out (`git
 * cat-file --filters`), or null when `tree` has no such entry. No link of the
 * checkout is followed. Throws when git fails to read an entry that `tree`
 * has: a failed read is not an absence.
 * @param {string} root
 * @param {string} path  relative to `root`
 * @param {string} [tree]  a tree or a commit; `HEAD` when not given
 * @returns {Buffer|null}
 */
export function committedBytes(root, path, tree = 'HEAD') {
  const rev = `${tree}:${path}`;
  const checkout = git(root, ['cat-file', '--filters', rev], { encoding: 'buffer' });
  if (!checkout.error && checkout.status === 0) return /** @type {Buffer} */ (/** @type {unknown} */ (checkout.stdout));
  throwUnlessAbsent(root, rev, checkout, 'git cat-file --filters');
  return null;
}

/**
 * Throw why the git child `r`, which read `rev`, failed, unless `rev` names
 * no object in `root`: git fails also for an entry that is not there, and only
 * that failure is an absence.
 * @param {string} root
 * @param {string} rev
 * @param {ReturnType<typeof git>} r
 * @param {string} what  the command, as the error names it
 */
export function throwUnlessAbsent(root, rev, r, what) {
  if (objectOf(root, rev) !== '') throw new Error(describeExit(r, `${what} ${rev}`));
}

/** The options of a git child that reads `input` on its stdin. */
const stdin = (/** @type {string} */ input) => ({
  input,
  stdio: /** @type {import('child_process').StdioOptions} */ (['pipe', 'pipe', 'pipe']),
});

/** The backlog-relative path that the file `rel` resolves to through its links. */
function resolved(/** @type {string} */ root, /** @type {string} */ rel) {
  if (!lstatSync(join(root, rel), { throwIfNoEntry: false })?.isSymbolicLink()) return rel;
  return relative(realpathSync(root), realpathSync(join(root, rel)));
}
