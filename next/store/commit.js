/**
 * commit.js — commit exactly a list of backlog paths (F-137 D7).
 *
 * `commitPaths` runs `git add` on the files under `<paths>` that git can add,
 * then `git commit -m <message> --trailer … -- <held>`, where `<held>` is the
 * paths of `<paths>` that the index or `HEAD` holds, under the main sync lock
 * (`lib/main-sync.js` `withMainSyncLock`), as today's `commitPaths` does
 * (F-126 D1). The pathspec
 * makes the commit take only those paths: what the operator staged for
 * another path stays staged and out of the commit. Paths that hold what
 * `HEAD` holds make no commit. `commitPaths` leaves the push to its callers,
 * which push after they release their locks (`sync.js` `pushBacklog`, F-153
 * Decision A5).
 *
 * A backlog that is not a git repo of its own is an error; today's no-repo
 * mode is not carried. The store write (`write.js`) and `sync --commit`
 * (`commands/ops/sync.js`, F-153 D6) call it.
 */

import { existsSync, lstatSync, realpathSync, rmSync } from 'fs';
import { join, relative } from 'path';
import { describeExit, git, gitOut } from '../lib/child.js';
import { withMainSyncLock } from '../lib/main-sync.js';
import { gitList, literal, pathsListed } from './paths.js';

/**
 * The keys of bl's commit trailers (history.md, "Commit trailers"): the item,
 * the flow and the step. The store write, the flow runner and the history
 * reader name them only through here.
 */
export const TRAILER = Object.freeze({ item: 'Bl-Item', flow: 'Bl-Flow', step: 'Bl-Step' });

/**
 * Commit `paths` in one commit with `message` and one `--trailer` for each of
 * `trailers`, in their order. Throws when the backlog is not a git repo of its
 * own, when another process holds the main sync lock past its wait, when
 * `refusals` refuses a file under `paths` (nothing is changed), when `git
 * add` or `git commit` fails, or when a commit hook changed one of `paths` or
 * the commit holds another text for a file of `checked` (the commit is
 * undone, and the error has the code `ECHANGED` for `checked`), or
 * when no commit is made and `HEAD` holds another text for a file of
 * `checked` (`ECHANGED`); a failed add or commit first puts the index entries of
 * `paths` back as they were, and a failed commit removes the files that a
 * commit hook made under `paths` (`removeMade`). Gives the new commit, or
 * null when the paths hold what `HEAD` holds and nothing was committed.
 *
 * @param {string} root  the backlog's root
 * @param {readonly string[]} paths  backlog-relative, at least one
 * @param {string} message
 * @param {readonly string[]} trailers  each `Key: value`
 * @param {ReadonlyMap<string, string|null>} [checked]  each file under `paths`
 *   whose text the caller wrote or checked → that text, or null for a file it
 *   found absent. Another writer may change a file between the check and
 *   `git add`; the commit must hold what was checked.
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
 * The add and the commit, under the main sync lock. Gives the new commit, or
 * null when there was nothing to commit. When the added paths hold what
 * `HEAD` holds (a write that undid an uncommitted edit), there is nothing to
 * commit, and it makes no commit. A `git commit`
 * that moved `HEAD` made the commit, also when its result says it failed
 * (bl could not read its output back).
 *
 * A commit hook may change a path after `git add` staged it. When the commit
 * then holds another text for a path than `git add` staged, or the file no
 * longer holds what the commit holds, the commit did not commit what the
 * caller wrote and checked: `HEAD` goes back to the commit before, and the
 * commit fails. The same holds when another writer changed a file of
 * `checked` before `git add` staged it: the commit holds another text than
 * the caller checked, and the failure has the code `ECHANGED`. With nothing
 * to commit, `HEAD` must hold the checked texts in the same way. A check
 * that cannot run undoes the commit too (`checkCommit`).
 *
 * @param {string} root
 * @param {readonly string[]} paths
 * @param {string} message
 * @param {readonly string[]} trailers
 * @param {ReadonlyMap<string, string|null>} checked
 */
function commitLocked(root, paths, message, trailers, checked) {
  const index = indexOf(root, paths);
  const intents = intentsToAdd(root, paths);
  const refused = refusals(root, paths, index, intents);
  if (refused.length > 0) throw new Error(`backlog commit failed: ${refused.join('; ')}`);
  // `git add` refuses a path that holds only a staged deletion (the source of
  // a `git rm` or a `git mv`), and a file in an ignored directory, also a
  // tracked one, unless forced. So it gets the files under `paths` that the
  // index tracks or that are untracked and not ignored, forced: the list holds
  // no ignored file that git does not track. `git commit` gets every path
  // that the index or `HEAD` holds, and takes the staged deletions from them.
  const files = [
    ...new Set(
      gitList(root, ['ls-files', '-z', '-c', '-o', '--exclude-standard', '--', ...literal(paths)]).split('\0'),
    ),
  ].filter(Boolean);
  const add =
    files.length === 0 ? { status: 0, error: undefined } : gitResult(root, ['add', '-f', '--', ...literal(files)]);
  // A git add that did not start staged nothing: its error goes up as it is.
  if (add.error && indexUnchanged(root, paths, index)) throw add.error;
  /** @type {{ why: string, code?: string }} */
  let failure;
  try {
    const res = add.status === 0 ? commitAdded(root, paths, message, trailers, checked) : null;
    if (res !== null && 'head' in res) return res.head;
    failure = res ?? { why: describeExit(add, 'git add') };
  } catch (e) {
    // A git query after the add failed: the index entries go back all the same.
    failure = { why: /** @type {Error} */ (e).message };
  }
  let undo = '';
  try {
    restoreIndex(root, paths, index, intents);
  } catch (e) {
    undo = `; the index entries of ${paths.join(', ')} could not be put back: ${e.message}`;
  }
  const error = new Error(`backlog commit failed: ${failure.why}${undo}`);
  throw failure.code === undefined ? error : Object.assign(error, { code: failure.code });
}

/**
 * The commit of what `git add` staged under `paths`: `{ head }`, the new
 * commit, or null when there was nothing to commit, else why it failed. A git
 * query that fails throws; the caller then puts the index entries back.
 * @param {string} root
 * @param {readonly string[]} paths
 * @param {string} message
 * @param {readonly string[]} trailers
 * @param {ReadonlyMap<string, string|null>} checked
 * @returns {{ head: string|null } | { why: string, code?: string }}
 */
function commitAdded(root, paths, message, trailers, checked) {
  const parent = headOf(root);
  // `git commit` refuses a path that neither the index nor `HEAD` holds: a
  // file staged, never committed and then deleted, which the add took out of
  // the index. The commit leaves such a path out. With no path left, `git
  // commit` would commit the whole index, so there is nothing to commit.
  const held = pathsListed(root, paths, parent === '' ? [] : ['--with-tree=HEAD']);
  if (held.length === 0 || gitAnswer(root, ['diff', '--cached', '--quiet', '--', ...literal(held)]).status === 0) {
    // No commit: `HEAD` must still hold what the caller checked.
    const res = checkCommit(root, paths, null, checked);
    return 'head' in res ? { head: null } : res;
  }
  const added = { ids: objectIds(indexOf(root, paths)), untracked: untrackedOf(root, paths) };
  const commit = gitResult(root, [
    'commit',
    '-q',
    '-m',
    message,
    ...trailers.flatMap((t) => ['--trailer', t]),
    '--',
    ...literal(held),
  ]);
  // A commit whose output could not be read back was made all the same:
  // HEAD moved, so it is checked as a commit that succeeded.
  const failed = commit.status !== 0 && headOf(root) === parent;
  const res = failed ? { why: describeExit(commit, 'git commit') } : checkCommit(root, paths, added, checked);
  if ('head' in res) return res;
  if (!failed) {
    try {
      const made = gitOut(root, ['rev-parse', 'HEAD']);
      gitOut(root, parent === '' ? ['update-ref', '-d', 'HEAD', made] : ['update-ref', 'HEAD', parent, made]);
      res.why += ', so bl undid the commit';
    } catch (e) {
      res.why += `, and bl could not undo the commit: ${e.message}`;
    }
  }
  removeMade(root, paths, added, res);
  return res;
}

/**
 * Remove the files that a commit hook made under `paths` (`madeFiles`) after
 * the commit failed, so that the next commit of `paths` does not take them,
 * and a staged deletion that the hook undid on disk stays a deletion. Adds
 * what it did to `res.why`.
 * @param {string} root
 * @param {readonly string[]} paths
 * @param {Staged} added
 * @param {{ why: string }} res
 */
function removeMade(root, paths, added, res) {
  try {
    const made = madeFiles(root, paths, added);
    for (const file of made) rmSync(join(root, file), { force: true });
    if (made.length > 0) res.why += `; bl removed ${made.join(', ')}, which the commit hook made`;
  } catch (e) {
    res.why += `; bl could not remove the files that the commit hook made: ${/** @type {Error} */ (e).message}`;
  }
}

/** The index entries under `paths`: `git ls-files -s -z` output. */
const indexOf = (/** @type {string} */ root, /** @type {readonly string[]} */ paths) =>
  gitOut(root, ['ls-files', '-s', '-z', '--', ...literal(paths)]);

/** Whether the index entries under `paths` are still `index`; false when git cannot list them. */
function indexUnchanged(/** @type {string} */ root, /** @type {readonly string[]} */ paths, index) {
  try {
    return indexOf(root, paths) === index;
  } catch {
    return false;
  }
}

/**
 * The exit status of `git …args`, a query that answers with exit 0 or 1
 * (such as `diff --quiet` or `check-ignore`); throws when it ends any other way.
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
 * it changes anything. Each file is on disk under `paths`, and git ignores
 * it and the index does not track it:
 *
 * - `HEAD` holds it (`git rm --cached`): its deletion is staged, but `git
 *   commit -- <path>` reads the file from the disk again;
 * - `paths` names it: `git add` does not take it, so no commit would hold it.
 *
 * Any other ignored file inside a directory of `paths` is left out of the
 * commit.
 *
 * Two index entries under `paths` are refused too, because a failed commit
 * could not put them back (`restoreIndex`): an unmerged entry (stages 1 to 3,
 * which `git add` would also resolve with the conflict markers), and an
 * intent-to-add entry whose file is gone from the disk (`git add -N` needs
 * the file).
 * @param {string} root
 * @param {readonly string[]} paths
 * @param {string} index  the `git ls-files -s -z` output under `paths`
 * @param {readonly string[]} intents  the intent-to-add files under `paths`
 * @returns {string[]}
 */
function refusals(root, paths, index, intents) {
  const ignored = gitList(root, ['ls-files', '-z', '-o', '-i', '--exclude-standard', '--', ...literal(paths)])
    .split('\0')
    .filter(Boolean);
  const inHead =
    ignored.length === 0 || headOf(root) === ''
      ? []
      : gitList(root, ['ls-tree', '-r', '-z', '--name-only', 'HEAD', '--', ...literal(ignored)]).split('\0');
  const unmerged = new Set(entriesOf(index).flatMap(({ info, path }) => (info[2] === '0' ? [] : [path])));
  return [
    ...ignored.flatMap((file) => {
      if (inHead.includes(file)) {
        return [`git ignores ${file} and its deletion is staged, but git commit would commit the file on disk again`];
      }
      return paths.includes(file) ? [`git ignores ${file} and does not track it, so bl cannot commit it`] : [];
    }),
    ...[...unmerged].map((file) => `${file} has a merge conflict that is not resolved`),
    ...intents
      .filter((file) => !lstatSync(join(root, file), { throwIfNoEntry: false }))
      .map((file) => `${file} is an intent-to-add entry (git add -N) whose file is gone from the disk`),
  ];
}

/**
 * Whether `HEAD` holds what the caller wrote and checked: `{ head }`, the
 * commit `HEAD` names, when it does, else why not. With `added` (what `git
 * add` staged for the commit just made), a commit hook must not have changed
 * a file of `paths` (`hookChanges`). Each file of `checked` must hold the
 * checked text (`notAsChecked`); when it does not, another writer changed it,
 * and the failure has the code `ECHANGED`. A git query that fails is a
 * failure too, so no unchecked commit stays.
 * @param {string} root
 * @param {readonly string[]} paths
 * @param {Staged | null} added
 * @param {ReadonlyMap<string, string|null>} checked
 * @returns {{ head: string } | { why: string, code?: string }}
 */
function checkCommit(root, paths, added, checked) {
  try {
    const changed = added === null ? [] : hookChanges(root, paths, added);
    if (changed.length > 0) return { why: `a commit hook changed ${changed.join(', ')} after bl wrote it` };
    const unchecked = notAsChecked(root, checked);
    if (unchecked.length > 0) return { why: `${unchecked.join(', ')} changed after bl checked it`, code: 'ECHANGED' };
    return { head: gitOut(root, ['rev-parse', 'HEAD']) };
  } catch (e) {
    return { why: `bl could not check the commit: ${/** @type {Error} */ (e).message}` };
  }
}

/**
 * `git …args` in `root`, as a child result also when `git()` throws: before
 * the child starts (the command history recorder could not make its files)
 * or after it ran (its output could not be read back). The caller then
 * checks whether the add staged anything or the commit was made.
 * @param {string} root
 * @param {readonly string[]} args
 */
function gitResult(root, args) {
  try {
    return git(root, args);
  } catch (error) {
    return { status: null, error };
  }
}

/** The object that `rev` names in `root`, or `''` when it names none; throws when git fails. */
const objectOf = (/** @type {string} */ root, /** @type {string} */ rev) =>
  gitAnswer(root, ['rev-parse', '-q', '--verify', rev]).stdout.trim();

/** The commit `HEAD` names in `root`, or `''` before the first commit. */
const headOf = (/** @type {string} */ root) => objectOf(root, 'HEAD');

/**
 * The records of `git ls-files -s -z` or `git ls-tree -z` output: each is
 * `<info>\t<path>`, where the info words are parted by spaces. The path is
 * all that follows the first tab, so a path may hold tabs too.
 * @param {string} out
 * @returns {{ info: string[], path: string }[]}
 */
const entriesOf = (out) =>
  out
    .split('\0')
    .filter(Boolean)
    .map((entry) => {
      const tab = entry.indexOf('\t');
      return { info: entry.slice(0, tab).split(' '), path: entry.slice(tab + 1) };
    });

/**
 * Each path → its object id, from `git ls-files -s -z` or `git ls-tree -z`
 * output: the hex word before the tab.
 * @param {string} out
 * @returns {Map<string, string|undefined>}
 */
const objectIds = (out) =>
  new Map(entriesOf(out).map(({ info, path }) => [path, info.find((word) => /^[0-9a-f]{40,64}$/.test(word))]));

/**
 * What `git add` left under `paths` before the commit: `ids`, each file of
 * the index → its object, and `untracked`, the files on disk that the index
 * does not track, ignored ones too.
 * @typedef {{ ids: Map<string, string|undefined>, untracked: Set<string> }} Staged
 */

/** The files under `paths` on disk that the index does not track, ignored ones too. */
const untrackedOf = (/** @type {string} */ root, /** @type {readonly string[]} */ paths) =>
  new Set(
    gitList(root, ['ls-files', '-z', '-o', '--', ...literal(paths)])
      .split('\0')
      .filter(Boolean),
  );

/**
 * The files under `paths` on disk that the index does not track and that were
 * not on disk before the commit (`added`): the files a commit hook made, also
 * one whose deletion the index holds.
 * @param {string} root
 * @param {readonly string[]} paths
 * @param {Staged} added
 */
const madeFiles = (root, paths, added) => [...untrackedOf(root, paths)].filter((file) => !added.untracked.has(file));

/**
 * The files under `paths` of a commit just made that a commit hook changed:
 * the commit holds another object than `added` (what `git add` staged), the
 * file differs from the commit, or the file is on disk, untracked, and was
 * not before the commit (a file the hook made, also one whose deletion the
 * commit holds). A path may be a directory: the files are compared one by one
 * (`ls-tree -r`), as `ls-files` lists them.
 * @param {string} root
 * @param {readonly string[]} paths
 * @param {Staged} added
 */
function hookChanges(root, paths, added) {
  const committed = objectIds(gitOut(root, ['ls-tree', '-r', '-z', 'HEAD', '--', ...literal(paths)]));
  const live = gitOut(root, ['diff', '--name-only', '-z', 'HEAD', '--', ...literal(paths)]).split('\0');
  const files = [...new Set([...added.ids.keys(), ...committed.keys()])];
  const made = madeFiles(root, paths, added);
  const changed = files.filter((file) => committed.get(file) !== added.ids.get(file) || live.includes(file));
  return [...new Set([...changed, ...made])];
}

/**
 * The files of `checked` whose object in the commit just made is not the
 * object git makes of the text the caller checked, or present where the
 * caller found none. git makes the object as `git add` does (`git
 * hash-object --path`), with its line-ending conversion and its filters.
 * `git add` keeps the CRLF of a file whose entry in the index already holds
 * CRLF, but `hash-object` reads no index: so an object that git checks out
 * as the checked text (`git cat-file --filters`) holds it too. A link inside
 * the backlog is compared at the file it resolves to, whose text the caller
 * read. A file that git ignores and does not track is left out: `git add`
 * does not take it. Such a file is inside a directory of `paths`, because
 * `refusals` refuses one that `paths` names.
 * @param {string} root
 * @param {ReadonlyMap<string, string|null>} checked
 */
function notAsChecked(root, checked) {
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
    const committed = objectOf(root, `HEAD:${at}`);
    if (text === null) return committed === '' ? [] : [file];
    if (committed === gitOut(root, ['hash-object', `--path=${at}`, '--stdin'], stdin(text))) return [];
    if (committed === '') return [file];
    return committedText(root, file) === text ? [] : [file];
  });
}

/**
 * The text of the backlog file `path` at `HEAD`, as git checks it out (`git
 * cat-file --filters`), or null when `HEAD` has no such file. A link inside
 * the backlog is read at the file it resolves to.
 * @param {string} root
 * @param {string} path  relative to `root`
 * @returns {string|null}
 */
export function committedText(root, path) {
  const checkout = git(root, ['cat-file', '--filters', `HEAD:${resolved(root, path)}`]);
  return checkout.status === 0 ? checkout.stdout : null;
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

/**
 * The files under `paths` that the index holds as intent-to-add (`git add
 * -N`), new or over a file of `HEAD`, on disk or gone from it: only for them
 * does `git diff --cached` give another status, or none, with
 * `--ita-visible-in-index` than with `--ita-invisible-in-index`.
 * @param {string} root
 * @param {readonly string[]} paths
 */
function intentsToAdd(root, paths) {
  const staged = (/** @type {string} */ ita) => {
    const args = ['diff', '--cached', '--name-status', '-z', '--no-renames', ita, '--', ...literal(paths)];
    const words = gitList(root, args).split('\0');
    /** @type {Map<string, string>} path → status */
    const statuses = new Map();
    for (let i = 0; i + 1 < words.length; i += 2) statuses.set(words[i + 1], words[i]);
    return statuses;
  };
  const visible = staged('--ita-visible-in-index');
  const invisible = staged('--ita-invisible-in-index');
  return [...new Set([...visible.keys(), ...invisible.keys()])].filter(
    (path) => visible.get(path) !== invisible.get(path),
  );
}

/**
 * Put the index entries of `paths` back to `index`, the `git ls-files -s -z`
 * output read before the add, and `intents`, its intent-to-add files
 * (`intentsToAdd`). `git reset` gives each path the entry of `HEAD`, so a
 * path the index did not hold leaves it again: a staged deletion stays
 * staged. An intent-to-add file is one again.
 *
 * @param {string} root
 * @param {readonly string[]} paths
 * @param {string} index
 * @param {readonly string[]} intents
 */
function restoreIndex(root, paths, index, intents) {
  gitOut(root, ['reset', '-q', '--', ...literal(paths)]);
  const entries = entriesOf(index);
  const held = new Set(entries.map(({ path }) => path).filter((path) => !intents.includes(path)));
  const gone = gitList(root, ['ls-files', '-z', '--', ...literal(paths)])
    .split('\0')
    .filter((path) => path !== '' && !held.has(path));
  if (gone.length > 0) gitOut(root, ['update-index', '--force-remove', '--', ...gone]);
  for (const { info, path } of entries) {
    if (!held.has(path)) continue;
    const [mode, sha] = info;
    gitOut(root, ['update-index', '--add', '--cacheinfo', `${mode},${sha},${path}`]);
  }
  // Forced, as the add before the commit: an intent-to-add file may be in an ignored directory.
  if (intents.length > 0) gitOut(root, ['add', '-N', '-f', '--', ...literal(intents)]);
}
