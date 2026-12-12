// Counts the reads of the item types' directories and of the graph files in a test (S-2108): a read
// over many items on a listing view (`listingView`) reads each one once. And runs an action after the first read of a
// file, as another session that changes the backlog while the read over many items runs.
import fs from 'fs';
import { syncBuiltinESMExports } from 'module';
import { relative } from 'path';
import { graphs } from '../../store/graphs.js';
import { itemTypes, typeDir } from '../../store/items.js';

/**
 * The `dir` of each item type of the backlog of `ctx`, sorted: what `typeDirReads` gives when
 * each one was read once.
 * @param {import('../../store/items.js').StoreContext} ctx
 * @returns {string[]}
 */
export const typeDirs = (ctx) =>
  itemTypes(ctx)
    .map((type) => typeDir(ctx, type))
    .sort();

/**
 * Record each `readdirSync` call on the `dir` of an item type of the backlog of `ctx`, until the
 * test `t` ends.
 * @param {import('node:test').TestContext} t
 * @param {import('../../store/items.js').StoreContext} ctx
 * @returns {() => string[]}  the directories read since the last call, one entry for each read, sorted
 */
export function typeDirReads(t, ctx) {
  const dirs = new Set(typeDirs(ctx));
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

/**
 * The path of each graph file of the backlog of `ctx`, sorted: what `graphFileReads` gives when
 * each file was read once.
 * @param {import('../../store/items.js').StoreContext} ctx
 * @returns {string[]}
 */
export const graphPaths = (ctx) =>
  graphs(ctx)
    .map((g) => g.path)
    .sort();

/**
 * Record each `readFileSync` call on a graph file of the backlog of `ctx`, until the test `t`
 * ends. A file that is not there counts too: the read finds that out.
 * @param {import('node:test').TestContext} t
 * @param {import('../../store/items.js').StoreContext} ctx
 * @returns {() => string[]}  the graph files read since the last call, one entry for each read, sorted
 */
export function graphFileReads(t, ctx) {
  const paths = new Set(graphPaths(ctx));
  /** @type {string[]} */
  const reads = [];
  const readFileSync = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (/** @type {any} */ path, /** @type {any[]} */ ...rest) => {
    reads.push(relative(ctx.backlogDir, String(path)));
    return readFileSync(path, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return () =>
    reads
      .splice(0)
      .filter((path) => paths.has(path))
      .sort();
}

/**
 * Run `action` once, after the first `readFileSync` call on `file` returned its value and before
 * the caller gets it, until the test `t` ends. The read over many items is synchronous, so a test
 * has no other place between two of its reads.
 * @param {import('node:test').TestContext} t
 * @param {string} file  an absolute path
 * @param {() => void} action
 */
export function afterFirstRead(t, file, action) {
  const readFileSync = fs.readFileSync;
  let ran = false;
  t.mock.method(fs, 'readFileSync', (/** @type {any} */ path, /** @type {any[]} */ ...rest) => {
    const value = readFileSync(path, ...rest);
    if (!ran && String(path) === file) {
      ran = true;
      action();
    }
    return value;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}
