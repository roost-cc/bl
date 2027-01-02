// Counts the reads of the item types' directories and of the graph files in a test: a read
// over many items on a listing view (`listingView`) reads each one once. And runs an action after the first read of a
// file, as another session that changes the backlog while the read over many items runs. Both
// replace a method of `fs` through `replaceBuiltin`, which a test also uses for a method of another
// built-in module (`setTimeout` of `timers/promises` in `next/store/graphs.test.js`). And records
// the git children and whether the backlog lock is held when each starts (`gitCalls`),
// through `replaceBuiltin` on `spawnSync` of `child_process`.
import childProcess from 'child_process';
import fs from 'fs';
import { syncBuiltinESMExports } from 'module';
import { join, relative } from 'path';
import { holds } from '../../lib/kernel-lock.js';
import { LOCK_FILE } from '../../lib/lock.js';
import { graphs } from '../../store/graphs.js';
import { itemTypes, typeDir } from '../../store/items.js';
import { waitUntil } from './wait-until.js';

/**
 * Each test that replaced a built-in's method → the steps that put the methods back, in the order
 * of the replacements.
 * @type {WeakMap<object, Array<() => void>>}
 */
const PUT_BACK = new WeakMap();

/**
 * Replace the method `name` of the built-in module `module` by `replacement`, also for the code
 * that imported the method by name, until the test `t` ends. The one place that replaces a
 * built-in's method: for the helpers below, and for a test that replaces a method of another
 * built-in module (`setTimeout` of `timers/promises` in `next/store/graphs.test.js`).
 *
 * A test may replace one method more than once: the second replacement wraps the first. When the
 * test ends, the methods go back in the reverse order of their replacement, so each step puts
 * back what its replacement found, and the last step puts back the real method.
 * @param {import('node:test').TestContext} t
 * @param {Record<string, any>} module  the module's default export, for example `fs`
 * @param {string} name
 * @param {(original: (...args: any[]) => any, ...args: any[]) => any} replacement  gets the method
 *   that it replaces, then the arguments of the call
 */
export function replaceBuiltin(t, module, name, replacement) {
  let steps = PUT_BACK.get(t);
  if (steps === undefined) {
    const made = (steps = []);
    PUT_BACK.set(t, made);
    t.after(() => {
      for (const step of made.splice(0).reverse()) step();
      syncBuiltinESMExports();
    });
  }
  const original = module[name];
  module[name] = (/** @type {any[]} */ ...args) => replacement(original, ...args);
  steps.push(() => {
    module[name] = original;
  });
  syncBuiltinESMExports();
}

/**
 * Record each call of the `fs` method `name` on one of `paths`, until the test `t` ends.
 * @param {import('node:test').TestContext} t
 * @param {import('../../store/items.js').StoreContext} ctx
 * @param {'readdirSync' | 'readFileSync'} name
 * @param {string[]} paths  paths under the backlog of `ctx`
 * @returns {() => string[]}  the paths read since the last call, one entry for each read, sorted
 */
function pathReads(t, ctx, name, paths) {
  const watched = new Set(paths);
  /** @type {string[]} */
  const reads = [];
  replaceBuiltin(t, fs, name, (original, path, ...rest) => {
    reads.push(relative(ctx.backlogDir, String(path)));
    return original(path, ...rest);
  });
  return () =>
    reads
      .splice(0)
      .filter((path) => watched.has(path))
      .sort();
}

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
export const typeDirReads = (t, ctx) => pathReads(t, ctx, 'readdirSync', typeDirs(ctx));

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
export const graphFileReads = (t, ctx) => pathReads(t, ctx, 'readFileSync', graphPaths(ctx));

/**
 * Count each `readFileSync` call on `file` until the test `t` ends: for example the polls of a
 * loop that reads the file once in each poll.
 * @param {import('node:test').TestContext} t
 * @param {string} file  an absolute path
 * @returns {{ after: (n: number) => Promise<true> }}  `after(n)` waits (`waitUntil`) until `file`
 *   was read `n` more times than at the call
 */
export function fileReads(t, file) {
  let count = 0;
  replaceBuiltin(t, fs, 'readFileSync', (original, path, ...rest) => {
    if (String(path) === file) count += 1;
    return original(path, ...rest);
  });
  return {
    after: (n) => {
      const target = count + n;
      return waitUntil(() => (count >= target ? true : undefined), `${n} more reads of ${file}`);
    },
  };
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
  let ran = false;
  replaceBuiltin(t, fs, 'readFileSync', (original, path, ...rest) => {
    const value = original(path, ...rest);
    if (!ran && String(path) === file) {
      ran = true;
      action();
    }
    return value;
  });
}

/**
 * Record each git child that this process starts (`spawnSync` of `git`), until the test `t` ends:
 * its arguments, and whether this process holds the backlog lock of `ctx` when the child starts.
 * The one place that watches the git children in a test.
 * @param {import('node:test').TestContext} t
 * @param {import('../../store/items.js').StoreContext} ctx
 * @returns {() => Array<{ args: string[], locked: boolean }>}  the git children since the last
 *   call, in start order
 */
export function gitCalls(t, ctx) {
  const lock = join(ctx.backlogDir, LOCK_FILE);
  /** @type {Array<{ args: string[], locked: boolean }>} */
  const calls = [];
  replaceBuiltin(t, childProcess, 'spawnSync', (original, command, args, ...rest) => {
    if (command === 'git') calls.push({ args: [...args], locked: holds(lock) });
    return original(command, args, ...rest);
  });
  return () => calls.splice(0);
}

/**
 * The subcommand of each git child of `gitCalls`, and whether the backlog lock of `ctx` is held
 * when it starts.
 * @param {import('node:test').TestContext} t
 * @param {import('../../store/items.js').StoreContext} ctx
 * @returns {() => Array<[string, boolean]>}  the git children since the last call, in start order
 */
export function gitChildren(t, ctx) {
  const calls = gitCalls(t, ctx);
  return () => calls().map(({ args, locked }) => [args[0], locked]);
}

/**
 * What the callers of a report that reads the git history from a commit view (`bl timing`,
 * `bl burnup`) depend on in its git children, as `gitChildren` gives them: the children started
 * with the backlog lock held (the commit view's `git rev-parse` of `HEAD` only), the count of each
 * subcommand (the history reader's `git log` runs once, or not at all when the commit cache holds
 * `HEAD`), and the count of all children, which does not grow with the number of items. The order
 * of the children has no caller.
 * @param {Array<[string, boolean]>} children
 * @returns {{ locked: Array<[string, boolean]>, count: Record<string, number>, total: number }}
 */
export function reportChildren(children) {
  /** @type {Record<string, number>} */
  const count = {};
  for (const [subcommand] of children) count[subcommand] = (count[subcommand] ?? 0) + 1;
  return { locked: children.filter(([, locked]) => locked), count, total: children.length };
}
