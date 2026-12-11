/**
 * git-lock.js — check a file that git guards with a lock file, and change it,
 * while `bl` holds git's lock (F-221 review 2026-12-10).
 *
 * git writes its index and its config through `<file>.lock`: it makes the lock
 * with `O_EXCL`, writes the new text, and renames it over `<file>`. While the
 * lock is there, every other git command that would write `<file>` fails and
 * says so. `lockGitFile(file)` makes the lock the same way, so a check and the
 * change that follows it act on one state of the file. The index reset after
 * a store commit (`store/commit.js`) and the removal of a deleted branch's
 * configuration (`steps/worktrees.js`) use it.
 *
 * A `bl` that is killed while it holds the lock leaves `<file>.lock`, as a
 * killed git does. git then refuses to write `<file>` and names the lock.
 */

import { copyFileSync, existsSync, renameSync, rmSync, writeFileSync } from 'fs';
import { tryWarn } from './stderr.js';

/**
 * @typedef {object} GitFileLock
 * @property {(edit: (copy: string) => void) => void} replace  copy the file to
 *   `<file>.bl-new`, run `edit(copy)` (a git command on the copy, such as
 *   `GIT_INDEX_FILE=<copy> git reset` or `git config --file <copy>`), and
 *   rename the copy over the file. No copy is made of a file that is not
 *   there, so git starts the copy empty. Throws when a part fails, and the
 *   file then stays as it was.
 * @property {() => void} release  remove the lock and a copy that is left.
 *   It never throws: a lock that it cannot remove is a warning that names it.
 */

/**
 * Take git's lock of `file`, `<file>.lock`. Throws, and takes nothing, when
 * another process holds it.
 * @param {string} file  an absolute path, such as `git rev-parse --git-path index`
 * @returns {GitFileLock}
 */
export function lockGitFile(file) {
  const lock = `${file}.lock`;
  const copy = `${file}.bl-new`;
  try {
    writeFileSync(lock, '', { flag: 'wx' });
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST') throw error;
    throw new Error(`another git process holds ${lock}; if no git process runs, remove that file`);
  }
  return {
    replace(edit) {
      if (existsSync(file)) copyFileSync(file, copy);
      else rmSync(copy, { force: true });
      edit(copy);
      renameSync(copy, file);
    },
    release() {
      for (const path of [copy, lock]) {
        try {
          rmSync(path, { force: true });
        } catch (error) {
          tryWarn(`bl could not remove ${path}: ${/** @type {Error} */ (error).message}; remove it by hand`);
        }
      }
    },
  };
}
