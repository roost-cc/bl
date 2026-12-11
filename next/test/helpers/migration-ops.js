/**
 * migration-ops.js — plain file operations for a test of one migration step
 * (F-146 D1): the step's `ops` (`migrate/txn.js` `MigrationOps`) on a
 * temporary directory, without the transaction. F-223 deletes this helper
 * with `next/migrate/`.
 */

import { mkdirSync, renameSync, rmSync, writeFileSync } from 'fs';
import { dirname, relative } from 'path';

/**
 * Plain file operations on `root`, and the backlog-relative paths they named.
 * @param {string} root
 */
export function fileOps(root) {
  const paths = new Set();
  const named = (/** @type {string} */ p) => paths.add(relative(root, p));
  return {
    paths,
    ops: /** @type {import('../../migrate/txn.js').MigrationOps} */ ({
      write(path, text) {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, text);
        named(path);
      },
      move(from, to) {
        mkdirSync(dirname(to), { recursive: true });
        renameSync(from, to);
        named(from);
        named(to);
      },
      remove(path) {
        rmSync(path, { recursive: true, force: true });
        named(path);
      },
      ensureDir: (dir) => mkdirSync(dir, { recursive: true }),
      rmdir: (dir) => rmSync(dir, { recursive: true }),
      record: named,
    }),
  };
}
