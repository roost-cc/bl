/**
 * paths.js — the backlog paths that a command names, and their Markdown files
 * (F-153 D4). `bl format`, `bl lint` and `sync --commit` share them.
 *
 * - `namedPaths` gives the directory of each `--item` and each `--path`,
 *   checked. A `--path` reaches `git` as a pathspec, so anything wider than
 *   one named file or directory is refused: a pathspec, a glob, a path that
 *   is not normalized, a type's whole directory. A path inside a type's
 *   directory is refused too, an item's live directory or one that is gone
 *   from the disk, so item data never reaches a commit without its check and
 *   its `Bl-Item` trailer (Decision A4).
 * - `markdownFiles` gives the `.md` files under those paths: every file, or
 *   only the changed ones.
 */

import { existsSync } from 'fs';
import { join } from 'path';
import { git } from '../lib/child.js';
import { checkInside, existingItem, itemTypes, listItems, typeDir } from './items.js';
import { parsePorcelainZ } from './sync.js';

/** @typedef {import('./items.js').StoreContext} StoreContext */

/** A `--path` that `namedPaths` refuses; the ops make it their usage error. */
export class PathRefused extends Error {}

/** Whether the backlog-relative `path` is `dir` or inside it. */
const within = (path, dir) => path === dir || path.startsWith(`${dir}/`);

/**
 * Why the `--path` value `p` is refused, or `null` when it names one backlog
 * file or directory that is not item data.
 * @param {StoreContext} ctx
 * @param {string} p
 * @returns {string|null}
 */
function pathProblem(ctx, p) {
  if (p === '') return 'is empty';
  if (p.startsWith(':')) return 'is a git pathspec, not a path';
  if (/[*?[\]\\]/.test(p)) return 'holds glob characters';
  if (p.startsWith('/')) return 'is absolute, not relative to the backlog';
  const segments = p.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return 'is not a normalized relative path';
  if (segments[0] === '.git') return 'is inside .git/';
  const dirs = itemTypes(ctx).map((type) => typeDir(ctx, type));
  const whole = dirs.find((dir) => within(dir, p));
  if (whole !== undefined) return `names the item directory ${whole}, or more`;
  const item = listItems(ctx).find((i) => within(p, i.path));
  if (item !== undefined) return `is inside the directory of ${item.id}: name it with --item ${item.id}`;
  // An item directory that is gone from the disk, or renamed, is still item data in git.
  const inType = dirs.find((dir) => within(p, dir));
  if (inType !== undefined) return `is inside the item directory ${inType}, which only --item commits`;
  if (existsSync(join(ctx.backlogDir, p))) return null;
  const r = git(ctx.backlogDir, ['ls-files', '--with-tree=HEAD', '--', p]);
  if (r.status === 0 && r.stdout.trim() !== '') return null;
  return 'is neither on disk nor tracked by git';
}

/**
 * The backlog-relative directory of each item of `items` and each path of
 * `paths`, in that order, each once.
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
  return [...new Set([...items.map((id) => existingItem(ctx, id).path), ...paths])];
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
  const out = gitList(ctx, ['ls-files', '-co', '--exclude-standard', '--with-tree=HEAD', '-z', '--', ...paths]);
  const files = out.split('\0').filter(Boolean);
  return paths.filter((p) => files.some((f) => within(f, p)));
}

/**
 * The output of `git …args`, a listing of files, in the backlog.
 * @param {StoreContext} ctx
 * @param {string[]} args
 * @throws {Error} when git cannot list the files
 */
function gitList(ctx, args) {
  const r = git(ctx.backlogDir, args);
  if (r.error || r.status !== 0) {
    throw new Error(`git ${args[0]} in ${ctx.backlogDir} failed: ${String(r.stderr || r.error?.message).trim()}`);
  }
  return r.stdout;
}

/**
 * The `.md` files under the backlog-relative `paths` that are on disk and
 * inside the backlog, backlog-relative and sorted. With `changed: false`, they
 * are the files that git tracks or that are untracked and not ignored. With
 * `changed: true`, they are the files that `git status` lists. A link that
 * resolves outside the backlog is left out (`checkInside`), so `bl.format`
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
    ? ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ...paths]
    : ['ls-files', '-co', '--exclude-standard', '-z', '--', ...paths];
  const out = gitList(ctx, args);
  const listed = changed ? parsePorcelainZ(out) : out.split('\0');
  const files = listed.filter((f) => f.endsWith('.md') && existsSync(join(ctx.backlogDir, f)) && inside(ctx, f));
  return [...new Set(files)].sort();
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
