/**
 * follow.js — the journal of the backlog checkout, the follow that brings the
 * checkout to a commit, and the one function that takes the backlog lock for
 * the store and the commands.
 *
 * A writer that moves `main` first notes in the journal (`.bl/journal.json`,
 * which git ignores) the commit and, for each file that the move changes, the
 * hash of the text that the checkout holds, or null for a file that is not
 * there. Then it moves `main`, follows, and drops the entry. A `bl` that a
 * kill ends on the way leaves the entry, and the next take of the backlog lock
 * (`underBacklogLock`) finishes it before it does anything else.
 *
 * The follow takes the files that the commit removes first. The follow of one
 * file: a file that holds what the commit holds gets the commit's mode and is done; a
 * file that holds the noted text (or is absent where the note is null) gets
 * the commit's text, or goes when the commit has no such file; any other file
 * holds an edit that is not bl's, and keeps it. A file is compared and written
 * by its bytes. A directory or a link in the checkout, and an entry of the
 * commit that is not a regular file, are never replaced either. Such a path is held: the
 * journal names it until the file holds what `HEAD` holds, and bl warns once
 * with the two commands that settle it. Each step is safe to run again, so a
 * follow that a kill cut short is finished by the same function.
 *
 * Only a process that holds the backlog lock reads or writes the journal,
 * and every writer of it holds that lock, so the finish never asks whether
 * another writer is alive.
 */

import { chmodSync, lstatSync, readdirSync, readFileSync, rmdirSync, unlinkSync, mkdirSync } from 'fs';
import { dirname, join } from 'path';
import { atomicWriteFile } from '../lib/atomic-write.js';
import { describeExit, git, gitOut } from '../lib/child.js';
import { assertHeld } from '../lib/kernel-lock.js';
import { LOCK_FILE, withLock } from '../lib/lock.js';
import { withMainSyncLock } from '../lib/main-sync.js';
import { shellWord } from '../lib/shell-word.js';
import { warn } from '../lib/stderr.js';
import { checkValue } from '../config/check.js';
import { checkedOutBranch, committedBytes, isAncestor, modesOf } from './commit.js';
import { jsonFile, jsonText, throwFaults } from './item-json.js';
import { checkInside } from './items.js';
import { literal, spellingProblem } from './paths.js';
import { digest } from './signatures.js';
import JOURNAL_SCHEMA from './schemas/journal.schema.json' with { type: 'json' };

/**
 * @typedef {{ commit: string, files: Record<string, string|null> }} JournalEntry
 * @typedef {{ entries: JournalEntry[], held: Record<string, string> }} Journal
 */

/** The journal file, backlog-relative. */
export const JOURNAL = join('.bl', 'journal.json');

/** A journal with no entry and no held path: the one that no file stands for. */
const EMPTY = () => /** @type {Journal} */ ({ entries: [], held: {} });

/**
 * A new record keyed by backlog paths, with the entries of `from`: it has no
 * prototype, so a path such as `__proto__` or `constructor` is a key of its
 * own like any other. Read it with `Object.hasOwn`.
 * @template T
 * @param {Record<string, T>} [from]
 * @returns {Record<string, T>}
 */
export const pathRecord = (from = {}) => Object.assign(Object.create(null), from);

/** Whether `journal` has no entry and no held path. */
const isEmpty = (/** @type {Journal} */ journal) =>
  journal.entries.length === 0 && Object.keys(journal.held).length === 0;

/**
 * The journal of the backlog `root`, empty when its file is not there. A file
 * that is not JSON or fails the journal's schema is an error that names the
 * file, and the file stays.
 * @param {string} root
 * @returns {Journal}
 */
export function readJournal(root) {
  const path = join(root, JOURNAL);
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return EMPTY();
    throw e;
  }
  const { faults, value } = jsonFile(text, (v) => checkValue(JOURNAL_SCHEMA, v));
  throwFaults(path, faults);
  return /** @type {Journal} */ (value);
}

/**
 * Write `journal` as the journal of `root`, whole or not at all
 * (`atomicWriteFile`). A journal with no entry and no held path removes the file.
 * @param {string} root
 * @param {Journal} journal
 */
export function writeJournal(root, journal) {
  const path = join(root, JOURNAL);
  if (isEmpty(journal)) {
    try {
      unlinkSync(path);
    } catch (e) {
      if (/** @type {NodeJS.ErrnoException} */ (e).code !== 'ENOENT') throw e;
    }
    return;
  }
  atomicWriteFile(root, path, jsonText(journal));
}

/**
 * The permission bits of the regular file `path` in `commit`, `null` when
 * `commit` has no file there (no entry, or a directory, whose files are
 * paths of their own), or `undefined` for another entry (a link or a
 * submodule).
 * @param {string} root
 * @param {string} commit
 * @param {string} path
 * @returns {number|null|undefined}
 */
function modeOf(root, commit, path) {
  const modes = modesOf(root, commit, [path]);
  if (!modes.has(path)) return null;
  const mode = modes.get(path);
  if (mode !== undefined) return mode;
  return isTree(root, commit, path) ? null : undefined;
}

/** Whether `commit` has a directory at `path`. */
const isTree = (/** @type {string} */ root, /** @type {string} */ commit, /** @type {string} */ path) =>
  git(root, ['cat-file', '-t', `${commit}:${path}`]).stdout.trim() === 'tree';

/**
 * What the checkout of `root` holds at `path`: the bytes of a regular file,
 * null for nothing, or undefined for an entry of another kind (a directory or
 * a link, or a file where a directory of `path` goes), which the follow never
 * replaces.
 * @param {string} root
 * @param {string} path
 * @returns {Buffer|null|undefined}
 */
export function checkoutBytes(root, path) {
  const abs = join(root, path);
  const st = entryAt(abs);
  if (st === null) return undefined;
  if (st === undefined) return null;
  if (!st.isFile()) return undefined;
  checkInside({ backlogDir: root }, path);
  return readFileSync(abs);
}

/**
 * The `lstat` of `abs`: undefined when nothing is there, null when a file
 * stands where one of its directories goes (`ENOTDIR`).
 * @param {string} abs
 * @returns {import('fs').Stats|null|undefined}
 */
function entryAt(abs) {
  try {
    return lstatSync(abs, { throwIfNoEntry: false });
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOTDIR') return null;
    throw e;
  }
}

/** Whether two contents are the same: the same bytes, or both absent. */
export const same = (/** @type {Buffer|null} */ a, /** @type {Buffer|null} */ b) =>
  a !== null && b !== null ? a.equals(b) : a === b;

/**
 * Whether the checkout of `root` holds at `path` what `HEAD` holds: nothing
 * where `HEAD` has no entry; for a regular file of `HEAD`, a regular file
 * with its bytes and its executable bit, whatever the index says; else an
 * entry that `git diff HEAD` finds no change in (its kind and its target).
 * @param {string} root
 * @param {string} path
 */
function settled(root, path) {
  const mode = modeOf(root, 'HEAD', path);
  if (mode === null) return !entryAt(join(root, path));
  if (mode !== undefined) {
    const now = checkoutBytes(root, path);
    if (!now || !now.equals(/** @type {Buffer} */ (committedBytes(root, path, 'HEAD')))) return false;
    return ((lstatSync(join(root, path)).mode ^ mode) & 0o100) === 0;
  }
  const r = git(root, ['diff', '--quiet', 'HEAD', '--', ...literal([path])]);
  if (r.status === 0 || r.status === 1) return r.status === 0;
  throw new Error(describeExit(r, `git diff --quiet HEAD -- ${path}`));
}

/**
 * Give the file `abs` the permission bits `mode` when its executable bit is
 * not the one of `mode`: git keeps no other bit of a file's mode.
 * @param {string} abs
 * @param {number} mode
 */
function syncMode(abs, mode) {
  if (((lstatSync(abs).mode ^ mode) & 0o100) !== 0) chmodSync(abs, mode);
}

/** Remove the directory `dir` and each parent below `root` that this leaves empty. */
function removeEmptyDirs(root, dir) {
  for (let d = dir; d !== root && d.startsWith(root); d = dirname(d)) {
    if (!entryAt(d)?.isDirectory() || readdirSync(d).length > 0) return;
    rmdirSync(d);
  }
}

/**
 * The text and the mode that the follow gives one file, which its caller
 * already has: `mode` undefined gives the file the mode of a new file.
 * @typedef {{ text: string, mode: number|undefined }} Given
 */

/**
 * Bring each file of `files` in the checkout of `root` to what `commit` holds,
 * by the rule of this module's header, then set the index entries of the done
 * paths to those of `HEAD` with one `git reset`. Gives the held paths. A run
 * that a kill cut short, run again, gives the same end state. A path of
 * `given` gets the text and the mode that `given` holds for it, and bl asks
 * git nothing for it: the caller has the texts that `commit` holds.
 * @param {string} root
 * @param {string} commit
 * @param {Record<string, string|null>} files  each path with the hash of the text bl expects, or null
 * @param {ReadonlyMap<string, Given>} [given]
 * @returns {string[]}  the held paths
 */
export function follow(root, commit, files, given = new Map()) {
  /** @type {string[]} */
  const done = [];
  /** @type {string[]} */
  const held = [];
  const planned = Object.entries(files).map(([path, noted]) => {
    const known = given.get(path);
    return { path, noted, known, mode: known === undefined ? modeOf(root, commit, path) : known.mode };
  });
  // Removals first: a file that the commit removes may stand where a directory of an added file goes,
  // and a directory that the commit empties where an added file goes.
  planned.sort((a, b) => Number(a.mode !== null) - Number(b.mode !== null));
  for (const { path, noted, known, mode } of planned) {
    const abs = join(root, path);
    let now = checkoutBytes(root, path);
    // A file that the commit removes is gone also when a file stands where its directory went, or when
    // the commit's own directory stands at its path: an earlier run of this follow got that far.
    if (now === undefined && known === undefined && mode === null) {
      const st = entryAt(abs);
      if (st === null || (st?.isDirectory() && isTree(root, commit, path))) now = null;
    }
    // An entry of another kind, in the commit or in the checkout, is held.
    if ((known === undefined && mode === undefined) || now === undefined) {
      held.push(path);
      continue;
    }
    const target =
      known !== undefined ? Buffer.from(known.text, 'utf8') : mode === null ? null : committedBytes(root, path, commit);
    if (same(now, target)) {
      // The same bytes: the file gets the commit's mode, as a write would give it.
      if (now !== null && mode) syncMode(abs, mode);
      // A removal that an earlier run cut short before its directories went.
      if (target === null) removeEmptyDirs(root, dirname(abs));
      done.push(path);
      continue;
    }
    const expected = noted === null ? now === null : now !== null && digest(now) === noted;
    if (!expected) {
      held.push(path);
      continue;
    }
    if (target === null) {
      unlinkSync(abs);
      removeEmptyDirs(root, dirname(abs));
    } else {
      mkdirSync(dirname(abs), { recursive: true });
      try {
        atomicWriteFile(root, abs, target, { unchanged: now, mode: mode ?? undefined });
      } catch (e) {
        // A hand save between the compare and the rename: the file keeps it.
        if (/** @type {NodeJS.ErrnoException} */ (e).code !== 'ECHANGED') throw e;
        held.push(path);
        continue;
      }
    }
    done.push(path);
  }
  if (done.length > 0) gitOut(root, ['reset', '-q', '--', ...literal(done)]);
  return held;
}

/**
 * Warn that the path `path` of `root` did not follow `commit`, with why, and
 * the two commands that settle it: one that drops what the checkout holds
 * there and gives it what `HEAD` holds, and one that commits it.
 * @param {string} root
 * @param {string} path
 * @param {string} commit
 */
function warnHeld(root, path, commit) {
  const st = entryAt(join(root, path));
  const why =
    modeOf(root, commit, path) === undefined
      ? `is not a regular file in commit ${commit}`
      : st === null
        ? 'is under a file of the checkout'
        : st?.isDirectory()
          ? 'is a directory in the checkout'
          : st?.isSymbolicLink()
            ? 'is a link in the checkout'
            : 'holds an edit that bl did not make';
  warn(
    `${path} ${why}, so it did not follow commit ${commit}, and bl writes no change to it until ` +
      `it holds what HEAD holds; ${settleCommands(root, path)}`,
  );
}

/**
 * The two commands that settle the held path `path` of `root`: one that drops
 * what the checkout holds there and gives it what `HEAD` holds, and one that
 * commits it. Each git command names the path as a literal pathspec, so it
 * acts on that path only. A name that `bl sync --commit --path` refuses by its
 * spelling is committed with git.
 * @param {string} root
 * @param {string} path
 */
export function settleCommands(root, path) {
  const abs = join(root, path);
  const st = entryAt(abs) ?? undefined;
  const remove = st === undefined ? [] : [`rm ${st.isDirectory() ? '-r ' : ''}-- ${shellWord(abs)}`];
  const inRoot = `git -C ${shellWord(root)}`;
  const spec = shellWord(literal([path])[0]);
  const drop =
    modeOf(root, 'HEAD', path) === null
      ? [`${inRoot} reset -q -- ${spec}`, ...remove]
      : [...(st?.isDirectory() ? remove : []), `${inRoot} checkout HEAD -- ${spec}`];
  const keep =
    spellingProblem(path) === null
      ? `bl sync --commit -m <message> --item <id>, with the id of the file's item, or of any item and ` +
        `--path ${shellWord(path)} for a file outside the item directories`
      : `${inRoot} add -A -- ${spec} && ${inRoot} commit -m <message> -- ${spec}`;
  return `to drop it: ${drop.join(' && ')}; to keep it: ${keep}`;
}

/**
 * Note each path of `paths` in `held` as held by `commit`, and warn once for
 * each that `held` did not name yet.
 * @param {string} root
 * @param {Record<string, string>} held
 * @param {readonly string[]} paths
 * @param {string} commit
 */
function hold(root, held, paths, commit) {
  for (const path of paths) {
    if (!Object.hasOwn(held, path)) warnHeld(root, path, commit);
    held[path] = commit;
  }
}

/**
 * Add `entry` to the end of the journal of `root`. The caller holds the
 * backlog lock, and moves `main` to the entry's commit next.
 * @param {string} root
 * @param {JournalEntry} entry
 */
export function journalAdd(root, entry) {
  const journal = readJournal(root);
  writeJournal(root, { ...journal, entries: [...journal.entries, entry] });
}

/**
 * Drop the journal entry of `commit` from the journal of `root`, and note
 * each path of `held` as held by `commit`, with one warning for each path
 * that was not held yet. The caller holds the backlog lock, and `main` either
 * holds `commit` and its follow gave `held`, or never got it.
 * @param {string} root
 * @param {string} commit
 * @param {readonly string[]} held
 */
export function journalSettle(root, commit, held) {
  const journal = readJournal(root);
  const paths = pathRecord(journal.held);
  hold(root, paths, held, commit);
  writeJournal(root, { entries: journal.entries.filter((entry) => entry.commit !== commit), held: paths });
}

/**
 * The end of the message of a writer that cannot know whether `main` holds its
 * commit (the code `EUNCERTAIN`): its journal entry stays for the next take of
 * the backlog lock, which follows the commit when `main` holds it.
 */
export const FOLLOWS_LATER = 'the next bl command that takes the backlog lock makes the checkout follow main';

/**
 * The end of a writer that moved `main` of `root` to `commit` after it noted
 * `files` in the journal (`journalAdd`): the checkout follows (`follow`, with
 * `given`), and the entry goes with its held paths noted (`journalSettle`).
 * The caller holds the backlog lock. A follow that fails, such as on a full
 * disk, throws an error that says that `main` holds `commit` and that the next
 * bl command finishes the checkout; the entry stays for it.
 * @param {string} root
 * @param {string} commit
 * @param {Record<string, string|null>} files
 * @param {ReadonlyMap<string, Given>} [given]
 */
export function followEntry(root, commit, files, given) {
  try {
    journalSettle(root, commit, follow(root, commit, files, given));
  } catch (e) {
    throw new Error(
      `main holds commit ${commit}, but bl could not finish its checkout: ` +
        `${/** @type {Error} */ (e).message}; the next bl command finishes the checkout`,
      { cause: e },
    );
  }
}

/**
 * Finish the journal of `root`, which a `bl` that was killed may have left.
 * The caller holds the backlog lock. While `HEAD` is detached it does nothing.
 * Else, under the main sync lock, it takes each entry in order: an entry whose
 * commit is not an ancestor of `HEAD` never reached `main`, and goes with no
 * file touched; any other entry is followed, its held paths go to `held`, and
 * it goes. Then each held path whose file holds what `HEAD` holds is cleared.
 * Each path that is held anew gives one warning. When git fails to answer
 * whether `HEAD` holds an entry's commit, it throws before it touches a file,
 * and the journal stays as it was. When the main sync lock stays
 * taken past `lockTimeoutMs` (`withMainSyncLock`'s default when not given), it
 * throws an error that names the journal.
 * @param {string} root
 * @param {{ lockTimeoutMs?: number }} [options]
 */
export async function finishJournal(root, { lockTimeoutMs } = {}) {
  assertHeld(join(root, LOCK_FILE), 'the backlog lock', 'finishing the journal');
  const journal = readJournal(root);
  if (isEmpty(journal)) return;
  if (checkedOutBranch(root) === '') return;
  const finish = () => {
    const held = pathRecord(journal.held);
    // Every answer comes before the first follow, so a git that fails to answer leaves no file touched.
    const reached = journal.entries.filter(({ commit }) => isAncestor(root, commit, 'HEAD'));
    for (const { commit, files } of reached) hold(root, held, follow(root, commit, files), commit);
    for (const path of Object.keys(held)) {
      if (settled(root, path)) delete held[path];
    }
    writeJournal(root, { entries: [], held });
  };
  if (journal.entries.length === 0) return finish();
  const result = await withMainSyncLock(root, finish, { lockTimeoutMs });
  if (result !== undefined && 'state' in result) {
    throw new Error(
      `cannot finish the journal ${join(root, JOURNAL)}: timed out waiting for ${result.lockPath} (PID ${result.holder})`,
    );
  }
}

/**
 * Run `fn` holding the backlog lock of `root` (`withLock`), after the journal
 * that a killed `bl` left is finished (`finishJournal`). The store and the
 * commands take the backlog lock only through here. `options` are `withLock`'s.
 * When the finish fails, `fn` does not run and the error is thrown: a git
 * child of the follow that fails, or a main sync lock that stays taken past
 * its wait.
 * @template T
 * @param {string} root
 * @param {(handle: import('../lib/kernel-lock.js').LockHandle | undefined) => T | Promise<T>} fn
 * @param {Parameters<typeof withLock>[2]} [options]
 * @returns {Promise<T>}
 */
export async function underBacklogLock(root, fn, options = {}) {
  return await withLock(
    root,
    async (handle) => {
      await finishJournal(root);
      return await fn(handle);
    },
    options,
  );
}
