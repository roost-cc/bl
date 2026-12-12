// Counts the reads of the item types' directories in a test (S-2108): a read over many items on a
// listing view (`listingView`) reads each one once.
import fs from 'fs';
import { syncBuiltinESMExports } from 'module';
import { relative } from 'path';
import { itemTypes, typeDir } from '../../store/items.js';

/**
 * Record each `readdirSync` call on the `dir` of an item type of the backlog of `ctx`, until the
 * test `t` ends.
 * @param {import('node:test').TestContext} t
 * @param {import('../../store/items.js').StoreContext} ctx
 * @returns {() => string[]}  the directories read since the last call, one entry for each read, sorted
 */
export function typeDirReads(t, ctx) {
  const dirs = new Set(itemTypes(ctx).map((type) => typeDir(ctx, type)));
  /** @type {string[]} */
  const reads = [];
  const readdirSync = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (/** @type {any} */ path, /** @type {any[]} */ ...rest) => {
    reads.push(relative(ctx.backlogDir, String(path)));
    return readdirSync(path, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return () =>
    reads
      .splice(0)
      .filter((path) => dirs.has(path))
      .sort();
}
