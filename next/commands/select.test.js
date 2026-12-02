// The shared selection (F-151 D4): `list`'s own tests cover the filters through
// `bl-next list`; these cover the `gates` switch that `burnup` uses and the
// checks that come before any record is read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'fs';
import { join } from 'path';
import { itemDir } from '../store/items.js';
import { createItems, engineBacklog } from '../test/helpers/engine-backlog.js';
import { selectRecords } from './select.js';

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
