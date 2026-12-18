// The shared selection (F-151 D4): `list`'s own tests cover the filters through
// `bl-next list`; these cover the `gates` switch that `burnup` uses, the
// checks that come before any record is read, `selectTimelines` (F-174 D4),
// the one read of each type's directory, and the filters that run before a
// record is built (S-2108).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'child_process';
import { mkdirSync, readFileSync, rmdirSync, writeFileSync } from 'fs';
import { syncBuiltinESMExports } from 'module';
import { join } from 'path';
import { LOCK_FILE } from '../lib/lock.js';
import { DOCUMENT } from '../store/document.js';
import { graph, graphText } from '../store/graphs.js';
import { ATTRIBUTES, STATE } from '../store/item-json.js';
import { itemDir } from '../store/items.js';
import { storeWrite } from '../store/write.js';
import { afterFirstRead, graphFileReads, graphPaths, typeDirReads, typeDirs } from '../test/helpers/dir-reads.js';
import { createItems, engineBacklog, setGraph, WITH_RANK } from '../test/helpers/engine-backlog.js';
import { withEnv } from '../test/helpers/env.js';
import { git } from '../test/helpers/git.js';
import { holdLock } from '../test/helpers/hold-lock.js';
import { list } from './ops/list.js';
import { next } from './ops/next.js';
import { selectRecords, selectTimelines } from './select.js';

const OPEN = { status: 'draft', run: 'idle' };
const DONE = { status: 'done', run: 'idle' };

/** A backlog with the open story S-1, the done story S-2 and the open task T-1. */
async function backlog() {
  const ctx = engineBacklog();
  await createItems(ctx, [{ type: 'task', state: OPEN }]);
  await createItems(ctx, [
    { type: 'story', state: OPEN },
    { type: 'story', state: DONE },
  ]);
  return ctx;
}

test('selectRecords with gates: true gives each record gates before --where runs; with gates: false none', async () => {
  const ctx = await backlog();
  const gated = await selectRecords(ctx, { all: true, where: 'size(gates) == 0', gates: true });
  assert.deepEqual(gated.map((record) => record.item_id).sort(), ['S-1', 'S-2', 'T-1']);
  assert.ok(gated.every((record) => Array.isArray(record.gates) && record.gates.length === 0));
  const ungated = await selectRecords(ctx, { all: true, types: ['story'], gates: false });
  assert.deepEqual(ungated.map((record) => record.item_id).sort(), ['S-1', 'S-2']);
  assert.ok(ungated.every((record) => !('gates' in record)));
});

test('selectRecords with gates: false makes a --where that reads gates an error that names the expression and the item', async () => {
  const ctx = await backlog();
  await assert.rejects(selectRecords(ctx, { ids: ['S-1'], where: 'size(gates) == 0', gates: false }), {
    message: /^--where size\(gates\) == 0: S-1: /,
  });
});

test('--where reads the record of another item with item(<id>), and an id that names no item is an error that names the expression and the item (S-2157)', async () => {
  const ctx = engineBacklog();
  // The work types of this backlog are feature and story: the unit of S-1 is F-1, and of S-2 is F-2.
  await createItems(ctx, [
    { type: 'feature', state: { status: 'merged', run: 'idle' } },
    { type: 'feature', state: { status: 'in_progress', run: 'idle' } },
    { type: 'story', state: OPEN },
    { type: 'story', state: OPEN },
  ]);
  await setGraph(ctx, 'containment', { 'S-1': { unit: 'F-1' }, 'S-2': { unit: 'F-2' } });
  const merged = await selectRecords(ctx, { types: ['story'], where: 'item(unit).status == "merged"', gates: false });
  assert.deepEqual(
    merged.map((record) => record.item_id),
    ['S-1'],
  );
  await assert.rejects(selectRecords(ctx, { ids: ['S-1'], where: 'item("S-99").closed', gates: false }), (error) => {
    assert.match(/** @type {Error} */ (error).message, /^--where item\("S-99"\)\.closed: S-1: .*S-99/);
    return true;
  });
});

test('selectTimelines gives the selected items, closed ones included, with their logs and status timelines, from one git log', async (t) => {
  const ctx = await withEnv({ GIT_COMMITTER_DATE: '2026-03-01T09:00:00Z' }, async () => {
    const made = await backlog();
    await createItems(made, [
      { type: 'feature', state: OPEN },
      { type: 'story', state: OPEN },
    ]);
    await setGraph(made, 'containment', { 'S-1': { unit: 'F-1' }, 'S-2': { unit: 'F-1' }, 'T-1': { parent: 'F-1' } });
    return made;
  });
  // A flow commit sets S-1 to in_review with no log entry.
  const T = '2026-03-02T08:00:00Z';
  await withEnv({ GIT_COMMITTER_DATE: T }, () =>
    storeWrite(ctx, { message: 'refine: write', trailers: ['Bl-Flow: story'] }, (w) =>
      w.state('S-1', { status: 'in_review', run: 'idle' }),
    ),
  );
  /** @type {string[]} */
  const calls = [];
  const spawnSync = childProcess.spawnSync;
  t.mock.method(childProcess, 'spawnSync', (/** @type {string} */ command, /** @type {any} */ args, ...rest) => {
    if (command === 'git') calls.push(args[0]);
    return spawnSync(command, args, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const selected = await selectTimelines(ctx, { types: ['story'], under: ['F-1'], where: 'status != "superseded"' });
  assert.deepEqual(
    calls.filter((call) => call === 'log'),
    ['log'],
    'one itemHistory',
  );
  assert.deepEqual(
    selected.map(({ record }) => [record.item_id, record.status, record.closed]),
    [
      ['S-1', 'in_review', false],
      ['S-2', 'done', true],
    ],
  );
  const [s1, s2] = selected;
  assert.deepEqual(
    s1.timeline.map(({ status }) => status),
    ['draft', 'in_review'],
  );
  assert.equal(s1.timeline[1].at, T, 'the flow commit counts from its commit');
  assert.deepEqual(
    s2.timeline.map(({ status }) => status),
    ['done'],
  );
  assert.deepEqual(
    [s1, s2].map(({ log }) => log[0].event),
    ['created', 'created'],
  );
});

test('selectRecords checks --type, --under and --where before it reads any record', async () => {
  const ctx = await backlog();
  // A state.json that does not parse makes every read of S-1's record fail.
  writeFileSync(join(ctx.backlogDir, itemDir(ctx, 'S-1').path, 'state.json'), '{');
  await assert.rejects(selectRecords(ctx, { gates: false }));
  await assert.rejects(selectRecords(ctx, { types: ['epic'], gates: false }), {
    message: "'epic' is not an item type; the item types are feature, story, task",
  });
  await assert.rejects(selectRecords(ctx, { under: ['F-9'], gates: false }), {
    message: 'there is no item F-9 in the backlog',
  });
  await assert.rejects(selectRecords(ctx, { where: 'id ==', gates: false }), { message: /^--where: / });
});

test('selectRecords gives the error of a wrong --grep, --where or --type, and of an id text that is no item id, with no wait for the backlog lock, while another process holds it (S-2108)', async () => {
  const ctx = await backlog();
  const lock = holdLock(join(ctx.backlogDir, LOCK_FILE));
  try {
    // Each with an id of no item too: the lookup of an id reads a directory, so it comes after these checks.
    await assert.rejects(selectRecords(ctx, { grep: '[', ids: ['S-99'], gates: false }), { message: /^--grep: / });
    await assert.rejects(selectRecords(ctx, { where: 'id ==', under: ['S-99'], gates: false }), {
      message: /^--where: /,
    });
    await assert.rejects(selectRecords(ctx, { types: ['epic'], ids: ['S-99'], gates: false }), {
      message: "'epic' is not an item type; the item types are feature, story, task",
    });
    // The form of an id reads no directory either (finding R5-1).
    await assert.rejects(selectRecords(ctx, { ids: ['nonsense'], gates: false }), {
      message: 'not an item id: "nonsense" starts with no known prefix',
    });
    await assert.rejects(selectRecords(ctx, { under: ['S-'], gates: false }), {
      message: 'not an item id: "S-" has no number after its prefix S',
    });
  } finally {
    lock.release();
  }
});

test('selectRecords and selectTimelines give the read error of a graph file only when they read that graph, and after the checks of the arguments (S-2108)', async () => {
  const ctx = await backlog();
  const ids = async (/** @type {any} */ selection) =>
    (await selectRecords(ctx, { gates: false, ...selection })).map((record) => record.item_id);
  // A directory in the place of a graph's file: no read of it succeeds.
  const dependency = join(ctx.backlogDir, graph(ctx, 'dependency').path);
  const containment = join(ctx.backlogDir, graph(ctx, 'containment').path);
  // No record with no gates reads the dependency graph.
  mkdirSync(dependency, { recursive: true });
  assert.deepEqual(await ids({}), ['S-1', 'T-1']);
  assert.deepEqual(await ids({ ids: ['S-2'] }), ['S-2']);
  assert.equal((await selectTimelines(ctx, {})).length, 3);
  rmdirSync(dependency);
  // Every record reads the containment graph, for its unit. A selection of no item reads no graph.
  mkdirSync(containment, { recursive: true });
  await assert.rejects(ids({}), { code: 'EISDIR' });
  await assert.rejects(selectTimelines(ctx, {}), { code: 'EISDIR' });
  assert.deepEqual(await ids({ ids: [] }), []);
  // An argument that is wrong gets its own error.
  await assert.rejects(ids({ grep: '[' }), { message: /^--grep: / });
  await assert.rejects(ids({ where: 'id ==' }), { message: /^--where: / });
  await assert.rejects(ids({ types: ['epic'] }), { message: /epic/ });
  await assert.rejects(ids({ under: ['S-99'] }), { message: 'there is no item S-99 in the backlog' });
  await assert.rejects(ids({ ids: ['S-99'] }), { message: 'there is no item S-99 in the backlog' });
  await assert.rejects(selectTimelines(ctx, { types: ['epic'] }), { message: /epic/ });
});

test("selectRecords and selectTimelines read each type's dir once, however many items they select (S-2108)", async (t) => {
  const ctx = await backlog();
  await createItems(
    ctx,
    Array.from({ length: 6 }, () => ({ type: 'story', state: OPEN })),
  );
  const dirReads = typeDirReads(t, ctx);
  const dirs = typeDirs(ctx);
  const selected = await selectRecords(ctx, { all: true, gates: true });
  assert.equal(selected.length, 9);
  assert.deepEqual(dirReads(), dirs, 'selectRecords');
  await selectTimelines(ctx, {});
  assert.deepEqual(dirReads(), dirs, 'selectTimelines');
});

for (const condition of ['item_valid()', 'graph_valid()', 'item_valid() && graph_valid()']) {
  test(`selectRecords reads each type's dir and each graph file once, also when a gate evaluates ${condition} (S-2108)`, async (t) => {
    // S-1 waits before a box whose step gate is the condition, so the selection evaluates it.
    const ctx = engineBacklog({ 'gates.yaml': `step_gates:\n  test_unit: ['${condition}']\n` });
    await createItems(ctx, [
      { type: 'story', state: { status: 'in_review', run: 'gated before: deliver/self_check/test_unit' } },
      { type: 'task', state: OPEN },
    ]);
    await setGraph(ctx, 'containment', { 'T-1': { parent: 'S-1' } });
    const dirReads = typeDirReads(t, ctx);
    const graphReads = graphFileReads(t, ctx);
    // With every item, and with S-1 alone: then the gate is the first reader of two of the dirs.
    for (const selection of [{}, { ids: ['S-1'] }]) {
      const selected = await selectRecords(ctx, { ...selection, gates: true });
      assert.deepEqual(selected[0].gates, []);
      assert.deepEqual(dirReads(), typeDirs(ctx));
      assert.deepEqual(graphReads(), graphPaths(ctx));
    }
  });
}

test('selectRecords builds no record of an item that --type, --under, the closed filter or --grep leaves out (S-2108)', async () => {
  const ctx = await backlog();
  await createItems(ctx, [{ type: 'feature', state: OPEN }]);
  await setGraph(ctx, 'containment', { 'S-1': { unit: 'F-1' } });
  const ids = async (/** @type {any} */ selection) =>
    (await selectRecords(ctx, { gates: false, ...selection })).map((record) => record.item_id);
  // An attributes.json that does not parse makes every build of the record fail: of T-1, then of S-2.
  const broken = (/** @type {string} */ id) => join(ctx.backlogDir, itemDir(ctx, id).path, ATTRIBUTES);
  writeFileSync(broken('T-1'), '{');
  assert.deepEqual(await ids({ types: ['story', 'feature'] }), ['F-1', 'S-1'], '--type');
  assert.deepEqual(await ids({ under: ['F-1'] }), ['S-1'], '--under');
  assert.deepEqual(await ids({ grep: '^# (story|feature) ' }), ['F-1', 'S-1'], '--grep');
  await assert.rejects(ids({}), { message: /^tasks\/[^/]+\/attributes\.json: json/ });
  writeFileSync(broken('T-1'), '{}\n');
  writeFileSync(broken('S-2'), '{');
  assert.deepEqual(await ids({}), ['F-1', 'S-1', 'T-1'], 'closed');
  // An item that the filters keep still fails: with --all, and by name.
  await assert.rejects(ids({ all: true }), { message: /^stories\/[^/]+\/attributes\.json: json/ });
  await assert.rejects(ids({ ids: ['S-2'] }), { message: /^stories\/[^/]+\/attributes\.json: json/ });
});

test('selectRecords with gates: false builds no record of an item that the filters leave out, also for a gated item; a gate builds the record of each item that it reads (S-2108)', async () => {
  // S-1 waits at done: its status gate reads its task T-1 (`children()`) and its dependency entry to S-4.
  // S-2 waits before a box whose step gate reads S-3 (`item()`). T-1, S-3 and S-4 are closed.
  const ctx = engineBacklog({ 'gates.yaml': `step_gates:\n  test_unit: ['item("S-3").closed']\n` });
  await createItems(ctx, [
    { type: 'story', state: { status: 'implemented', run: 'gated: done', held: { box: 'close', outcome: 'success' } } },
    { type: 'story', state: { status: 'in_review', run: 'gated before: deliver/self_check/test_unit' } },
    { type: 'story', state: DONE },
    { type: 'story', state: DONE },
    { type: 'task', state: DONE },
  ]);
  await setGraph(ctx, 'containment', { 'T-1': { parent: 'S-1' } });
  await setGraph(ctx, 'dependency', { 'S-1': { done: [{ 'S-4': 'status == "done"' }] } });
  const ids = async (/** @type {any} */ selection) =>
    (await selectRecords(ctx, selection)).map((record) => record.item_id);
  assert.deepEqual(await ids({ gates: true }), ['S-1', 'S-2']);
  for (const [gated, read] of [
    ['S-1', 'T-1'],
    ['S-1', 'S-4'],
    ['S-2', 'S-3'],
  ]) {
    // An attributes.json that does not parse makes every build of the record fail.
    const attributes = join(ctx.backlogDir, itemDir(ctx, read).path, ATTRIBUTES);
    writeFileSync(attributes, '{');
    // The selection builds the records of the items that it keeps, and no other.
    assert.deepEqual(await ids({ gates: false }), ['S-1', 'S-2'], read);
    assert.deepEqual(await ids({ ids: [gated], gates: false }), [gated], read);
    // The exception (operator decision, finding R1-7): the gate of a kept item builds the record of an item that it reads.
    await assert.rejects(ids({ ids: [gated], gates: true }), {
      message: new RegExp(`${itemDir(ctx, read).path}/${ATTRIBUTES}: json`),
    });
    writeFileSync(attributes, '{}\n');
  }
});

test('selectRecords gives no record that fails the closed filter or --grep, when another session changes the item between the filter and the build (S-2108)', async (t) => {
  const ctx = await backlog();
  const ids = async (/** @type {any} */ selection) =>
    (await selectRecords(ctx, { gates: false, ...selection })).map((record) => record.item_id);
  const file = (/** @type {string} */ name) => join(ctx.backlogDir, itemDir(ctx, 'S-1').path, name);
  // The filter reads S-1's state.json as open. Then the file is as the store write of a close leaves it.
  const open = readFileSync(file(STATE), 'utf8');
  afterFirstRead(t, file(STATE), () => writeFileSync(file(STATE), `${JSON.stringify(DONE)}\n`));
  assert.deepEqual(await ids({}), ['T-1'], 'closed');
  writeFileSync(file(STATE), open);
  assert.deepEqual(await ids({}), ['S-1', 'T-1']);
  // --grep reads S-1's index.md with the match. Then the file is as the store write of an edit leaves it.
  const body = readFileSync(file(DOCUMENT), 'utf8');
  afterFirstRead(t, file(DOCUMENT), () => writeFileSync(file(DOCUMENT), body.replace('# story 1', '# another title')));
  assert.deepEqual(await ids({ grep: '^# story 1$' }), [], '--grep');
  writeFileSync(file(DOCUMENT), body);
  assert.deepEqual(await ids({ grep: '^# story 1$' }), ['S-1']);
});

test('selectRecords, list and next give the gates of one state of the backlog when a store write of another session commits while they run: the selection runs again (S-2108)', async (t) => {
  const GATED = { status: 'in_review', run: 'gated before: deliver/self_check/test_unit' };
  const selected = (/** @type {string} */ id) => (/** @type {any} */ ctx) =>
    selectRecords(ctx, { ids: [id], gates: true });
  const listed = (/** @type {string} */ id) => (/** @type {any} */ ctx) => list.run({ id: [id] }, ctx);
  const nextUnit = (/** @type {any} */ ctx) => next.run({}, ctx);
  // Each case: the validation gate, where it is (the step gate of S-1 or of S-2, or a dependency
  // entry of S-1), and the selection.
  for (const [condition, at, run] of /** @type {Array<[string, string, (ctx: any) => Promise<any>]>} */ ([
    ['graph_valid()', 'S-1', selected('S-1')],
    ['graph_valid()', 'S-1', listed('S-1')],
    ['item_valid()', 'S-2', listed('S-2')],
    ['graph_valid()', 'S-1', nextUnit],
    ['graph_valid()', 'dependency', nextUnit],
    ['item_valid()', 'dependency', nextUnit],
  ])) {
    const ctx = engineBacklog({ 'gates.yaml': `step_gates:\n  test_unit: ['${condition}']\n` }, WITH_RANK);
    await createItems(ctx, [
      { type: 'feature', state: OPEN },
      { type: 'story', state: at === 'S-1' ? GATED : OPEN },
      { type: 'story', state: at === 'S-2' ? GATED : OPEN },
    ]);
    await setGraph(ctx, 'containment', { 'S-2': { unit: 'F-1' } });
    await setGraph(ctx, 'rank', ['S-1', 'F-1']);
    if (at === 'dependency') await setGraph(ctx, 'dependency', { 'S-1': { done: [{ 'S-2': condition }] } });
    const show = async () =>
      (await run(ctx)).map((/** @type {any} */ { item_id, gates, skipped }) => ({ item_id, gates, skipped }));
    const before = await show();
    // After the selection made its view and read a first file of an item, another session detaches
    // the open S-2 from F-1 and closes F-1, in one commit. The graph of the view with the new status
    // of F-1 is an open item under a closed one, which the backlog holds before no commit and after none.
    const containment = graph(ctx, 'containment');
    const head = git(ctx.backlogDir, 'rev-parse', 'HEAD');
    afterFirstRead(t, join(ctx.backlogDir, itemDir(ctx, at === 'S-2' ? 'S-2' : 'S-1').path, DOCUMENT), () => {
      writeFileSync(join(ctx.backlogDir, containment.path), graphText(containment, {}));
      writeFileSync(join(ctx.backlogDir, itemDir(ctx, 'F-1').path, STATE), `${JSON.stringify(DONE)}\n`);
      git(ctx.backlogDir, 'commit', '-q', '-a', '-m', 'detach S-2 and close F-1');
    });
    const during = await show();
    assert.notEqual(git(ctx.backlogDir, 'rev-parse', 'HEAD'), head, `${condition} at ${at}: the commit was made`);
    assert.deepEqual(during, before, `${condition} at ${at}: no gate fails and no unit is skipped`);
    assert.deepEqual(during, await show(), `${condition} at ${at}: as a selection after the commit`);
  }
});
