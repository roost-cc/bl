// A child process that makes one listing view on a backlog of `engineBacklog`, as a read command
// does, for a test of two read processes that meet at the backlog lock (S-2108).
//
//   node listing-view-child.js <dirs> [<paused file> <resume file>]
//
// `<dirs>` is the `dirs` of the test's `engineBacklog` as JSON. With the two files, the child stops
// in the view's first read of a type's dir, which the view makes under the backlog lock: it makes
// the paused file and waits for the resume file. It prints one line of JSON: `sleeps`, the
// milliseconds of each sleep of its wait for the lock, and `items`, the ids of the view's items.
import fs from 'fs';
import { syncBuiltinESMExports } from 'module';
import { join } from 'path';
import timers from 'timers/promises';
import { listingView } from '../../store/graphs.js';
import { listItems } from '../../store/items.js';
import { storeContext } from './config-fixture.js';
import { typeDirs } from './dir-reads.js';

const [dirs, pausedFile, resumeFile] = process.argv.slice(2);
const ctx = storeContext(JSON.parse(dirs));

/** @type {number[]} */
const sleeps = [];
const setTimeout = timers.setTimeout;
timers.setTimeout = (ms, ...rest) => {
  sleeps.push(/** @type {number} */ (ms));
  return setTimeout(ms, ...rest);
};
if (pausedFile !== undefined) {
  const dirPaths = new Set(typeDirs(ctx).map((dir) => join(ctx.backlogDir, dir)));
  const readdirSync = fs.readdirSync;
  let paused = false;
  fs.readdirSync = /** @type {any} */ (
    (/** @type {any} */ path, /** @type {any[]} */ ...rest) => {
      if (!paused && dirPaths.has(String(path))) {
        paused = true;
        fs.writeFileSync(pausedFile, '');
        while (!fs.existsSync(resumeFile)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
      return readdirSync(path, ...rest);
    }
  );
}
syncBuiltinESMExports();

const view = await listingView(ctx);
console.log(JSON.stringify({ sleeps, items: listItems(view).map((item) => item.id) }));
