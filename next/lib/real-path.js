/**
 * real-path.js — a path with its symlinks resolved, for comparing two paths
 * that may name one directory through different links; and whether one path
 * is inside another.
 *
 * Carried from `src/real-path.js` (F-135 D4).
 */

import { realpathSync } from 'fs';
import { isAbsolute, relative, resolve, sep } from 'path';

/**
 * Whether `path` is `root` or inside it, by their text: neither is resolved
 * through its symlinks.
 * @param {string} root
 * @param {string} path
 */
export function isWithin(root, path) {
  const rel = relative(root, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * `path` with its symlinks resolved, or `path` resolved as given when it is
 * not there.
 *
 * @param {string} path
 * @returns {string}
 */
export function realOrResolved(path) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}
