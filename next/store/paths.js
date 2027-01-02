/**
 * paths.js — the backlog paths that a command names, and their Markdown files.
 * `bl format`, `bl lint` and `sync --commit` share them.
 *
 * - `namedPaths` gives the directory of each `--item` and each `--path`,
 *   checked. A `--path` reaches `git` as a pathspec, so anything wider than
 *   one named file or directory is refused: a pathspec, a glob, a path that
 *   is not normalized, a type's whole directory. A path inside an item's
 *   directory is refused too: a directory of a type's directory whose name
 *   reads as an item (`itemIdOfName`), on disk or gone from it, so item data
 *   never reaches a commit without its check and its `Bl-Item` trailer.
 *   Other files and directories of a type's directory are not
 *   item data.
 * - `markdownFiles` gives the `.md` files under those paths: every file, or
 *   only the changed ones.
 */

import { existsSync, statSync } from 'fs';
import { join } from 'path';
import { git } from '../lib/child.js';
import { checkInside, existingItem, itemIdOfName, itemTypes, typeDir } from './items.js';

/** @typedef {import('./items.js').StoreContext} StoreContext */

/** A `--path` that `namedPaths` refuses; the ops make it their usage error. */
export class PathRefused extends Error {}

/** Whether the backlog-relative `path` is `dir` or inside it. */
export const within = (/** @type {string} */ path, /** @type {string} */ dir) =>
  path === dir || path.startsWith(`${dir}/`);

/**
 * Each of `paths` as a pathspec that git reads as the file or directory it
 * names (`:(literal)`): a name such as `key[1].md` is not a glob that also
 * matches `key1.md`. Every pathspec of a name that bl read from a listing or
 * from the disk goes through here.
 * @param {readonly string[]} paths  backlog-relative
 */
export const literal = (paths) => paths.map((p) => `:(literal)${p}`);

/**
 * Why `--path` refuses the name `p` by its spelling, or `null`: a name that
 * starts with a colon reads as a git pathspec, and glob characters read as a
 * pattern.
 * @param {string} p
 * @returns {string|null}
 */
export function spellingProblem(p) {
  if (p.startsWith(':')) return 'is a git pathspec, not a path';
  if (/[*?[\]\\]/.test(p)) return 'holds glob characters';
  return null;
}

/**
 * Why the `--path` value `p` is refused, or `null` when it names one backlog
 * file or directory that is not item data.
 * @param {StoreContext} ctx
 * @param {string} p
 * @returns {string|null}
 */
function pathProblem(ctx, p) {
  if (p === '') return 'is empty';
  const spelling = spellingProblem(p);
  if (spelling !== null) return spelling;
  if (p.startsWith('/')) return 'is absolute, not relative to the backlog';
  const segments = p.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return 'is not a normalized relative path';
  if (segments[0] === '.git') return 'is inside .git/';
  for (const type of itemTypes(ctx)) {
    const dir = typeDir(ctx, type);
    if (within(dir, p)) return `names the item directory ${dir}, or more`;
    if (!p.startsWith(`${dir}/`)) continue;
    // By its name, so an item directory that is gone from the disk, or renamed, is item data too.
    // A name with nothing below it is item data only as a directory: a plain file is not.
    const [name, ...below] = p.slice(dir.length + 1).split('/');
    const id = itemIdOfName(ctx, type, name)?.id;
    if (id !== undefined && (below.length > 0 || isDirectory(ctx, p))) {
      return `is inside the directory of ${id}: name it with --item ${id}`;
    }
  }
  if (existsSync(join(ctx.backlogDir, p))) return null;
  const r = git(ctx.backlogDir, ['ls-files', '--with-tree=HEAD', '--', p]);
  if (r.status === 0 && r.stdout.trim() !== '') return null;
  return 'is neither on disk nor tracked by git';
}

/**
 * Whether the backlog path `p` is a directory on disk, or one that the index
 * or `HEAD` tracks a file in.
 * @param {StoreContext} ctx
 * @param {string} p
 * @throws {Error} when git cannot list the files
 */
function isDirectory(ctx, p) {
  if (statSync(join(ctx.backlogDir, p), { throwIfNoEntry: false })?.isDirectory()) return true;
  const files = gitList(ctx.backlogDir, ['ls-files', '-z', '--with-tree=HEAD', '--', ...literal([p])]);
  return files.split('\0').some((f) => f.startsWith(`${p}/`));
}

/**
 * The backlog-relative directory of each item of `items` with its old
 * directories (`oldItemDirs`), and each path of `paths`, in that order, each
 * once.
 * @param {StoreContext} ctx
 * @param {{ items?: readonly string[], paths?: readonly string[] }} named
 * @returns {string[]}
 * @throws {PathRefused} that names the first refused `--path` and why
 * @throws {Error} that names an item that does not exist
 */
export function namedPaths(ctx, { items = [], paths = [] }) {
  for (const p of paths) {
    const problem = pathProblem(ctx, p);
    if (problem !== null) throw new PathRefused(`--path '${p}' ${problem}`);
  }
  const dirs = items.flatMap((id) => {
    const item = existingItem(ctx, id);
    return [item.path, ...oldItemDirs(ctx, item).keys()];
  });
  return [...new Set([...dirs, ...paths])];
}

/**
 * The other directories of `item` that the index or `HEAD` tracks, each with
 * its tracked files: a directory of its type's `dir` whose name reads as its
 * id (`itemIdOfName`), such as the old directory of a `mv` or `git mv`. A
 * commit of the item takes their deletion, so `HEAD` holds one directory for
 * it.
 * @param {StoreContext} ctx
 * @param {import('./items.js').Item} item  the item's live directory
 * @returns {Map<string, string[]>}  each old directory → its tracked files
 * @throws {Error} when git cannot list the files
 */
export function oldItemDirs(ctx, item) {
  const dir = typeDir(ctx, item.type);
  /** @type {Map<string, string[]>} */
  const old = new Map();
  const files = gitList(ctx.backlogDir, ['ls-files', '-z', '--with-tree=HEAD', '--', ...literal([dir])]);
  for (const file of files.split('\0')) {
    const [name, ...rest] = file.slice(dir.length + 1).split('/');
    const path = `${dir}/${name}`;
    if (rest.length === 0 || path === item.path || itemIdOfName(ctx, item.type, name)?.id !== item.id) continue;
    old.set(path, [...(old.get(path) ?? []), file]);
  }
  return old;
}

/**
 * The paths of `paths` that hold a file git can commit: one that the index or
 * `HEAD` tracks, or one that is untracked and not ignored. A path that holds
 * only ignored files has nothing to commit, and `git add` refuses it.
 * @param {StoreContext} ctx
 * @param {readonly string[]} paths  checked paths (`namedPaths`)
 * @returns {string[]}
 * @throws {Error} when git cannot list the files
 */
export function committablePaths(ctx, paths) {
  if (paths.length === 0) return [];
  return pathsListed(ctx.backlogDir, paths, ['-co', '--exclude-standard', '--with-tree=HEAD']);
}

/**
 * The paths of `paths` under which `git ls-files …args` lists a file, in the
 * backlog at `root`.
 * @param {string} root
 * @param {readonly string[]} paths  backlog-relative, at least one
 * @param {readonly string[]} args  the options of `git ls-files`
 * @throws {Error} when git cannot list the files
 */
export function pathsListed(root, paths, args) {
  const files = gitPaths(root, ['ls-files', '-z', ...args, '--', ...literal(paths)]);
  return paths.filter((p) => files.some((f) => within(f, p)));
}

/**
 * The paths of the `-z` listing of `git …args` in the backlog at `root`, each
 * as git wrote it (`gitList`). A name whose bytes are not UTF-8 has no string
 * that names the same file, so it is an error: bl acts on no path it cannot
 * name.
 * @param {string} root
 * @param {readonly string[]} args
 * @returns {string[]}
 * @throws {Error} when git fails, or lists a name that is not UTF-8
 */
export function gitPaths(root, args) {
  const out = /** @type {Buffer} */ (/** @type {unknown} */ (gitList(root, args, { encoding: 'buffer' })));
  /** @type {string[]} */
  const paths = [];
  for (let start = 0; start < out.length;) {
    const nul = out.indexOf(0, start);
    const bytes = out.subarray(start, nul === -1 ? out.length : nul);
    start += bytes.length + 1;
    const path = bytes.toString('utf8');
    if (!Buffer.from(path, 'utf8').equals(bytes)) {
      throw new Error(`git ${args[0]} in ${root} lists a file name that is not UTF-8: ${JSON.stringify(path)}`);
    }
    if (path.length > 0) paths.push(path);
  }
  return paths;
}

/**
 * The output of `git …args`, a listing of files or a text, in the backlog at
 * `root`, untrimmed: a file name may start or end with a space.
 * @param {string} root
 * @param {readonly string[]} args
 * @param {import('../lib/child.js').ChildOptions} [opts]
 * @throws {Error} when git fails
 */
export function gitList(root, args, opts) {
  const r = git(root, args, opts);
  if (r.error || r.status !== 0) {
    throw new Error(`git ${args[0]} in ${root} failed: ${String(r.stderr || r.error?.message).trim()}`);
  }
  return r.stdout;
}

/**
 * The `.md` files under the backlog-relative `paths` that are on disk and
 * inside the backlog, backlog-relative and sorted. With `changed: false`, they
 * are the files that git tracks or that are untracked and not ignored. With
 * `changed: true`, they are the files that `git status` lists. A link that
 * resolves outside the backlog is left out (`checkInside`), so `backlog.format`
 * never rewrites a file outside it.
 * @param {StoreContext} ctx
 * @param {readonly string[]} paths  checked paths (`namedPaths`)
 * @param {{ changed: boolean }} opts
 * @returns {string[]}
 * @throws {Error} when git cannot list the files
 */
export function markdownFiles(ctx, paths, { changed }) {
  if (paths.length === 0) return [];
  const args = changed
    ? ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ...literal(paths)]
    : ['ls-files', '-co', '--exclude-standard', '-z', '--', ...literal(paths)];
  const out = gitList(ctx.backlogDir, args);
  const listed = changed ? parsePorcelainZ(out) : out.split('\0');
  const files = listed.filter((f) => f.endsWith('.md') && existsSync(join(ctx.backlogDir, f)) && inside(ctx, f));
  return [...new Set(files)].sort();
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

/** Whether the backlog file `path` resolves, through its links, inside the backlog. */
function inside(/** @type {StoreContext} */ ctx, /** @type {string} */ path) {
  try {
    checkInside(ctx, path);
    return true;
  } catch {
    return false;
  }
}
