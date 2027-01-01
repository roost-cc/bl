/**
 * commit.js — commit exactly a list of backlog paths.
 *
 * `commitPaths` builds the commit of `<paths>` in a temporary index, checks
 * its tree against the texts the caller wrote, and only then moves `main`, in
 * one compare-and-swap (`git update-ref HEAD <new> <parent>`), under the main
 * sync lock (`lib/main-sync.js` `withMainSyncLock`) and git's own
 * index lock (`lib/git-lock.js`), as `git commit` holds it. The commit
 * holds, for each file under `<paths>`, what is on disk, and for every other
 * path what `HEAD` holds, as `git commit -- <paths>` does: what the operator
 * staged for another path stays staged and out of the commit. A commit that
 * fails its check never reaches `main`, so nothing is ever undone, and a kill
 * at any point leaves no rejected commit on `main`. No git commit
 * hook runs. Paths that hold what `HEAD` holds make no commit. `commitPaths`
 * leaves the push to its callers, which start the detached push after they
 * release their locks (`sync.js` `startPush`).
 *
 * A backlog that is not a git repo of its own is an error; today's no-repo
 * mode is not carried. The store write (`write.js`) and `sync --commit`
 * (`commands/ops/sync.js`) call it.
 */

import { existsSync, lstatSync, mkdtempSync, realpathSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join, relative } from 'path';
import { describeExit, git, gitOut } from '../lib/child.js';
import { lockGitFile } from '../lib/git-lock.js';
import { withMainSyncLock } from '../lib/main-sync.js';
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
 * `trailers`, in their order. Throws, and leaves `main`, the index
 * and the files as they were, when the backlog is not a git repo of its own,
 * when another process holds the main sync lock past its wait, when
 * `refusals` refuses a file under `paths`, when a git command that builds the
 * commit fails, when the new tree, or `HEAD` when nothing changed, holds
 * another text for a file of `checked` (the error has the code `ECHANGED`),
 * or when `main` moved while bl committed. Gives the new commit, or null when
 * the paths hold what `HEAD` holds and nothing was committed. Once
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
  if (!existsSync(join(root, '.git'))) throw new Error(`the backlog ${root} is not a git repo of its own`);
  const res = await withMainSyncLock(root, () => commitLocked(root, paths, message, trailers, checked));
  if (res?.state === 'lock-timeout') {
    throw new Error(`timed out waiting for the main sync lock ${res.lockPath} (held by PID ${res.holder})`);
  }
  return /** @type {string|null} */ (res);
}

/**
 * The commit, under the main sync lock and git's index lock (`lockGitFile`).
 * bl holds the index lock from its first read of the real index to the reset
 * of the entries of `paths` (step 7). So no other git command changes the
 * index in between: a `git add` of another writer fails and says so, as it
 * does while `git commit` runs, and the reset never overwrites what it staged.
 * A held lock is an error, and nothing changes.
 *
 * @param {string} root
 * @param {readonly string[]} paths
 * @param {string} message
 * @param {readonly string[]} trailers
 * @param {ReadonlyMap<string, string|null>} checked
 * @returns {string|null}
 */
function commitLocked(root, paths, message, trailers, checked) {
  let realIndex;
  try {
    realIndex = lockGitFile(gitOut(root, ['rev-parse', '--path-format=absolute', '--git-path', 'index']));
  } catch (e) {
    throw new Error(`backlog commit failed: ${/** @type {Error} */ (e).message}`);
  }
  try {
    return commitIndexLocked(root, paths, message, trailers, checked, realIndex);
  } finally {
    realIndex.release();
  }
}

/**
 * The commit, under both locks, in seven steps: step 1, the refusals
 * (`refusals`); steps 2 to 6, the tree of `paths`, its check, the commit and
 * the move of `main` (`commitTree`); step 7, the index entries (`resetEntries`). The
 * temporary index is a file in a new directory, which the `finally` removes.
 * Every failure before `update-ref` leaves `main` and the real index as they
 * were. A `git read-tree` that did not start (the command history could not
 * record it, or git could not launch) built nothing: its error goes up as it
 * is, and so does an `EUNCERTAIN` outcome. Every other failure is a
 * `backlog commit failed: …` error.
 *
 * @param {string} root
 * @param {readonly string[]} paths
 * @param {string} message
 * @param {readonly string[]} trailers
 * @param {ReadonlyMap<string, string|null>} checked
 * @param {import('../lib/git-lock.js').GitFileLock} realIndex  git's lock of the real index
 * @returns {string|null}
 */
function commitIndexLocked(root, paths, message, trailers, checked, realIndex) {
  const parent = headOf(root);
  const refused = refusals(root, paths, parent);
  if (refused.length > 0) throw new Error(`backlog commit failed: ${refused.join('; ')}`);
  const dir = mkdtempSync(join(tmpdir(), 'bl-index-'));
  try {
    const index = { env: { ...process.env, GIT_INDEX_FILE: join(dir, 'index') } };
    const read = gitResult(root, parent === '' ? ['read-tree', '--empty'] : ['read-tree', parent], index);
    if (read.error) throw read.error;
    let made;
    try {
      if (read.status !== 0) throw new Error(describeExit(read, 'git read-tree'));
      made = commitTree(root, parent, paths, message, trailers, checked, index);
    } catch (e) {
      // An outcome that bl cannot know is no failure: it goes up as it is.
      if (/** @type {NodeJS.ErrnoException} */ (e).code === 'EUNCERTAIN') throw e;
      const error = new Error(`backlog commit failed: ${/** @type {Error} */ (e).message}`);
      throw /** @type {NodeJS.ErrnoException} */ (e).code === 'ECHANGED'
        ? Object.assign(error, { code: 'ECHANGED' })
        : error;
    }
    resetEntries(root, paths, made, realIndex);
    return made;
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
 * Steps 2 to 6, after the temporary index that `index.env` names holds
 * `parent`: build the tree of `paths` in it, check the tree, make the commit
 * and move `main` to it. Gives the new commit, or null when the tree is the
 * tree of `parent`. Throws why it made no commit, with the code `ECHANGED`
 * for a text of `checked` that changed, or with the code `EUNCERTAIN` when it
 * cannot know whether `update-ref` moved `main`.
 *
 * @param {string} root
 * @param {string} parent  the commit `HEAD` named before, or `''` before the first commit
 * @param {readonly string[]} paths
 * @param {string} message
 * @param {readonly string[]} trailers
 * @param {ReadonlyMap<string, string|null>} checked
 * @param {{ env: NodeJS.ProcessEnv }} index  the options of a git call on the temporary index
 * @returns {string|null}
 */
function commitTree(root, parent, paths, message, trailers, checked, index) {
  const base = gitOut(root, ['write-tree'], index);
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
  if (tree === base) return null;
  // As `git commit -m <message> --trailer …` makes its message: the trailers, then git's whitespace cleanup.
  const withTrailers = gitList(
    root,
    ['interpret-trailers', ...trailers.flatMap((t) => ['--trailer', t])],
    stdin(message),
  );
  const text = gitList(root, ['stripspace'], stdin(withTrailers));
  const made = gitOut(root, ['commit-tree', tree, ...(parent === '' ? [] : ['-p', parent]), '-F', '-'], stdin(text));
  const subject = text.split('\n')[0];
  const moved = gitResult(root, ['update-ref', '-m', `commit: ${subject}`, 'HEAD', made, parent]);
  if (moved.error || moved.status !== 0) {
    // An update-ref whose output could not be read back moved `main` all the same.
    let head;
    try {
      head = headOf(root);
    } catch (error) {
      // The update-ref may or may not have moved `main`: neither a commit nor a failure that puts the files back.
      throw Object.assign(
        new Error(
          `git update-ref may have moved main to ${made}, and bl could not read HEAD to know: ` +
            `${/** @type {Error} */ (error).message}; bl leaves the files as they are. Check main with ` +
            `git -C ${shellWord(root)} log -1; if it holds ${made}, set the index entries with: ${resetCommand(root, paths)}`,
        ),
        { code: 'EUNCERTAIN' },
      );
    }
    if (head === made) return made;
    throw new Error(head === parent ? describeExit(moved, 'git update-ref') : 'main moved while bl committed');
  }
  return made;
}

/**
 * Step 7: set the real index entries under `paths` to `HEAD`, the commit
 * `made` or, when nothing was committed, the commit whose tree already holds
 * the paths, as `git commit -- <paths>` does. A path that the operator staged
 * outside `paths` stays staged. When git cannot set them, `main` already
 * holds the checked tree: it warns with the command that sets them, and does
 * not throw, because the caller would then put the files back over a commit
 * that holds them. bl holds git's index lock (`realIndex`), so the reset runs
 * on a copy of the index, which then replaces it.
 * @param {string} root
 * @param {readonly string[]} paths
 * @param {string|null} made
 * @param {import('../lib/git-lock.js').GitFileLock} realIndex
 */
function resetEntries(root, paths, made, realIndex) {
  try {
    realIndex.replace((copy) =>
      gitOut(root, ['reset', '-q', '--', ...literal(paths)], { env: { ...process.env, GIT_INDEX_FILE: copy } }),
    );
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
 * it changes anything (step 1). Each file is on disk under `paths`, and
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
  const unmerged = new Set(entriesOf(gitList(root, ['ls-files', '-u', '-z', '--', ...literal(paths)])));
  return [
    ...ignored.flatMap((file) => {
      if (inHead.includes(file)) {
        return [`git ignores ${file} and its deletion is staged, but the commit would take the file on disk again`];
      }
      return paths.includes(file) ? [`git ignores ${file} and does not track it, so bl cannot commit it`] : [];
    }),
    ...[...unmerged].map((file) => `${file} has a merge conflict that is not resolved`),
  ];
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

/** The branch that `root` has checked out, or `''` on a detached `HEAD`. */
export const checkedOutBranch = (/** @type {string} */ root) =>
  String(git(root, ['symbolic-ref', '--short', '-q', 'HEAD']).stdout ?? '').trim();

/**
 * Whether the commit `ancestor` is in the history of the commit `head` in
 * `root` (`git merge-base --is-ancestor`). A commit that git does not have is
 * not, and neither is one that git fails to answer for.
 * @param {string} root
 * @param {string} ancestor
 * @param {string} head
 */
export const isAncestor = (root, ancestor, head) =>
  git(root, ['merge-base', '--is-ancestor', ancestor, head]).status === 0;

/**
 * The paths of `git ls-files -u -z` output: each record is `<info>\t<path>`,
 * so the path is all that follows the first tab, and a path may hold tabs too.
 * @param {string} out
 * @returns {string[]}
 */
const entriesOf = (out) =>
  out
    .split('\0')
    .filter(Boolean)
    .map((entry) => entry.slice(entry.indexOf('\t') + 1));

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
 * cat-file --filters`), or null when `tree` has no such file. No link of the
 * checkout is followed.
 * @param {string} root
 * @param {string} path  relative to `root`
 * @param {string} [tree]  a tree or a commit; `HEAD` when not given
 * @returns {Buffer|null}
 */
export function committedBytes(root, path, tree = 'HEAD') {
  const checkout = git(root, ['cat-file', '--filters', `${tree}:${path}`], { encoding: 'buffer' });
  return checkout.status === 0 ? /** @type {Buffer} */ (/** @type {unknown} */ (checkout.stdout)) : null;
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
