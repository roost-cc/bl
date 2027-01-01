/**
 * commit-view.js — the commit view, and the git reads of the
 * store's history (`gitOutput`, `catFile`).
 *
 * A read command that reads the git history (`bl burnup`, `bl timing`, `bl history --commits`)
 * holds no backlog lock across `git log`. It reads the item records and the history as
 * of one commit, and holds the backlog lock only to read which commit that is. A commit never
 * changes, so the records and the history of one commit are one state of the backlog.
 */

import { describeExit, git } from '../lib/child.js';
import { underBacklogLock } from './follow.js';
import { headOf } from './commit.js';
import { itemDefinition, itemTypes, keptRead, namedListing } from './items.js';
import { keptParses } from './parse-cache.js';

/**
 * @typedef {import('./items.js').StoreContext} StoreContext
 */

/**
 * A commit view of `ctx`: a store context that answers every read of the backlog from
 * the commit that `HEAD` names when the view is made, the item directories, the item files and the
 * graph files. So a file that is changed on disk and not committed does not show in it.
 *
 * 1. It takes the backlog lock, reads `HEAD` (`headOf`, `git rev-parse`), and frees the lock. A
 *    store write and a rebase of the backlog move `HEAD` under that lock, so the commit is never one
 *    that a rebase is passing through.
 * 2. It lists every file of the commit with one `git ls-tree -r -z`.
 * 3. It gives each type's item directories from that list, under the `dir` of the type's definition,
 *    through the rule of a read of the directory on disk (`namedListing`). It checks nothing on disk,
 *    so a `dir` that is a link on disk does not change the view. A file of the commit at the `dir`
 *    or above it is an error, as on disk.
 * 4. At the first read of a text, it reads every file of the commit with one
 *    `git cat-file --batch`. `backlogText` then answers each read from those texts. A caller that
 *    reads no text, such as `bl history --commits`, does not start this child. An object that git
 *    cannot give, in a repository that lacks it, is an error at that read. A read of a path
 *    that is a directory in the commit, or that is below a file of the commit, is an error, as on
 *    disk.
 *
 * A commit view is a listing view: it has `listings` and a parse cache, `parses` (the one of `ctx`
 * when `ctx` is a listing view). So `listingView` gives it back as it is,
 * `onListingView` runs a selection on it with no check of `HEAD`, and `storeWrite` refuses it. It
 * has no `graphTexts`, also when `ctx` is a listing view that has them, so `graphFileText` takes a
 * graph's text from `backlogText`. Its `commit` is
 * the commit from which `itemHistory` starts its `git log`. A commit view of a commit view is that
 * view.
 *
 * The view does not change the configuration, which the process loaded from disk; the run state of
 * a record, which reads the item lock of this machine (`readRunState`); the command history
 * (`.bl/history`), which git does not hold; or what a command of a shop predicate reads. A link in
 * the commit gives its text, the path that it names. While another command holds the backlog lock,
 * the view waits, and exits 1 after 60 s (`acquireLock`). The finish of a journal that a killed
 * `bl` left, under the lock (`underBacklogLock`), can throw too. A git child that fails is an error
 * that names it (`gitOutput`).
 *
 * @template {StoreContext} C
 * @param {C} ctx
 * @returns {Promise<C>}
 */
export async function commitView(ctx) {
  if (ctx.commit !== undefined) return ctx;
  const commit = await underBacklogLock(ctx.backlogDir, () => headOf(ctx.backlogDir));
  // Each entry is `<mode> <type> <oid>`, a tab and the path (`git help ls-tree`, `-z`).
  const files = String(gitOutput(ctx, ['ls-tree', '-r', '-z', commit]))
    .split('\0')
    .filter((entry) => entry !== '')
    .map((entry) => {
      const tab = entry.indexOf('\t');
      return { oid: entry.slice(0, tab).split(' ')[2], path: entry.slice(tab + 1) };
    });
  const blobs = new Set(files.map(({ path }) => path));
  // Each directory of the commit: every path above a file.
  const trees = new Set(files.flatMap(({ path }) => pathsAbove(path)));
  /** The path above `path` that is a file in the commit, or `null`. */
  const fileAbove = (/** @type {string} */ path) => pathsAbove(path).find((above) => blobs.has(above)) ?? null;
  const listings = new Map(
    itemTypes(ctx).map((type) => [
      type,
      keptRead(() => {
        // The `dir` of the type's definition: a path in the commit, which no link on disk changes.
        const dir = /** @type {string} */ (itemDefinition(ctx, type).dir);
        // As a read of the `dir` on disk (`dirListing`): a file at the `dir` or above it is an error.
        if (blobs.has(dir) || fileAbove(dir) !== null) {
          throw new Error(`the dir of type ${type}, ${dir}, is not a directory`);
        }
        const inDir = files
          .filter(({ path }) => path.startsWith(`${dir}/`))
          .map(({ path }) => path.slice(dir.length + 1));
        // A directory of the `dir` is the first part of the path of a file below it.
        const names = inDir.filter((rest) => rest.includes('/')).map((rest) => rest.slice(0, rest.indexOf('/')));
        return namedListing(ctx, type, dir, [...new Set(names)]);
      }),
    ]),
  );
  /** @type {Map<string, string> | undefined} */
  let texts;
  // As a read of the file on disk (`backlogText`): a directory at the path, or a file above it, is an error.
  const committed = (/** @type {string} */ path) => {
    if (trees.has(path)) throw new Error(`${path} is a directory in commit ${commit}, not a file`);
    const above = fileAbove(path);
    if (above !== null) throw new Error(`${above} is a file in commit ${commit}, not a directory`);
    if (texts === undefined) {
      const read = catFile(
        ctx,
        files.map(({ oid }) => oid),
      );
      // `git ls-tree` listed each object: one that git cannot give is missing, not an empty file.
      const missing = files.findIndex((_, i) => read[i] === null);
      if (missing !== -1) {
        throw new Error(
          `git cat-file: ${files[missing].path} in commit ${commit}: object ${files[missing].oid} is missing`,
        );
      }
      texts = new Map(files.map(({ path: file }, i) => [file, /** @type {string} */ (read[i])]));
    }
    return texts.get(path) ?? null;
  };
  // The graph texts of a listing view are of an older state: the view reads the commit's.
  const { graphTexts: _older, ...rest } = ctx;
  return /** @type {C} */ ({ ...rest, commit, listings, committed, parses: rest.parses ?? keptParses() });
}

/** Each path above the backlog path `path`, the top one first: `a` and `a/b` for `a/b/c`. */
const pathsAbove = (/** @type {string} */ path) =>
  path
    .split('/')
    .slice(0, -1)
    .map((_, i, parts) => parts.slice(0, i + 1).join('/'));

/**
 * The text of each object of `names` (`<rev>:<path>` or an object id), in their order, or `null`
 * for one that is not there: one `git cat-file --batch -Z`. A NUL ends each request and each reply
 * line, because a path may hold a newline and never holds a NUL. git gives the same reply for a
 * path that the commit does not hold and for an object that the repository lacks, so `null` is
 * either (`itemHistory` tells them apart).
 * @param {StoreContext} ctx
 * @param {string[]} names
 * @returns {Array<string | null>}
 */
export function catFile(ctx, names) {
  const out = /** @type {Buffer} */ (
    gitOutput(ctx, ['cat-file', '--batch', '-Z'], names.map((name) => `${name}\0`).join(''))
  );
  // Each reply is `<oid> <type> <size>`, a NUL, `size` bytes and a NUL, or
  // `<object> missing` and a NUL (`git help cat-file`, `-Z`).
  let at = 0;
  return names.map(() => {
    const end = out.indexOf(0x00, at);
    const header = out.toString('utf8', at, end);
    at = end + 1;
    if (header.endsWith(' missing')) return null;
    const size = Number(header.split(' ')[2]);
    const text = out.toString('utf8', at, at + size);
    at += size + 1;
    return text;
  });
}

/**
 * The stdout of `git …args` in the backlog, as text, or as a `Buffer` when
 * `input` is given as its stdin (a reply's size is in bytes). `env`, when
 * given, is the child's environment. A child that fails is an error that
 * names `git <subcommand>`.
 * @param {StoreContext} ctx
 * @param {string[]} args
 * @param {string} [input]
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | Buffer}
 */
export function gitOutput(ctx, args, input, env) {
  const what = `git ${args[0]}`;
  const opts = {
    ...(input !== undefined && { input, stdio: ['pipe', 'pipe', 'pipe'], encoding: 'buffer' }),
    ...(env !== undefined && { env }),
  };
  const r = git(ctx.backlogDir, args, /** @type {import('../lib/child.js').ChildOptions} */ (opts));
  if (r.error || r.status !== 0) throw new Error(`${what}: ${describeExit(r, what)}`);
  return r.stdout;
}
