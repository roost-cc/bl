/**
 * The next op: the unit order, the reasons `held: <run state>` and
 * `waits for: <ids>`, the choice, `--after` and the records, on items of the uTop flow set;
 * and a `next` command line run as a `bl-next` process through a fixture template view.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'fs';
import { hostname } from 'os';
import { join } from 'path';
import { checkValue } from '../../config/check.js';
import { itemLockPath, LOCK_FILE } from '../../lib/lock.js';
import { addDependency, graph, listingView } from '../../store/graphs.js';
import { ATTRIBUTES, STATE } from '../../store/item-json.js';
import { itemDir } from '../../store/items.js';
import { storeWrite } from '../../store/write.js';
import { afterFirstRead, typeDirReads, typeDirs } from '../../test/helpers/dir-reads.js';
import { copies, createItems, engineBacklog, setGraph, WITH_RANK } from '../../test/helpers/engine-backlog.js';
import { holdLock } from '../../test/helpers/hold-lock.js';
import { blNextOn as blNext, utopBacklog } from '../../test/helpers/utop-backlog.js';
import { dispatch } from '../dispatch.js';
import { OPS } from './index.js';

const OPEN = { status: 'draft', run: 'idle' };
const DONE = { status: 'done', run: 'idle' };
const NOT_DONE = 'status == "done"';

/** A copy of its own of a backlog with a `next` line and a rank graph, which the file builds once. */
const empty = copies(() =>
  engineBacklog({}, WITH_RANK, undefined, {
    'config/commands.yaml': 'next: { op: next, help: the next unit }\n',
  }),
);

/**
 * A copy of the backlog of `empty` with the items of `specs`, made in one write.
 * @param {Array<{ type: string, state: Record<string, unknown> }>} specs
 */
async function backlog(specs) {
  const ctx = empty();
  await createItems(ctx, specs);
  return ctx;
}

/** `count` open stories. */
const stories = (/** @type {number} */ count, state = OPEN) =>
  Array.from({ length: count }, () => ({ type: 'story', state }));

/** Run `bl-next next <argv>` through `dispatch`, and give its records. */
const records = async (/** @type {any} */ ctx, /** @type {string[]} */ argv = []) => {
  const run = /** @type {import('../dispatch.js').Run} */ (await dispatch(['next', ...argv], { ...ctx, ops: OPS }));
  return Array.fromAsync(/** @type {any} */ (run.result));
};

/** Each record's `[item_id, skipped]`, and `after` when it has one. */
const picks = async (/** @type {any} */ ctx, /** @type {string[]} */ argv = []) =>
  (await records(ctx, argv)).map((r) => ('after' in r ? [r.item_id, r.skipped, r.after] : [r.item_id, r.skipped]));

test('bl-next next gives the skipped units, then the first unit with no reason; each record is a list record with skipped', async () => {
  const ctx = await backlog(stories(5));
  await setGraph(ctx, 'dependency', { 'S-3': { done: [{ 'S-4': NOT_DONE }] } });
  await setGraph(ctx, 'rank', ['S-3', 'S-1', 'S-2']);
  const all = await records(ctx);
  assert.deepEqual(
    all.map((r) => [r.item_id, r.rank, r.skipped]),
    [
      ['S-3', 1, 'waits for: S-4'],
      ['S-1', 2, null],
    ],
  );
  for (const record of all) assert.deepEqual(checkValue(OPS.next.schema, record), [], record.item_id);
  assert.ok(all.every((record) => Array.isArray(record.gates) && !('after' in record)));
});

/** Two open features, then `specs`: in this backlog a story below a feature is in its unit. */
const withFeatures = (/** @type {Array<{ type: string, state: Record<string, unknown> }>} */ specs) => [
  { type: 'feature', state: OPEN },
  { type: 'feature', state: OPEN },
  ...specs,
];

/** A copy of its own of the backlog of `backlog` with two features and six stories, built once. */
const sixInUnits = copies(() => backlog(withFeatures(stories(6))));

/** A copy of its own of the backlog of `backlog` with two stories, built once. */
const twoStories = copies(() => backlog(stories(2)));

/** A copy of its own of `twoStories()` with the rank S-1, S-2, which the file builds once. */
const twoRanked = copies(async () => {
  const ctx = await twoStories();
  await setGraph(ctx, 'rank', ['S-1', 'S-2']);
  return ctx;
});

test('bl-next next skips a ranked unit with waits for: its blockers once each in entry order, and never gives the blockers', async () => {
  const ctx = await sixInUnits();
  await setGraph(ctx, 'containment', { 'S-1': { unit: 'F-1' }, 'S-2': { unit: 'F-2' } });
  // F-1 waits for S-4 and S-3 under two statuses, and S-1 below it for S-2, an item of F-2's unit.
  await setGraph(ctx, 'dependency', {
    'F-1': { done: [{ 'S-4': NOT_DONE }, { 'S-3': NOT_DONE }], in_progress: [{ 'S-4': NOT_DONE }] },
    'S-1': { done: [{ 'S-2': NOT_DONE }] },
  });
  await setGraph(ctx, 'rank', ['F-1', 'S-5']);
  assert.deepEqual(await picks(ctx), [
    ['F-1', 'waits for: S-3, S-4, F-2'],
    ['S-5', null],
  ]);
});

test('bl-next next: an entry inside the unit or naming it, and an unmet entry on a closed unit or no unit, skip nothing', async () => {
  const ctx = await backlog(
    withFeatures([...stories(2), { type: 'story', state: DONE }, { type: 'task', state: OPEN }]),
  );
  await setGraph(ctx, 'containment', { 'S-1': { unit: 'F-1' }, 'S-2': { unit: 'F-1' } });
  // F-1 waits for itself, for the closed S-3 and for the task T-1, which is no unit; S-1 below
  // F-1 waits for S-2, in F-1's unit, and for F-1.
  await setGraph(ctx, 'dependency', {
    'F-1': { done: [{ 'F-1': 'false' }, { 'S-3': 'false' }, { 'T-1': NOT_DONE }] },
    'S-1': { done: [{ 'S-2': NOT_DONE }, { 'F-1': NOT_DONE }] },
  });
  await setGraph(ctx, 'rank', ['F-1', 'F-2']);
  assert.deepEqual(await picks(ctx), [['F-1', null]]);
});

test('bl-next next skips a unit that a live process holds, with held: <run state>, and picks an interrupted unit', async () => {
  const ctx = await backlog([
    { type: 'story', state: { status: 'in_progress', run: 'active: implement', host: 'another-host' } },
    { type: 'story', state: { status: 'in_progress', run: 'active: implement', host: hostname() } },
    { type: 'story', state: { status: 'implemented', run: 'gated: done', held: { box: 'close', outcome: 'success' } } },
    { type: 'story', state: { status: 'in_review', run: 'gated before: deliver/self_check/test_unit' } },
    { type: 'story', state: { status: 'in_progress', run: 'waiting: wait_implement' } },
    { type: 'story', state: { status: 'in_progress', run: 'active: implement', host: hostname() } },
  ]);
  await setGraph(ctx, 'rank', ['S-1', 'S-2', 'S-3', 'S-4', 'S-5', 'S-6']);
  const locks = ['S-2', 'S-3', 'S-4', 'S-5'].map((id) => holdLock(itemLockPath(ctx.backlogDir, id)));
  try {
    assert.deepEqual(await picks(ctx), [
      ['S-1', 'held: active: implement'],
      ['S-2', 'held: active: implement'],
      ['S-3', 'held: gated: done'],
      ['S-4', 'held: gated before: deliver/self_check/test_unit'],
      ['S-5', 'held: waiting: wait_implement'],
      ['S-6', null],
    ]);
    const [, , , , , answer] = await records(ctx);
    assert.equal(answer.run, 'interrupted: implement');
  } finally {
    for (const lock of locks) lock.release();
  }
  // With no lock holder, a gated unit is not held.
  assert.deepEqual(await picks(ctx), [
    ['S-1', 'held: active: implement'],
    ['S-2', null],
  ]);
});

test('bl-next next gives the open units that the rank chain does not hold after the ranked ones, by id_prefix then id_number', async () => {
  const ctx = await backlog([...stories(11), { type: 'feature', state: OPEN }, { type: 'story', state: DONE }]);
  const waits = { done: [{ 'S-11': NOT_DONE }] };
  await setGraph(ctx, 'dependency', Object.fromEntries(['S-1', 'S-2', 'S-3', 'F-1'].map((id) => [id, waits])));
  await setGraph(ctx, 'rank', ['S-12', 'S-3']);
  assert.deepEqual(await picks(ctx), [
    ['S-3', 'waits for: S-11'],
    ['F-1', 'waits for: S-11'],
    ['S-1', 'waits for: S-11'],
    ['S-2', 'waits for: S-11'],
    ['S-4', null],
  ]);
});

test('bl-next next --after goes through the units that waited for the item or an item below it; the answer has after', async () => {
  const ctx = await sixInUnits();
  await setGraph(ctx, 'containment', { 'S-1': { unit: 'F-1' }, 'S-6': { unit: 'F-1' } });
  // S-2 waits for F-1, S-3 for S-1 below F-1, S-6 (in F-1's own unit) for F-1; S-4 waits for F-1
  // with an entry that is true; S-5 and F-2 have no edge.
  await setGraph(ctx, 'dependency', {
    'S-2': { done: [{ 'F-1': NOT_DONE }] },
    'S-3': { done: [{ 'S-1': NOT_DONE }] },
    'S-4': { done: [{ 'F-1': 'true' }] },
    'S-6': { done: [{ 'F-1': NOT_DONE }] },
  });
  await setGraph(ctx, 'rank', ['S-5', 'S-3', 'F-1', 'S-4', 'S-2']);
  assert.deepEqual(await picks(ctx, ['--after', 'F-1']), [
    ['S-3', 'waits for: F-1'],
    ['S-4', null, 'F-1'],
  ]);
  assert.deepEqual(await picks(ctx, ['--after', 'f-1']), await picks(ctx, ['--after', 'F-1']));
  await assert.rejects(records(ctx, ['--after', 'F-99']), { message: 'there is no item F-99 in the backlog' });
});

test('bl-next next --after an item that is no work unit goes through the units that wait for it', async () => {
  const ctx = await backlog([...stories(2), { type: 'task', state: OPEN }]);
  await setGraph(ctx, 'dependency', { 'S-1': { done: [{ 'T-1': NOT_DONE }] }, 'S-2': { done: [{ 'T-1': 'true' }] } });
  assert.deepEqual(await picks(ctx, ['--after', 'T-1']), [['S-1', null, 'T-1']]);
});

test('bl-next next with no answer gives only the skipped units, and with no candidate no record', async () => {
  const ctx = await backlog(stories(3));
  await setGraph(ctx, 'dependency', { 'S-2': { done: [{ 'S-1': NOT_DONE }] }, 'S-3': { done: [{ 'S-1': NOT_DONE }] } });
  assert.deepEqual(await picks(ctx, ['--after', 'S-1']), [
    ['S-2', 'waits for: S-1'],
    ['S-3', 'waits for: S-1'],
  ]);
  assert.deepEqual(await records(ctx, ['--after', 'S-3']), []);
});

test("bl-next next reads each type's dir once, with and without --after", async (t) => {
  const ctx = await backlog([...withFeatures(stories(6)), { type: 'task', state: OPEN }]);
  await setGraph(ctx, 'containment', { 'S-1': { unit: 'F-1' }, 'T-1': { parent: 'S-2' } });
  await setGraph(ctx, 'dependency', {
    'S-3': { done: [{ 'S-1': NOT_DONE }] },
    'T-1': { done: [{ 'F-1': NOT_DONE }] },
  });
  await setGraph(ctx, 'rank', ['S-3', 'S-2', 'F-1']);
  const dirReads = typeDirReads(t, ctx);
  const dirs = typeDirs(ctx);
  assert.deepEqual(await picks(ctx), [
    ['S-3', 'waits for: F-1'],
    ['S-2', 'waits for: F-1'],
    ['F-1', null],
  ]);
  assert.deepEqual(dirReads(), dirs);
  // T-1 is of no work type: its entry lifts to S-2, the work unit above it.
  assert.deepEqual(await picks(ctx, ['--after', 'F-1']), [
    ['S-3', 'waits for: F-1'],
    ['S-2', 'waits for: F-1'],
  ]);
  assert.deepEqual(dirReads(), dirs, '--after');
});

test('bl-next next, to find the open units, builds no record of a closed item or of an item that is no work unit', async () => {
  const ctx = await backlog([...stories(2), { type: 'story', state: DONE }, { type: 'task', state: OPEN }]);
  await setGraph(ctx, 'rank', ['S-2', 'S-1']);
  // An attributes.json that does not parse makes every build of the record fail: of the closed S-3 and of the task T-1.
  for (const id of ['S-3', 'T-1']) writeFileSync(join(ctx.backlogDir, itemDir(ctx, id).path, ATTRIBUTES), '{');
  assert.deepEqual(await picks(ctx), [['S-2', null]]);
  // An open unit's record is still built.
  writeFileSync(join(ctx.backlogDir, itemDir(ctx, 'S-1').path, ATTRIBUTES), '{');
  await assert.rejects(picks(ctx), { message: /^stories\/[^/]+\/attributes\.json: json/ });
});

test('bl-next next gives no unit that another session closes between the check of the open units and the build of its record', async (t) => {
  const ctx = await twoRanked();
  // The check reads S-1's state.json as open. Then the file is as the store write of a close leaves it.
  const state = join(ctx.backlogDir, itemDir(ctx, 'S-1').path, STATE);
  afterFirstRead(t, state, () => writeFileSync(state, `${JSON.stringify(DONE)}\n`));
  assert.deepEqual(await picks(ctx), [['S-2', null]]);
});

test('bl-next next gives the read error of a graph file that it needs, after the check of the --after id', async () => {
  const ctx = await twoStories();
  // A directory in the place of the rank graph's file: no read of it succeeds.
  mkdirSync(join(ctx.backlogDir, graph(ctx, 'rank').path), { recursive: true });
  await assert.rejects(picks(ctx), { code: 'EISDIR' });
  await assert.rejects(picks(ctx, ['--after', 'S-99']), { message: 'there is no item S-99 in the backlog' });
});

test('bl-next next gives the error of an --after text that is no item id with no wait for the backlog lock, while another process holds it', async () => {
  const ctx = await twoStories();
  const lock = holdLock(join(ctx.backlogDir, LOCK_FILE));
  try {
    await assert.rejects(picks(ctx, ['--after', 'nonsense']), {
      message: 'not an item id: "nonsense" starts with no known prefix',
    });
  } finally {
    lock.release();
  }
});

test('bl-next next gives no error for an item that another session creates after it read the directories', async () => {
  const ctx = await twoRanked();
  // A listing view, as `bl next` has made it when the store write of another session lands.
  const view = await listingView(ctx);
  // That write creates S-3 and a dependency entry of the candidate S-1 that names it.
  await storeWrite(ctx, { message: 'new: late' }, (w) =>
    addDependency(ctx, w, 'S-1', 'done', w.create('story', 'late', { state: OPEN, by: 'operator' }), NOT_DONE),
  );
  assert.deepEqual(await picks(view), [['S-1', null]]);
  assert.deepEqual(await picks(ctx), [
    ['S-1', 'waits for: S-3'],
    ['S-2', null],
  ]);
});

// ---------------------------------------------------------------------------
// bl-next as a process: a next line and a fixture template view
// ---------------------------------------------------------------------------

const VIEWS = `next:
  records_template: "{{#records}}{{#skipped}}{{rank}}. {{item_id}}  {{title}}  skipped: {{skipped}}\\n{{/skipped}}{{^skipped}}Next: {{item_id}}  {{title}}\\n{{/skipped}}{{/records}}"
`;

test('bl-next next prints each skipped unit with its reason, then Next: <id>  <title>', async () => {
  const ctx = utopBacklog({
    commands: 'next: { op: next, help: the next unit }\n',
    files: { 'config/views.yaml': VIEWS },
  });
  await createItems(ctx, stories(3));
  await setGraph(ctx, 'dependency', { 'S-2': { done: [{ 'S-1': NOT_DONE }] } });
  await setGraph(ctx, 'order', ['S-2', 'S-3']);
  const { status, stdout, stderr } = await blNext(ctx, ['next']);
  assert.deepEqual([status, stdout, stderr], [0, '1. S-2  story 2  skipped: waits for: S-1\nNext: S-3  story 3\n', '']);
});
