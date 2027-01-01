import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import timers from 'timers/promises';
import { fileURLToPath } from 'url';
import BACKLOG_SCHEMA from '../config/schemas/backlog.schema.json' with { type: 'json' };
import { holderOf } from '../lib/kernel-lock.js';
import { LOCK_FILE } from '../lib/lock.js';
import { FILE_LOCK_POLL_MS } from '../lib/lock-wait.js';
import { mainSyncLockPath } from '../lib/main-sync.js';
import { fixture, itemStatusLines, OPEN_CLOSED_LINES, storeContext } from '../test/helpers/config-fixture.js';
import { replaceBuiltin } from '../test/helpers/dir-reads.js';
import { copies, createItems, engineBacklog, lateStory } from '../test/helpers/engine-backlog.js';
import { commitFile, git, initRepo } from '../test/helpers/git.js';
import { holdLock } from '../test/helpers/hold-lock.js';
import { spawnToFiles, untilStderrHas } from '../test/helpers/spawn-files.js';
import { waitUntil } from '../test/helpers/wait-until.js';
import * as containment from './engines/containment.js';
import * as rank from './engines/rank.js';
import {
  addDependency,
  attachEdge,
  checkGraphText,
  checkGraphs,
  changedIds,
  configureMergeDrivers,
  acyclic,
  depthFirst,
  descendantsOf,
  detachEdge,
  graph,
  graphFaults,
  graphOfEngine,
  graphText,
  graphValues,
  itemsUnder,
  graphs,
  listingView,
  mergeGraph,
  onListingView,
  readGraph,
  removeDependencies,
  waitsFor,
  workUnit,
} from './graphs.js';
import { printedId } from './ids.js';
import { statusReader } from './item-json.js';
import { backlogText, itemDir, listItems, statusesOf, typeDir } from './items.js';
import { record } from './record.js';
import { storeWrite } from './write.js';

const OPEN = { status: 'draft', run: 'idle' };

/** A copy of its own of a committed backlog with the story S-1, which the file builds once. */
const oneStory = copies(async () => {
  const ctx = engineBacklog();
  await createItems(ctx, [{ type: 'story', state: OPEN }]);
  return ctx;
});

/** A copy of its own of a committed backlog with F-1 and S-1, which the file builds once. */
const featureAndStory = copies(async () => {
  const ctx = engineBacklog();
  await createItems(ctx, [
    { type: 'feature', state: OPEN },
    { type: 'story', state: OPEN },
  ]);
  return ctx;
});

/** The child of the test of a listing view that is made in the middle of a store write. */
const PAUSED_WRITE = fileURLToPath(new URL('../test/helpers/paused-write-child.js', import.meta.url));

/**
 * What a read over many items joins, on the store context `on`: the item directories and the
 * value of each graph.
 */
const joined = (/** @type {any} */ on) => ({
  items: listItems(on).map((item) => item.id),
  graphs: graphs(on).map((g) => readGraph(on, g.name)),
});

/** The child of the test of two read processes that meet at the backlog lock. */
const LISTING_VIEW = fileURLToPath(new URL('../test/helpers/listing-view-child.js', import.meta.url));

const GRAPHS = [
  'work_types: [feature, story]',
  'graphs:',
  '  - { name: containment, engine: containment, nodes: [story, feature] }',
  '  - { name: dependency, engine: dependency, nodes: [story] }',
  '  - { name: rank, engine: rank, nodes: [feature, story] }',
].join('\n');

/**
 * A store context on a backlog with the types story and feature, the graphs
 * `graphsYaml` and `files`, and the statuses on disk for the graph check
 * (`statusReader`), before and after the change.
 * @param {string} [graphsYaml]  the `graphs` and `work_types` lines of backlog.yaml
 * @param {Record<string, string>} [files]  path under the backlog → text
 */
function context(graphsYaml = GRAPHS, files = {}) {
  const all = {
    'backlog.yaml': `color_scheme: mocha\nlanguage: en\nrepos: {}\nid_prefixes:\n  S: story\n  F: feature\n${graphsYaml}\n`,
    'config/items/story.yaml': `dir: stories\n${itemStatusLines('story')}parents:\n  - { name: unit, types: [feature], min: 0, max: 1 }\n`,
    'config/items/feature.yaml': `dir: features\n${itemStatusLines('feature')}`,
    ...files,
  };
  const dirs = fixture(Object.fromEntries(Object.entries(all).map(([path, text]) => [`backlog/${path}`, text])));
  const ctx = storeContext(dirs);
  const statusOf = statusReader(
    (id) => itemDir(ctx, id),
    (path) => backlogText(ctx, path),
  );
  return { ...ctx, statusOf, statusBefore: statusOf };
}

/**
 * A store context on a committed backlog git repo with the graphs
 * `graphsYaml` and the items S-1, F-1 and F-2, which one store write made.
 * @param {string} graphsYaml  the `graphs` lines of backlog.yaml
 * @param {Record<string, string>} [files]  path under the backlog → text
 */
async function edgeBacklog(graphsYaml, files = {}) {
  const ctx = context(graphsYaml, { '.gitignore': '.bl/\n', ...files });
  initRepo(ctx.backlogDir);
  git(ctx.backlogDir, 'add', '.');
  git(ctx.backlogDir, 'commit', '-q', '-m', 'init');
  await storeWrite(ctx, { message: 'items' }, (w) => {
    const options = (/** @type {string} */ type) => ({
      state: { status: statusesOf(ctx, type).initial, run: 'idle' },
      by: 'operator',
    });
    w.create('story', 'One', options('story'));
    w.create('feature', 'One', options('feature'));
    w.create('feature', 'Two', options('feature'));
  });
  return ctx;
}

test('the configured graphs come in backlog.yaml order, each with its file and its engine module', () => {
  const ctx = context();
  assert.deepEqual(
    graphs(ctx).map(({ name, engine, nodes, path }) => ({ name, engine, nodes, path })),
    [
      { name: 'containment', engine: 'containment', nodes: ['story', 'feature'], path: 'graphs/containment.json' },
      { name: 'dependency', engine: 'dependency', nodes: ['story'], path: 'graphs/dependency.json' },
      { name: 'rank', engine: 'rank', nodes: ['feature', 'story'], path: 'graphs/rank.json' },
    ],
  );
  assert.equal(graph(ctx, 'rank').module, rank);
  assert.deepEqual(graphFaults(ctx), []);
  assert.throws(() => graph(ctx, 'blockers'), { message: 'backlog.yaml gives no graph named blockers' });
});

test('a backlog.yaml with no graphs has none', () => {
  assert.deepEqual(graphs(context('')), []);
});

test('graphOfEngine gives the graph of an engine by any name, and null for an engine that no graph has', () => {
  const ctx = context('graphs:\n  - { name: order, engine: rank, nodes: [feature, story] }');
  const g = /** @type {any} */ (graphOfEngine(ctx, 'rank'));
  assert.deepEqual(
    { name: g.name, path: g.path, module: g.module },
    { name: 'order', path: 'graphs/order.json', module: rank },
  );
  assert.equal(graphOfEngine(ctx, 'containment'), null);
});

test('two graphs of one engine are an error that names both graphs', () => {
  const ctx = context(`${GRAPHS}\n  - { name: order, engine: rank, nodes: [story] }`);
  assert.throws(() => graphs(ctx), {
    message:
      'the graphs of backlog.yaml have faults:\n' +
      '  the graphs rank and order have the same engine, rank; each graph needs its own',
  });
});

test('two graphs of one name are a fault that names the name', () => {
  const ctx = context(
    'graphs:\n  - { name: g, engine: containment, nodes: [story] }\n  - { name: g, engine: rank, nodes: [story] }',
  );
  assert.deepEqual(graphFaults(ctx), ['the graphs g and g have the same name, g; each graph needs its own']);
});

test('a type that id_prefixes does not give, in nodes, work_types or a slot, is a fault that names the type', () => {
  const ctx = context(
    'work_types: [feature, batch]\ngraphs:\n  - { name: rank, engine: rank, nodes: [feature, task] }',
    {
      'config/items/story.yaml': `dir: stories\n${itemStatusLines('story')}parents:\n  - { name: unit, types: [feature, epic], min: 0, max: 1 }\n`,
    },
  );
  assert.deepEqual(graphFaults(ctx), [
    'the nodes of the graph rank names the type task, which id_prefixes does not give',
    'work_types names the type batch, which id_prefixes does not give',
    'the slot unit of the type story names the type epic, which id_prefixes does not give',
  ]);
  assert.throws(() => graph(ctx, 'rank'), /the nodes of the graph rank names the type task/);
});

test("a missing graph file reads as a copy of the engine's empty", () => {
  const ctx = context();
  const value = readGraph(ctx, 'rank');
  assert.deepEqual(value, []);
  value.push('S-1');
  assert.deepEqual(readGraph(ctx, 'rank'), []);
  assert.deepEqual(readGraph(ctx, 'containment'), {});
});

test('a graph file that is not JSON or fails the schema is an error that names the file', () => {
  const ctx = context(GRAPHS, { 'graphs/rank.json': '{}\n', 'graphs/containment.json': '{' });
  assert.throws(() => readGraph(ctx, 'rank'), /^Error: graphs\/rank\.json: type: must be array$/);
  assert.throws(() => readGraph(ctx, 'containment'), /^Error: graphs\/containment\.json: json: /);
});

test('a graph file reads as its file holds it', () => {
  const ctx = context(GRAPHS, { 'graphs/rank.json': '["F-1", "S-2"]' });
  assert.deepEqual(readGraph(ctx, 'rank'), ['F-1', 'S-2']);
});

test('a listing view reads each graph file when it is made: a later graph read does not see a later change of a file', async () => {
  const ctx = context(GRAPHS, { 'graphs/rank.json': '["F-1"]' });
  const view = await listingView(ctx);
  // After the view was made, one file changes and one appears.
  writeFileSync(join(ctx.backlogDir, graph(ctx, 'rank').path), '["F-1", "S-2"]');
  writeFileSync(join(ctx.backlogDir, graph(ctx, 'containment').path), '{ "S-2": { "unit": "F-1" } }');
  assert.deepEqual(readGraph(view, 'rank'), ['F-1']);
  assert.deepEqual(graphValues(view)('rank'), ['F-1']);
  assert.deepEqual(graphValues(view)('containment'), {});
  // The context it was made from still reads each file at each read, and a new view does too.
  assert.deepEqual(readGraph(ctx, 'rank'), ['F-1', 'S-2']);
  assert.deepEqual(graphValues(ctx)('containment'), { 'S-2': { unit: 'F-1' } });
  assert.deepEqual(graphValues(await listingView(ctx))('rank'), ['F-1', 'S-2']);
});

test('a listing view gives the read error of a graph file at the read of that graph, not when it is made', async () => {
  const ctx = context(GRAPHS, { 'graphs/rank.json': '["F-1"]' });
  // A directory in the place of the containment graph's file: no read of it succeeds.
  mkdirSync(join(ctx.backlogDir, graph(ctx, 'containment').path));
  const view = await listingView(ctx);
  assert.deepEqual(readGraph(view, 'rank'), ['F-1']);
  assert.deepEqual(graphValues(view)('rank'), ['F-1']);
  assert.throws(() => readGraph(view, 'containment'), { code: 'EISDIR' });
  assert.throws(() => graphValues(view)('containment'), { code: 'EISDIR' });
  // The view keeps the error of its one read.
  rmdirSync(join(ctx.backlogDir, graph(ctx, 'containment').path));
  assert.throws(() => readGraph(view, 'containment'), { code: 'EISDIR' });
  assert.deepEqual(readGraph(await listingView(ctx), 'containment'), {});
  // With faults in the graph configuration, the view is made, and its first graph read throws them.
  const faulty = await listingView(context(`${GRAPHS}\n  - { name: order, engine: rank, nodes: [story] }`));
  assert.throws(() => graphValues(faulty), { message: /^the graphs of backlog\.yaml have faults:/ });
  assert.throws(() => readGraph(faulty, 'rank'), { message: /^the graphs of backlog\.yaml have faults:/ });
});

test("a listing view gives the read error of a type's dir at the first lookup of that type, not when it is made", async () => {
  const ctx = context();
  // A file in the place of the features' dir: no read of it succeeds.
  writeFileSync(join(ctx.backlogDir, typeDir(ctx, 'feature')), '');
  const view = await listingView(ctx);
  assert.equal(itemDir(view, 'S-1'), null);
  assert.throws(() => itemDir(view, 'F-1'), { message: /^the dir of type feature, \S+, is not a directory$/ });
  // The view keeps the error of its one read.
  rmSync(join(ctx.backlogDir, typeDir(ctx, 'feature')));
  assert.throws(() => itemDir(view, 'F-1'), { message: /^the dir of type feature, \S+, is not a directory$/ });
  assert.equal(itemDir(await listingView(ctx), 'F-1'), null);
});

test('onListingView runs a selection again, once, on a new listing view, when the HEAD of the backlog moved while the selection ran', async () => {
  const ctx = await oneStory();
  /** @type {any[]} */
  const views = [];
  let commits = 0;
  // A selection that gives the number of its run. In each of its first `moves` runs, a commit moves HEAD.
  const runs = async (/** @type {any} */ store, /** @type {number} */ moves) => {
    views.length = 0;
    return await onListingView(store, (view) => {
      views.push(view);
      if (views.length <= moves) commitFile(ctx.backlogDir, 'note.txt', `${++commits}\n`, 'docs: a note, by hand');
      return views.length;
    });
  };
  assert.equal(await runs(ctx, 0), 1, 'HEAD did not move: one run');
  assert.ok(views[0].listings !== undefined && views[0] !== ctx, 'on a listing view of the context');
  assert.equal(await runs(ctx, 1), 2, 'HEAD moved: the result of a second run');
  assert.ok(views[1].listings !== undefined && views[1] !== views[0], 'on a new listing view');
  assert.equal(await runs(ctx, 2), 2, 'HEAD moved in the second run too: no third run');
  // On a listing view, the selection runs on that view, and the selection that made the view makes the check.
  const view = await listingView(ctx);
  assert.equal(await runs(view, 1), 1);
  assert.deepEqual(views, [view]);
  // A backlog that is no git repo has no HEAD and no store write: one run.
  const plain = context();
  assert.equal(await onListingView(plain, (on) => listItems(on).length), 0);
});

test('listing views that start at the same time while the backlog lock is held wait with FILE_LOCK_POLL_MS, and each gets the lock at its first try after the holder freed it', async (t) => {
  const ctx = await oneStory();
  const lock = holdLock(join(ctx.backlogDir, LOCK_FILE));
  t.after(lock.release);
  const waits = t.mock.method(console, 'error', () => {});
  // The sleeps of the lock wait: the holder frees the lock when each of the three views sleeps.
  /** @type {number[]} */
  const sleeps = [];
  replaceBuiltin(t, timers, 'setTimeout', (sleep, ms, ...rest) => {
    if (sleeps.push(ms) === 3) lock.release();
    return sleep(ms, ...rest);
  });
  const views = await Promise.all([listingView(ctx), listingView(ctx), listingView(ctx)]);
  assert.deepEqual(sleeps, [FILE_LOCK_POLL_MS, FILE_LOCK_POLL_MS, FILE_LOCK_POLL_MS], 'one poll for each view');
  assert.equal(waits.mock.callCount(), 3, 'each view waited for the lock once');
  for (const view of views) assert.deepEqual(listItems(view), listItems(ctx));
  assert.equal(holderOf(join(ctx.backlogDir, LOCK_FILE)), null);
});

test('a read process that meets the listing view of another read process waits with FILE_LOCK_POLL_MS, and makes its view when the other one freed the lock', async (t) => {
  const ctx = await oneStory();
  const dirs = JSON.stringify(ctx.dirs);
  const paused = join(ctx.backlogDir, '.bl', 'view-paused');
  const resume = join(ctx.backlogDir, '.bl', 'view-resume');
  /** @type {Array<ReturnType<typeof spawnToFiles>>} */
  const runs = [];
  // However the test ends, each child ends: the first one waits for the resume file with no limit.
  t.after(async () => {
    for (const run of runs) run.child.kill('SIGKILL');
    await Promise.all(runs.map((run) => run.closed));
  });
  const start = (/** @type {string[]} */ ...files) => {
    const run = spawnToFiles(process.execPath, [LISTING_VIEW, dirs, ...files]);
    runs.push(run);
    return run;
  };
  // The first process stops in its view's read of a directory, with the backlog lock held.
  const holder = start(paused, resume);
  let ended = false;
  holder.closed.then(() => (ended = true));
  await waitUntil(() => {
    if (existsSync(paused)) return true;
    if (ended) throw new Error(`the first view ended before its pause: ${holder.read().stderr}`);
  }, 'the first view to pause');
  // The second process waits for the lock of the first one's view.
  const waiter = start();
  await untilStderrHas(waiter, `held by pid ${holder.child.pid}`);
  writeFileSync(resume, '');
  const [first, second] = await Promise.all([holder.closed, waiter.closed]);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stderr, new RegExp(`held by pid ${holder.child.pid}`));
  assert.deepEqual(JSON.parse(first.stdout), { sleeps: [], items: ['S-1'] });
  const made = JSON.parse(second.stdout);
  assert.deepEqual(made.items, ['S-1']);
  assert.ok(made.sleeps.length > 0, 'the second process slept in its wait for the lock');
  assert.deepEqual([...new Set(made.sleeps)], [FILE_LOCK_POLL_MS], 'each sleep is FILE_LOCK_POLL_MS');
  assert.equal(holderOf(join(ctx.backlogDir, LOCK_FILE)), null);
});

for (const outcome of ['commit', 'fail']) {
  test(`a listing view that is made in the middle of a store write of another session waits for the backlog lock: its graph files and directories are of one state, ${outcome === 'commit' ? 'after the commit' : 'before a write that fails and puts its files back'}`, async (t) => {
    const ctx = await featureAndStory();
    const state = joined;
    const before = state(ctx);
    const head = git(ctx.backlogDir, 'rev-parse', 'HEAD');
    const paused = join(ctx.backlogDir, '.bl', 'write-paused');
    const resume = join(ctx.backlogDir, '.bl', 'write-resume');
    const write = spawnToFiles(process.execPath, [PAUSED_WRITE, JSON.stringify(ctx.dirs), outcome, paused, resume]);
    // However the test ends, the child ends: it waits for the resume file with no limit.
    let ended = false;
    write.closed.then(() => (ended = true));
    t.after(async () => {
      write.child.kill('SIGKILL');
      await write.closed;
    });
    await waitUntil(() => {
      if (existsSync(paused)) return true;
      if (ended) throw new Error(`the store write ended before its pause: ${write.read().stderr}`);
    }, 'the store write to pause');
    // The write holds the lock, with S-2's directory and one of its two graph files written.
    const waits = t.mock.method(console, 'error', () => {});
    const making = listingView(ctx);
    writeFileSync(resume, '');
    const view = await making;
    const { status, stderr } = await write.closed;
    assert.equal(status, 0, stderr);
    assert.equal(waits.mock.callCount(), 1, 'the view waited for the lock once');
    assert.match(waits.mock.calls[0].arguments[0], new RegExp(`${write.child.pid}`));
    // The view freed the lock before a caller reads any file of an item.
    assert.equal(holderOf(join(ctx.backlogDir, LOCK_FILE)), null);
    assert.deepEqual(state(view), state(ctx));
    if (outcome === 'commit') {
      assert.deepEqual(state(view).items, ['F-1', 'S-1', 'S-2']);
      assert.notEqual(git(ctx.backlogDir, 'rev-parse', 'HEAD'), head);
    } else {
      assert.deepEqual(state(view), before);
      assert.equal(git(ctx.backlogDir, 'rev-parse', 'HEAD'), head);
    }
    assert.equal(git(ctx.backlogDir, 'status', '--porcelain'), '');
  });
}

/**
 * A backlog with F-1 and S-1, and a store write of this process (`lateStory`) that cannot make its
 * commit yet: the test holds the main sync lock as another process would, so the write waits for
 * it after it wrote its files. With `fail`, git's index lock is there too, so the commit fails
 * when the write gets the main sync lock, and the write puts its files back. `start()` starts
 * the write and gives its end: `committed`, or the message of its error. `free()` frees the main
 * sync lock.
 */
async function stalledWrite(/** @type {import('node:test').TestContext} */ t, /** @type {string} */ outcome) {
  const ctx = await featureAndStory();
  const sync = holdLock(mainSyncLockPath(ctx.backlogDir));
  t.after(sync.release);
  const indexLock = join(ctx.backlogDir, '.git', 'index.lock');
  if (outcome === 'fail') writeFileSync(indexLock, '');
  t.after(() => rmSync(indexLock, { force: true }));
  const start = () =>
    storeWrite(ctx, { message: 'new: late' }, (w) => lateStory(ctx, w)).then(
      () => 'committed',
      (error) => String(error.message),
    );
  /** Resolves when the write wrote its files: it then waits for the main sync lock. */
  const written = () => waitUntil(() => itemDir(ctx, 'S-2') !== null, 'the store write to write its files');
  return { ctx, start, written, free: sync.release, indexLock };
}

/**
 * Assert that the view `making` is not made while the store write of `stalled` waits for its
 * commit, and that after the write's end the view holds the state that the write left: with the
 * new story after a commit, the state `before` after a write that put its files back.
 */
async function assertViewAfterWrite(
  /** @type {Awaited<ReturnType<typeof stalledWrite>>} */ stalled,
  /** @type {string} */ outcome,
  /** @type {Promise<any>} */ making,
  /** @type {Promise<string>} */ write,
  /** @type {ReturnType<typeof joined>} */ before,
) {
  const { ctx } = stalled;
  let made = false;
  making.then(() => (made = true));
  await timers.setImmediate();
  assert.equal(made, false, 'the view waits for the store write of its process');
  stalled.free();
  const end = await write;
  const view = await making;
  rmSync(stalled.indexLock, { force: true });
  assert.deepEqual(joined(view), joined(ctx));
  if (outcome === 'commit') {
    assert.equal(end, 'committed');
    assert.deepEqual(joined(view).items, ['F-1', 'S-1', 'S-2']);
  } else {
    assert.match(end, /index\.lock/);
    assert.deepEqual(joined(view), before);
  }
  assert.equal(git(ctx.backlogDir, 'status', '--porcelain'), '');
  assert.equal(holderOf(join(ctx.backlogDir, LOCK_FILE)), null);
}

for (const outcome of ['commit', 'fail']) {
  test(`a listing view that is made while a store write of its own process waits for its commit waits for the end of that write: its graph files and directories are of one state, ${outcome === 'commit' ? 'after the commit' : 'before a write that fails and puts its files back'}`, async (t) => {
    const stalled = await stalledWrite(t, outcome);
    const before = joined(stalled.ctx);
    const write = stalled.start();
    await stalled.written();
    // The backlog lock lets this process take it again, in the middle of its own store write.
    await assertViewAfterWrite(stalled, outcome, listingView(stalled.ctx), write, before);
  });
}

test('a listing view that waits for the backlog lock while a store write of its own process starts waits for the end of that write', async (t) => {
  const stalled = await stalledWrite(t, 'commit');
  const { ctx } = stalled;
  const before = joined(ctx);
  const lock = holdLock(join(ctx.backlogDir, LOCK_FILE));
  t.after(lock.release);
  t.mock.method(console, 'error', () => {});
  // Every lock wait of this process sleeps FILE_LOCK_POLL_MS, and each such sleep ends only after the
  // store write wrote its files: so the view's wait for the backlog lock does.
  const written = Promise.withResolvers();
  replaceBuiltin(t, timers, 'setTimeout', (sleep, ms, ...rest) =>
    ms === FILE_LOCK_POLL_MS ? written.promise.then(() => sleep(ms, ...rest)) : sleep(ms, ...rest),
  );
  const making = listingView(ctx);
  await timers.setImmediate();
  // The write starts while the view waits for the lock, and takes the lock before the view does.
  const write = stalled.start();
  lock.release();
  await stalled.written();
  written.resolve(undefined);
  await assertViewAfterWrite(stalled, 'commit', making, write, before);
});

test('a listing view that is made inside the fn of a store write does not wait for that write', async () => {
  const ctx = await oneStory();
  const items = await storeWrite(ctx, { message: 'nothing' }, async () => listItems(await listingView(ctx)));
  assert.deepEqual(
    items.map((item) => item.id),
    ['S-1'],
  );
});

test('the paused store write of the tests above loads the configuration of the directories that its test gives it', async () => {
  const ctx = engineBacklog();
  // An operator directory at another place than the fixture's own, with a config.yaml that is
  // no YAML: only a child that loads the directory it was given fails on that file.
  const { operatorDir } = fixture({});
  mkdirSync(operatorDir, { recursive: true });
  writeFileSync(join(operatorDir, 'config.yaml'), '{');
  const dirs = JSON.stringify({ ...ctx.dirs, operatorDir });
  const files = [join(ctx.backlogDir, '.bl', 'write-paused'), join(ctx.backlogDir, '.bl', 'write-resume')];
  const { status, stderr } = await spawnToFiles(process.execPath, [PAUSED_WRITE, dirs, 'commit', ...files]).closed;
  assert.equal(status, 1);
  assert.ok(stderr.includes(join(operatorDir, 'config.yaml')), stderr);
});

test('graphText gives the canonical form as jsonText, and a value that fails the schema as it is', () => {
  const g = graph(context(), 'containment');
  assert.equal(
    graphText(g, { 'S-2': { unit: 'F-1' }, 'S-1': { unit: [] } }),
    '{\n  "S-2": {\n    "unit": "F-1"\n  }\n}\n',
  );
  assert.equal(graphText(g, { 'S-2': { unit: 5 } }), '{\n  "S-2": {\n    "unit": 5\n  }\n}\n');
});

test('checkGraphText gives a schema finding with the file and the key, or null for the whole file', () => {
  const ctx = context();
  assert.deepEqual(checkGraphText(graph(ctx, 'containment'), '{ "S-2": { "unit": 5 } }'), [
    { item: 'S-2', file: 'graphs/containment.json', rule: 'schema', path: '/S-2/unit', message: 'must be string' },
    { item: 'S-2', file: 'graphs/containment.json', rule: 'schema', path: '/S-2/unit', message: 'must be array' },
    {
      item: 'S-2',
      file: 'graphs/containment.json',
      rule: 'schema',
      path: '/S-2/unit',
      message: 'must match a schema in anyOf',
    },
  ]);
  assert.deepEqual(checkGraphText(graph(ctx, 'rank'), '["F-1", 3]'), [
    { item: null, file: 'graphs/rank.json', rule: 'schema', path: '/1', message: 'must be string' },
  ]);
  assert.deepEqual(
    checkGraphText(graph(ctx, 'rank'), 'undefined\n').map(({ item, rule }) => ({ item, rule })),
    [{ item: null, rule: 'schema' }],
  );
  assert.deepEqual(checkGraphText(graph(ctx, 'containment'), '{}'), []);
});

test("changedIds gives the engine's changed keys between the text before and after, no file being empty", () => {
  const g = graph(context(), 'containment');
  assert.equal(g.module, containment);
  assert.deepEqual(changedIds(g, null, '{ "S-2": { "unit": "F-1" } }'), ['S-2']);
  assert.deepEqual(changedIds(g, '{ "S-2": { "unit": "F-1" } }', '{ "S-2": { "unit": "F-1" } }'), []);
});

/** Every printed id but S-9 and F-9 is an item. */
const exists = (id) => !['S-9', 'F-9'].includes(id);

test('checkGraphs gives touched, the items and every changed key, and no finding when the rules hold', () => {
  const ctx = context(GRAPHS, { 'graphs/rank.json': '["F-1", "S-1"]' });
  const files = [
    { graph: graph(ctx, 'containment'), base: null, text: '{ "S-2": { "unit": "F-1" } }' },
    { graph: graph(ctx, 'rank'), base: '["F-1", "S-1"]', text: '["S-1", "F-1", "S-3"]' },
  ];
  const { findings, touched } = checkGraphs(ctx, files, ['S-4'], exists);
  assert.deepEqual(findings, []);
  assert.deepEqual([...touched].sort(), ['F-1', 'S-1', 'S-2', 'S-3', 'S-4']);
});

test('checkGraphs gives a file that fails its schema only its schema findings, and none of its keys', () => {
  const ctx = context();
  const files = [{ graph: graph(ctx, 'containment'), base: null, text: '{ "S-9": { "unit": 5 } }' }];
  const { findings, touched } = checkGraphs(ctx, files, [], exists);
  assert.deepEqual(
    findings.map(({ item, rule }) => [item, rule]),
    Array(3).fill(['S-9', 'schema']),
  );
  assert.deepEqual([...touched], []);
});

test('checkGraphs gives no-item to an id that is no item or not printed, and node-type to one of another type', () => {
  const ctx = context();
  const files = [
    {
      graph: graph(ctx, 'dependency'),
      base: null,
      text: '{ "S-1": { "done": [{ "F-1": "true" }, { "S-9": "true" }] } }',
    },
    { graph: graph(ctx, 'rank'), base: null, text: '["X-1", "s2", "F-1"]' },
  ];
  const { findings } = checkGraphs(ctx, files, [], exists);
  assert.deepEqual(findings, [
    {
      item: 'S-1',
      file: 'graphs/dependency.json',
      rule: 'node-type',
      message: 'F-1 is a feature, not a node type of the graph dependency',
    },
    { item: 'S-1', file: 'graphs/dependency.json', rule: 'no-item', message: 'S-9 is no item in the backlog' },
    { item: 'X-1', file: 'graphs/rank.json', rule: 'no-item', message: 'X-1 is no item in the backlog' },
    { item: 's2', file: 'graphs/rank.json', rule: 'no-item', message: 's2 is no item in the backlog' },
  ]);
});

test("checkGraphs runs the engine's kind rule on a changed file, and its per-item rules on a touched node of an unchanged one", () => {
  const ctx = context(GRAPHS, { 'graphs/containment.json': '{ "S-1": { "owner": "F-1" } }' });
  const cycle = [{ graph: graph(ctx, 'containment'), base: null, text: '{ "F-1": { "unit": "F-1" } }' }];
  assert.deepEqual(
    checkGraphs(ctx, cycle, [], exists).findings.map(({ item, file, rule }) => [item, file, rule]),
    [
      ['F-1', 'graphs/containment.json', 'cycle'],
      ['F-1', 'graphs/containment.json', 'slot'],
    ],
  );
  assert.deepEqual(checkGraphs(ctx, [], ['S-2'], exists).findings, []);
  assert.deepEqual(
    checkGraphs({ ...ctx, asIs: true }, [], ['S-1'], exists).findings.map(({ item, file, rule }) => [item, file, rule]),
    [['S-1', 'graphs/containment.json', 'slot']],
  );
  // Work on the files of S-1 needs its entry to fit; an edit of them is refused only for a fault that it adds.
  assert.deepEqual(
    checkGraphs(ctx, [], ['S-1'], exists).findings.map(({ item, rule }) => [item, rule]),
    [['S-1', 'slot']],
  );
  assert.deepEqual(checkGraphs({ ...ctx, edit: true }, [], ['S-1'], exists).findings, []);
});

/** A `state.json` text with the status `status`. */
const stateText = (/** @type {string} */ status) => `${JSON.stringify({ status, run: 'idle' })}\n`;

/**
 * A store context whose story has the slots `unit` (a feature, 1 to 1) and `epic` (a feature, 0 to
 * 1), with the open S-1 and S-3, the closed S-2, the open F-1 and F-2, the closed F-3, and the containment file
 * `containment`.
 * @param {string} containment
 */
const definitionContext = (containment) =>
  context(GRAPHS, {
    'config/items/story.yaml': `dir: stories\n${itemStatusLines('story')}parents:\n  - { name: unit, types: [feature], min: 1, max: 1 }\n  - { name: epic, types: [feature], min: 0, max: 1 }\n`,
    'graphs/containment.json': containment,
    'stories/S1-one/state.json': stateText('draft'),
    'stories/S2-two/state.json': stateText('done'),
    'stories/S3-three/state.json': stateText('draft'),
    'features/F1-one/state.json': stateText('draft'),
    'features/F2-two/state.json': stateText('draft'),
    'features/F3-three/state.json': stateText('done'),
  });

/** The item, rule and message of each finding. */
const ruled = (/** @type {Array<{ item: string|null, rule: string, message: string }>} */ findings) =>
  findings.map(({ item, rule, message }) => [item, rule, message]);

test('checkGraphs gives no definition finding for the entry of a closed item, as it is or in a change, and keeps its other rules', () => {
  const old = '{ "S-2": { "owner": "F-1" } }';
  const ctx = definitionContext(old);
  assert.deepEqual(checkGraphs({ ...ctx, asIs: true }, [], ['S-2'], exists).findings, []);
  // A change that adds two unknown slots to the closed S-2: one names an item that is not there, the
  // other the closed F-3.
  const text = '{ "S-2": { "owner": "F-1", "gone": "F-9", "other": "F-3" } }';
  const files = [{ graph: graph(ctx, 'containment'), base: old, text }];
  assert.deepEqual(ruled(checkGraphs(ctx, files, [], exists).findings), [
    ['S-2', 'no-item', 'F-9 is no item in the backlog'],
    [
      'S-2',
      'closed-parent',
      'the edge from S-2 to the closed item F-3 (done) is new; no edge may be added to a closed parent',
    ],
  ]);
});

test('checkGraphs gives an open entry each definition finding as it is, and in a change only those that the change adds', () => {
  const old = '{ "S-1": { "owner": "F-1" }, "S-3": { "unit": "F-1" } }';
  const ctx = definitionContext(old);
  assert.deepEqual(ruled(checkGraphs({ ...ctx, asIs: true }, [], ['S-1'], exists).findings), [
    ['S-1', 'slot', 'the type story has no parent slot owner'],
    ['S-1', 'slot-count', 'the slot unit holds 0 parents; it takes 1 to 1'],
  ]);
  const change = (/** @type {string} */ text) =>
    ruled(checkGraphs(ctx, [{ graph: graph(ctx, 'containment'), base: old, text }], [], exists).findings);
  // Old faults only: an epic added beside them.
  assert.deepEqual(change('{ "S-1": { "owner": "F-1", "epic": "F-2" }, "S-3": { "unit": "F-1" } }'), []);
  // An added fault: a second unknown slot.
  assert.deepEqual(change('{ "S-1": { "owner": "F-1", "other": "F-2" }, "S-3": { "unit": "F-1" } }'), [
    ['S-1', 'slot', 'the type story has no parent slot other'],
  ]);
  // A changed fault: the unit slot held no parent, and now holds two where it takes one.
  assert.deepEqual(change('{ "S-1": { "owner": "F-1", "unit": ["F-1", "F-2"] }, "S-3": { "unit": "F-1" } }'), [
    ['S-1', 'slot-shape', 'the slot unit takes at most 1 parent, so it holds an id, not a list'],
    ['S-1', 'slot-count', 'the slot unit holds 2 parents; it takes 1 to 1'],
  ]);
  // A fault of an entry that had none.
  assert.deepEqual(change('{ "S-1": { "owner": "F-1" } }'), [
    ['S-3', 'slot-count', 'the slot unit holds 0 parents; it takes 1 to 1'],
  ]);
});

test('checkGraphs gives each definition finding of an item that the change creates, also in an edit', () => {
  const ctx = definitionContext('{}');
  // S-1 has no entry before or after: in an edit of an old item it keeps its old fault; a new one gets it.
  assert.deepEqual(checkGraphs({ ...ctx, edit: true }, [], ['S-1'], exists).findings, []);
  for (const edit of [false, true]) {
    const created = { ...ctx, edit, created: new Set(['S-1']), statusBefore: () => undefined };
    assert.deepEqual(ruled(checkGraphs(created, [], ['S-1'], exists).findings), [
      ['S-1', 'slot-count', 'the slot unit holds 0 parents; it takes 1 to 1'],
    ]);
  }
});

test('checkGraphs gives every definition finding of an item whose files a work write changes, and only the added ones of an item whose files it does not change', () => {
  const old = '{ "S-1": { "owner": "F-1" }, "S-3": { "unit": "F-1" } }';
  const ctx = definitionContext(old);
  const text = '{ "S-1": { "owner": "F-1", "other": "F-2" }, "S-3": { "unit": "F-1" } }';
  const files = [{ graph: graph(ctx, 'containment'), base: old, text }];
  const added = [['S-1', 'slot', 'the type story has no parent slot other']];
  const every = [
    ['S-1', 'slot', 'the type story has no parent slot owner'],
    ['S-1', 'slot', 'the type story has no parent slot other'],
    ['S-1', 'slot-count', 'the slot unit holds 0 parents; it takes 1 to 1'],
  ];
  assert.deepEqual(ruled(checkGraphs(ctx, files, [], exists).findings), added);
  assert.deepEqual(ruled(checkGraphs(ctx, files, ['S-1'], exists).findings), every);
  assert.deepEqual(ruled(checkGraphs({ ...ctx, edit: true }, files, ['S-1'], exists).findings), added);
});

test('checkGraphs gives every definition finding of an item that the change closes or reopens, and none of one that stays closed', () => {
  const old = '{ "S-1": { "owner": "F-1" }, "S-2": { "owner": "F-1" } }';
  const ctx = definitionContext(old);
  const every = (/** @type {string} */ id) => [
    [id, 'slot', 'the type story has no parent slot owner'],
    [id, 'slot-count', 'the slot unit holds 0 parents; it takes 1 to 1'],
  ];
  // S-1 is open on disk and S-2 closed; the change gives S-1 the status done and S-2 draft.
  const swapped = (/** @type {string} */ id) => ({ 'S-1': 'done', 'S-2': 'draft' })[id] ?? ctx.statusOf(id);
  for (const edit of [false, true]) {
    const change = { ...ctx, edit, statusOf: swapped };
    assert.deepEqual(ruled(checkGraphs(change, [], ['S-1', 'S-2'], exists).findings), [
      ...every('S-1'),
      ...every('S-2'),
    ]);
    // S-2 stays closed: a change to its files, even a work write, gives none.
    assert.deepEqual(checkGraphs({ ...ctx, edit }, [], ['S-2'], exists).findings, []);
  }
});

test('checkGraphs gives the dependency status rule to an open gated item, and not to a closed one', () => {
  const ctx = context(GRAPHS, {
    'graphs/dependency.json': '{ "S-1": { "gone": [{ "S-3": "true" }] }, "S-2": { "gone": [{ "S-3": "true" }] } }',
    'stories/S1-one/state.json': stateText('draft'),
    'stories/S2-two/state.json': stateText('done'),
  });
  const status = [['S-1', 'status', 'the type story has no status gone']];
  assert.deepEqual(ruled(checkGraphs({ ...ctx, asIs: true }, [], ['S-1', 'S-2'], exists).findings), status);
  assert.deepEqual(ruled(checkGraphs(ctx, [], ['S-1', 'S-2'], exists).findings), status);
  assert.deepEqual(checkGraphs({ ...ctx, edit: true }, [], ['S-1', 'S-2'], exists).findings, []);
});

test('checkGraphs with the statuses on disk gives closed-parent to an open item of ids under a closed parent', () => {
  const state = (/** @type {string} */ status) => `${JSON.stringify({ status, run: 'idle' })}\n`;
  const ctx = context(GRAPHS, {
    'graphs/containment.json': '{ "S-1": { "unit": "F-1" }, "S-2": { "unit": "F-1" } }',
    'stories/S1-one/state.json': state('draft'),
    'stories/S2-two/state.json': state('done'),
    'features/F1-one/state.json': state('done'),
  });
  // Every id, as the whole-graph pass of bl-validate gives them: the open S-1 only.
  assert.deepEqual(
    checkGraphs(ctx, [], ['S-1', 'S-2', 'F-1'], exists).findings.map(({ item, file, rule, message }) => [
      item,
      file,
      rule,
      message,
    ]),
    [['S-1', 'graphs/containment.json', 'closed-parent', 'the open item S-1 (draft) has the closed parent F-1 (done)']],
  );
  assert.deepEqual(checkGraphs(ctx, [], ['S-2'], exists).findings, []);
});

/**
 * A store context with the work types batch, feature and story, and the type
 * epic. A story has a `unit` slot of a feature, then a `batch` slot of a batch
 * and an `epics` slot; a feature has a `within` slot of a batch or a feature.
 * @param {Record<string, string>} [files]
 * @param {string} [workTypes]  the `work_types` list, in place of the three above
 */
const unitContext = (files = {}, workTypes = 'batch, feature, story') =>
  context('', {
    'backlog.yaml': [
      'color_scheme: mocha',
      'language: en',
      'repos: {}',
      'id_prefixes: { S: story, F: feature, B: batch, E: epic }',
      `work_types: [${workTypes}]`,
      'graphs:',
      '  - { name: containment, engine: containment, nodes: [story, feature, batch, epic] }',
      '  - { name: rank, engine: rank, nodes: [story, feature, batch] }',
      '',
    ].join('\n'),
    'config/items/story.yaml': [
      'dir: stories',
      itemStatusLines('story').trimEnd(),
      'parents:',
      '  - { name: unit, types: [feature], min: 0, max: 1 }',
      '  - { name: batch, types: [batch], min: 0, max: 1 }',
      '  - { name: epics, types: [epic], min: 0, max: 2 }',
      '',
    ].join('\n'),
    'config/items/feature.yaml': `dir: features\n${itemStatusLines('feature')}parents:\n  - { name: within, types: [batch, feature], min: 0, max: 1 }\n`,
    'config/items/batch.yaml': `dir: batches\n${itemStatusLines('batch')}`,
    'config/items/epic.yaml': `dir: epics\n${OPEN_CLOSED_LINES}`,
    ...files,
  });

test('workUnit gives null for a type not in work_types, the own id for a work unit, else the unit of the first work parent', () => {
  const value = {
    'S-2': { epics: ['E-1'] },
    'S-3': { epics: ['E-1'], unit: 'F-1' },
    'S-4': { batch: 'B-1', unit: 'F-2' },
    'F-2': { within: 'B-2' },
    'F-3': { within: 'F-4' },
    'F-4': { within: 'F-3' },
    'S-5': { unit: 'F-3' },
  };
  const ctx = unitContext({ 'graphs/containment.json': JSON.stringify(value) });
  const unit = (/** @type {string} */ id) => workUnit(ctx, graphValues(ctx), id);
  const CASES = [
    ['E-1', null],
    ['X-1', null],
    ['S-1', 'S-1'],
    ['B-1', 'B-1'],
    ['F-1', 'F-1'],
    ['S-2', 'S-2'],
    ['S-3', 'F-1'],
    ['S-4', 'B-2'],
    ['F-3', null],
    ['S-5', null],
  ];
  for (const [id, expected] of CASES) assert.equal(unit(/** @type {string} */ (id)), expected, id);
});

test('workUnit reads the containment graph of its graph values, and the staged value before the file', () => {
  const ctx = unitContext({ 'graphs/containment.json': '{ "S-1": { "unit": "F-1" } }' });
  assert.equal(workUnit(ctx, graphValues(ctx), 'S-1'), 'F-1');
  const staged = graphValues(ctx, (g) => (g.engine === 'containment' ? {} : undefined));
  assert.equal(workUnit(ctx, staged, 'S-1'), 'S-1');
  assert.equal(workUnit(context(''), graphValues(context('')), 'S-1'), null);
});

test('workUnit reaches the final parent in a long chain', () => {
  // F-1 within F-2 within … within F-12000: each feature is of a work type.
  const ids = Array.from({ length: 12000 }, (_, i) => `F-${i + 1}`);
  const chain = Object.fromEntries(ids.slice(0, -1).map((id, i) => [id, { within: ids[i + 1] }]));
  const ctx = unitContext({
    'graphs/containment.json': JSON.stringify(chain),
    'graphs/rank.json': '["F-1"]',
    'features/F1-one/index.md': '# One\n',
    'features/F1-one/state.json': '{ "status": "draft", "run": "idle" }\n',
    'features/F1-one/attributes.json': '{}\n',
  });
  assert.equal(workUnit(ctx, graphValues(ctx), 'F-1'), 'F-12000');
  assert.equal(record(ctx, 'F-1').unit, 'F-12000');
  const { 'F-1': _, ...rest } = chain;
  const attach = [{ graph: graph(ctx, 'containment'), base: JSON.stringify(rest), text: JSON.stringify(chain) }];
  assert.deepEqual(
    checkGraphs(ctx, attach, [], () => true).findings.map(({ item, rule, message }) => [item, rule, message]),
    [['F-1', 'not-work-unit', 'F-1 is no work unit: it belongs to F-12000']],
  );
  // An id read meets only its own errors: any other error, such as a full call stack, reaches the caller.
  assert.equal(printedId('F1', { F: 'feature' }), null);
  const failing = new Proxy(
    {},
    {
      ownKeys: () => {
        throw new RangeError('Maximum call stack size exceeded');
      },
    },
  );
  assert.throws(() => printedId('F-1', failing), RangeError);
});

test('checkGraphs gives not-work-unit to a ranked node that a containment change puts in another work unit', () => {
  const ctx = unitContext({ 'graphs/rank.json': '["S-1", "F-1"]' });
  const attach = [{ graph: graph(ctx, 'containment'), base: null, text: '{ "S-1": { "unit": "F-1" } }' }];
  assert.deepEqual(checkGraphs(ctx, attach, [], exists).findings, [
    {
      item: 'S-1',
      file: 'graphs/rank.json',
      rule: 'not-work-unit',
      path: '/0',
      message: 'S-1 is no work unit: it belongs to F-1',
    },
  ]);
  const loose = [{ graph: graph(ctx, 'containment'), base: null, text: '{ "S-2": { "unit": "F-1" } }' }];
  assert.deepEqual(checkGraphs(ctx, loose, [], exists).findings, []);
});

test('checkGraphs reads an unchanged graph file only when a touched id is of its nodes', () => {
  const ctx = context(GRAPHS, { 'graphs/dependency.json': '[]' });
  assert.deepEqual(checkGraphs(ctx, [], ['F-1'], exists).findings, []);
  assert.throws(() => checkGraphs(ctx, [], ['S-1'], exists), /^Error: graphs\/dependency\.json: type: must be object$/);
});

/**
 * The JSON text of a value, as a graph file of another tool could hold it.
 * @param {unknown} value
 */
const text = (value) => JSON.stringify(value);

test("mergeGraph('rank') gives the results of Decision A3's examples, as text the store writes", () => {
  const rank = (/** @type {string} */ base, /** @type {string} */ ours, /** @type {string} */ theirs) => {
    const merged = mergeGraph('rank', ...[base, ours, theirs].map((chain) => text(chain.split(' '))));
    return merged === null ? null : JSON.parse(merged).join(' ');
  };
  assert.equal(rank('A B C', 'A B C Y', 'A B C Z'), 'A B C Y Z');
  assert.equal(rank('A B C', 'A Y B C', 'A Z B C'), 'A Y Z B C');
  assert.equal(rank('A B C', 'A C', 'A B Y C'), 'A Y C');
  assert.equal(rank('A B C', 'B A C', 'A C B'), null);
  assert.equal(rank('A B C', 'C A B', 'A B'), null);
  assert.equal(mergeGraph('rank', text(['A']), text(['A', 'B']), text(['A'])), '[\n  "A",\n  "B"\n]\n');
});

test('mergeGraph merges containment and dependency by key, in canonical form', () => {
  const base = text({ 'S-1': { unit: 'F-1' } });
  assert.equal(
    mergeGraph(
      'containment',
      base,
      text({ 'S-1': { unit: 'F-1', epics: ['E-2', 'E-1'] } }),
      text({ 'S-1': { within: 'F-1' } }),
    ),
    `${JSON.stringify({ 'S-1': { epics: ['E-1', 'E-2'], within: 'F-1' } }, null, 2)}\n`,
  );
  assert.equal(
    mergeGraph('containment', base, text({ 'S-1': { unit: 'F-2' } }), text({ 'S-1': { unit: 'F-3' } })),
    null,
  );
  const DONE = 'status == "done"';
  assert.equal(
    mergeGraph(
      'dependency',
      '{}',
      text({ 'S-1': { done: [{ 'S-3': DONE }] } }),
      text({ 'S-1': { done: [{ 'S-2': DONE }] } }),
    ),
    `${JSON.stringify({ 'S-1': { done: [{ 'S-2': DONE }, { 'S-3': DONE }] } }, null, 2)}\n`,
  );
});

test('mergeGraph reads a zero-byte base as the engine empty, and gives null for a damaged side', () => {
  assert.equal(mergeGraph('rank', '', text(['A']), text(['B'])), '[\n  "A",\n  "B"\n]\n');
  assert.equal(
    mergeGraph('containment', '', text({ 'S-1': { unit: 'F-1' } }), text({ 'S-2': { unit: 'F-1' } })),
    `${JSON.stringify({ 'S-1': { unit: 'F-1' }, 'S-2': { unit: 'F-1' } }, null, 2)}\n`,
  );
  for (const damaged of ['', '\n', '{ "S-1": ', '[]']) {
    assert.equal(mergeGraph('containment', '{}', damaged, '{}'), null, JSON.stringify(damaged));
    assert.equal(mergeGraph('containment', '{}', '{}', damaged), null, JSON.stringify(damaged));
  }
  assert.equal(mergeGraph('containment', '\n', '{}', '{}'), null);
  assert.equal(mergeGraph('rank', '[1]', '[]', '[]'), null);
});

test('mergeGraph gives null for a merged value that breaks the kind rule', () => {
  const base = text({});
  assert.equal(
    mergeGraph('containment', base, text({ 'S-1': { unit: 'S-2' } }), text({ 'S-2': { unit: 'S-1' } })),
    null,
  );
  assert.equal(
    mergeGraph(
      'dependency',
      base,
      text({ 'S-1': { done: [{ 'S-2': 'true' }] } }),
      text({ 'S-2': { done: [{ 'S-1': 'true' }] } }),
    ),
    null,
  );
});

test('cycle checks accept long acyclic chains in both keyed engines', () => {
  const ids = Array.from({ length: 12000 }, (_, i) => `S-${i + 1}`);
  /** each keyed engine → the entry of an edge to `to` */
  const EDGES = {
    containment: (/** @type {string} */ to) => ({ unit: to }),
    dependency: (/** @type {string} */ to) => ({ done: [{ [to]: 'true' }] }),
  };
  const ctx = context();
  for (const [engine, edge] of Object.entries(EDGES)) {
    const g = graph(ctx, engine);
    // S-1 → S-2 → … → S-12000, then the same chain closed by S-12000 → S-1.
    const open = Object.fromEntries(ids.slice(0, -1).map((id, i) => [id, edge(ids[i + 1])]));
    const closed = { ...open, [/** @type {string} */ (ids.at(-1))]: edge(ids[0]) };
    const cycles = (/** @type {Array<{ rule: string, item: string|null }>} */ faults) =>
      faults.filter(({ rule }) => rule === 'cycle').map(({ item }) => item);
    assert.deepEqual(g.module.kind(open), [], engine);
    assert.deepEqual(cycles(g.module.kind(closed)), ['S-1'], engine);
    assert.equal(mergeGraph(engine, '', text(open), text(open)), graphText(g, open), engine);
    assert.equal(mergeGraph(engine, '', text(open), text(closed)), null, engine);
    const write = (/** @type {object} */ after) => [{ graph: g, base: text(open), text: text(after) }];
    const { [ids[0]]: _, ...rest } = open;
    assert.deepEqual(cycles(checkGraphs(ctx, write(rest), [], exists).findings), [], engine);
    assert.deepEqual(cycles(checkGraphs(ctx, write(closed), [], exists).findings), ['S-1'], engine);
  }
});

test('mergeGraph refuses an engine name that no engine has', () => {
  assert.throws(() => mergeGraph('blockers', '', '[]', '[]'), { message: 'there is no graph engine named blockers' });
});

test("the engine names of backlog.schema.json are the engines that graphs.js has, in the schema's order", () => {
  const names = BACKLOG_SCHEMA.properties.graphs.items.properties.engine.enum;
  for (const name of names) assert.doesNotThrow(() => mergeGraph(name, '', '', ''), name);
  const ctx = context();
  initRepo(ctx.backlogDir);
  configureMergeDrivers(ctx.backlogDir);
  assert.deepEqual(
    git(ctx.backlogDir, 'config', '--get-regexp', String.raw`^merge\..*\.driver$`)
      .split('\n')
      .map((line) => line.split(' ')[0]),
    names.map((name) => `merge.bl-graph-${name}.driver`),
  );
});

test('descendantsOf gives the items below an item at any depth, through any slot, each once, without the item', () => {
  /** A story under a feature under an epic, and a task in a list slot under the story and the feature. */
  const value = {
    'S-1': { unit: 'F-1' },
    'F-1': { epic: 'E-1' },
    'T-1': { parent: ['F-1', 'S-1'] },
    'S-2': { unit: 'F-2' },
  };
  const values = () => value;
  assert.deepEqual(descendantsOf(values, 'E-1'), ['F-1', 'S-1', 'T-1']);
  assert.deepEqual(descendantsOf(values, 'F-1'), ['S-1', 'T-1']);
  assert.deepEqual(descendantsOf(values, 'T-1'), []);
});

test('itemsUnder gives the items below an item, then each item of a work type that has a child under it, without the item', () => {
  /** E-1 holds S-1 of the batch B-1 and S-2 of the feature F-1, which is within B-2. S-3 is in F-1 only. */
  const value = {
    'S-1': { batch: 'B-1', epics: ['E-1'] },
    'S-2': { epics: ['E-1'], unit: 'F-1' },
    'S-3': { unit: 'F-1' },
    'S-4': { batch: 'B-3', unit: 'F-2' },
    'F-1': { within: 'B-2' },
  };
  const ctx = unitContext({ 'graphs/containment.json': JSON.stringify(value) });
  const under = (/** @type {string} */ id) => itemsUnder(ctx, graphValues(ctx), id);
  // B-1 and F-1 join through their stories, and B-2 through F-1. S-3 is a child of F-1, and that puts it under nothing.
  assert.deepEqual(under('E-1'), ['S-1', 'S-2', 'B-1', 'F-1', 'B-2']);
  // An epic is not of a work type, so E-1 does not join. F-1 is not under itself, so B-2 does not join through it.
  assert.deepEqual(under('F-1'), ['S-2', 'S-3']);
  assert.deepEqual(under('B-2'), ['F-1', 'S-2', 'S-3']);
  assert.deepEqual(under('B-1'), ['S-1']);
  // An item with two parents of a work type: under one of them, the other joins.
  assert.deepEqual(under('F-2'), ['S-4', 'B-3']);
  assert.deepEqual(under('S-3'), []);
  // The work types come from work_types: with only the epic, E-1 joins under F-1, and B-1, F-1 and B-2 no longer join under E-1.
  const epicOnly = unitContext({ 'graphs/containment.json': JSON.stringify(value) }, 'epic');
  assert.deepEqual(itemsUnder(epicOnly, graphValues(epicOnly), 'F-1'), ['S-2', 'S-3', 'E-1']);
  assert.deepEqual(itemsUnder(epicOnly, graphValues(epicOnly), 'E-1'), ['S-1', 'S-2']);
  // A cycle is the error of descendantsOf.
  const cyclic = unitContext({
    'graphs/containment.json': '{ "F-3": { "within": "F-4" }, "F-4": { "within": "F-3" } }',
  });
  assert.throws(() => itemsUnder(cyclic, graphValues(cyclic), 'E-1'), {
    message: /^the containment graph has a cycle:/,
  });
});

test('descendantsOf_rejects_containment_cycle: a cycle anywhere in the containment graph is an error that gives it', () => {
  for (const [label, value, cycle] of [
    ['two items', { 'F-1': { parent: 'S-1' }, 'S-1': { unit: 'F-1' } }, 'F-1 → S-1 → F-1 is a cycle'],
    ['a self-entry', { 'S-1': { unit: 'S-1' } }, 'S-1 → S-1 is a cycle'],
    ['apart from the item', { 'S-1': { unit: 'F-1' }, 'S-2': { unit: 'S-3' }, 'S-3': { unit: 'S-2' } }, 'is a cycle'],
  ]) {
    for (const id of ['F-1', 'S-1']) {
      assert.throws(
        () => descendantsOf(() => value, id),
        { message: new RegExp(`^the containment graph has a cycle:\n  .*${cycle}`) },
        `${label}, ${id}`,
      );
    }
  }
});

test('descendantsOf_handles_long_acyclic_chain: list --under and list --tree walk a chain of 10,000 items', () => {
  const ids = Array.from({ length: 10000 }, (_, i) => `S-${i + 1}`);
  /** S-1 under F-1, S-2 under S-1, and so on. */
  const value = Object.fromEntries(ids.map((id, i) => [id, { parent: i === 0 ? 'F-1' : ids[i - 1] }]));
  assert.deepEqual(
    descendantsOf(() => value, 'F-1'),
    ids,
  );
  // The walk of `list --tree`: F-1 waits for S-1, S-1 for S-2, and so on.
  const waits = new Map([['F-1', ids[0]], ...ids.map((id, i) => [id, ids[i + 1]])]);
  const walked = [...depthFirst('F-1', (id) => (waits.get(id) === undefined ? [] : [waits.get(id)]))];
  assert.deepEqual(
    walked,
    ids.map((id, i) => ({ id, depth: i + 1 })),
  );
});

test('depthFirst gives each id before the walk from it, with its depth, an id under each id that leads to it', () => {
  /** A diamond: A to B and C, both to D, and D to E. */
  const edges = { A: ['B', 'C'], B: ['D'], C: ['D'], D: ['E'] };
  const next = (/** @type {string} */ id) => edges[/** @type {keyof typeof edges} */ (id)] ?? [];
  assert.deepEqual(
    [...depthFirst('A', next)].map(({ id, depth }) => `${id}@${depth}`),
    ['B@1', 'D@2', 'E@3', 'C@1', 'D@2', 'E@3'],
  );
  assert.deepEqual([...depthFirst('E', next)], []);
});

test('acyclic gives the value of a graph with no cycle, and refuses a dependency cycle', () => {
  const value = { 'S-1': { done: [{ 'S-1': 'true' }, { 'S-2': 'closed' }] } };
  assert.equal(
    acyclic(() => value, 'dependency'),
    value,
  );
  const cycle = { 'S-1': { done: [{ 'S-2': 'closed' }] }, 'S-2': { done: [{ 'S-1': 'closed' }] } };
  assert.throws(() => acyclic(() => cycle, 'dependency'), {
    message: 'the dependency graph has a cycle:\n  S-1 → S-2 → S-1 is a cycle',
  });
});

test('waitsFor gives the items that the dependency entries of an item name, each once, without the item', () => {
  /** S-1 names itself (a date-only gate), S-2 under two statuses, and S-3. */
  const value = {
    'S-1': {
      refined: [{ 'S-1': 'true' }, { 'S-2': 'status == "done"' }],
      done: [{ 'S-2': 'closed' }, { 'S-3': 'closed' }],
    },
  };
  const values = () => value;
  assert.deepEqual(waitsFor(values, 'S-1'), ['S-2', 'S-3']);
  assert.deepEqual(waitsFor(values, 'S-2'), []);
});

test('attachEdge and detachEdge stage the edge on the containment graph by any name, and give the slot', async () => {
  const ctx = await edgeBacklog('graphs:\n  - { name: parents, engine: containment, nodes: [story, feature] }');
  const slot = await storeWrite(ctx, { message: 'attach' }, (w) => attachEdge(ctx, w, 'S-1', 'F-1'));
  assert.equal(slot, 'unit');
  assert.deepEqual(readGraph(ctx, 'parents'), { 'S-1': { unit: 'F-1' } });
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%s'), 'attach');
  const head = git(ctx.backlogDir, 'rev-parse', 'HEAD');
  await assert.rejects(
    storeWrite(ctx, { message: 'second' }, (w) => attachEdge(ctx, w, 'S-1', 'F-2')),
    { message: "S-1's slot unit holds F-1; detach first: bl detach S-1 F-1" },
  );
  assert.equal(git(ctx.backlogDir, 'rev-parse', 'HEAD'), head);
  assert.equal(await storeWrite(ctx, { message: 'detach' }, (w) => detachEdge(ctx, w, 'S-1', 'F-1')), 'unit');
  assert.deepEqual(readGraph(ctx, 'parents'), {});
  await assert.rejects(
    storeWrite(ctx, { message: 'again' }, (w) => detachEdge(ctx, w, 'S-1', 'F-1')),
    { message: 'S-1 is not in F-1' },
  );
});

test('attach of an edge held in another slot that takes the type changes nothing and names that slot', async () => {
  // Both slots of a story take a feature: `a` holds one, `b` a list of two.
  const ctx = await edgeBacklog('graphs:\n  - { name: parents, engine: containment, nodes: [story, feature] }', {
    'config/items/story.yaml': `dir: stories\n${itemStatusLines('story')}parents:\n  - { name: a, types: [feature], min: 0, max: 1 }\n  - { name: b, types: [feature], min: 0, max: 2 }\n`,
  });
  for (const [held, slot] of [
    [{ 'S-1': { a: 'F-1' } }, 'a'],
    [{ 'S-1': { b: ['F-1'] } }, 'b'],
    [{ 'S-1': { a: 'F-2', b: ['F-1'] } }, 'b'],
  ]) {
    await storeWrite(ctx, { message: 'set' }, (w) => w.graph('parents', () => held));
    const head = git(ctx.backlogDir, 'rev-parse', 'HEAD');
    assert.equal(await storeWrite(ctx, { message: 'attach' }, (w) => attachEdge(ctx, w, 'S-1', 'F-1')), slot);
    assert.deepEqual(readGraph(ctx, 'parents'), held, `${slot}: the value is unchanged`);
    assert.equal(git(ctx.backlogDir, 'rev-parse', 'HEAD'), head, `${slot}: no commit`);
    assert.equal(await storeWrite(ctx, { message: 'detach' }, (w) => detachEdge(ctx, w, 'S-1', 'F-1')), slot);
    assert.equal(containment.slotHolding(readGraph(ctx, 'parents'), 'S-1', 'F-1'), undefined, `${slot}: detached`);
  }
});

test('attachEdge and detachEdge on a backlog with no containment graph throw an error that says so', async () => {
  const ctx = await edgeBacklog('graphs:\n  - { name: rank, engine: rank, nodes: [story, feature] }');
  const message = 'backlog.yaml gives no graph whose engine is containment';
  await assert.rejects(
    storeWrite(ctx, { message: 'm' }, (w) => attachEdge(ctx, w, 'S-1', 'F-1')),
    { message },
  );
  await assert.rejects(
    storeWrite(ctx, { message: 'm' }, (w) => detachEdge(ctx, w, 'S-1', 'F-1')),
    { message },
  );
});

test('addDependency and removeDependencies stage entries on the dependency graph by any name', async () => {
  const ctx = await edgeBacklog('graphs:\n  - { name: waits, engine: dependency, nodes: [story, feature] }');
  const closed = 'status == "done"';
  await storeWrite(ctx, { message: 'add' }, (w) => addDependency(ctx, w, 'S-1', 'in_progress', 'F-1', closed));
  await storeWrite(ctx, { message: 'add' }, (w) => addDependency(ctx, w, 'S-1', 'in_progress', 'F-1', 'true'));
  assert.deepEqual(readGraph(ctx, 'waits'), { 'S-1': { in_progress: [{ 'F-1': closed }, { 'F-1': 'true' }] } });
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%s'), 'add');
  const removed = await storeWrite(ctx, { message: 'remove' }, (w) =>
    removeDependencies(ctx, w, 'S-1', 'in_progress', 'F-1'),
  );
  assert.deepEqual(removed, [closed, 'true']);
  assert.deepEqual(readGraph(ctx, 'waits'), {});
  const head = git(ctx.backlogDir, 'rev-parse', 'HEAD');
  await assert.rejects(
    storeWrite(ctx, { message: 'status' }, (w) => addDependency(ctx, w, 'S-1', 'in_progres', 'F-1', closed)),
    /the type story has no status in_progres/,
  );
  await assert.rejects(
    storeWrite(ctx, { message: 'again' }, (w) => removeDependencies(ctx, w, 'S-1', 'in_progress', 'F-1')),
    { message: 'S-1 has no entry of F-1 under in_progress' },
  );
  assert.equal(git(ctx.backlogDir, 'rev-parse', 'HEAD'), head);
});

test('addDependency on a backlog with no dependency graph throws an error that says so', async () => {
  const ctx = await edgeBacklog('graphs:\n  - { name: rank, engine: rank, nodes: [story, feature] }');
  await assert.rejects(
    storeWrite(ctx, { message: 'm' }, (w) => addDependency(ctx, w, 'S-1', 'done', 'F-1', 'true')),
    { message: 'backlog.yaml gives no graph whose engine is dependency' },
  );
});
