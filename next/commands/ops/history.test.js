/**
 * The history op (F-151 D3): one record per item, in the order given, with its log and, with
 * `--commits`, its commits from the history reader, through `dispatch` on a fixture backlog.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { itemCommits, itemLogs } from '../../store/history.js';
import { existingItem } from '../../store/items.js';
import { storeWrite } from '../../store/write.js';
import { createItems, engineBacklog } from '../../test/helpers/engine-backlog.js';
import { commitFile } from '../../test/helpers/git.js';
import { dispatch } from '../dispatch.js';
import { OPS } from './index.js';

const COMMANDS = { 'config/commands.yaml': "history: { op: history, help: Show an item's history }\n" };

/** A backlog with the stories S-1 and S-2; S-2 has a force entry in its log after created. */
async function backlog() {
  const ctx = engineBacklog({}, undefined, undefined, COMMANDS);
  await createItems(ctx, [
    { type: 'story', state: { status: 'draft', run: 'idle' } },
    { type: 'story', state: { status: 'refined', run: 'idle' } },
  ]);
  await storeWrite(ctx, { message: 'chore: force' }, (w) => {
    w.state('S-2', { status: 'done', run: 'idle' });
    w.log('S-2', {
      at: '2026-03-01T00:00:00Z',
      event: 'force',
      path: '/status',
      to: 'done',
      status: 'done',
      by: 'operator',
      note: 'n',
    });
  });
  return ctx;
}

/** The records of `bl-next history <argv>` on `ctx`. */
async function history(ctx, /** @type {string[]} */ argv) {
  const run = /** @type {import('../dispatch.js').Run} */ (await dispatch(['history', ...argv], { ...ctx, ops: OPS }));
  return Array.fromAsync(/** @type {any} */ (run.result));
}

test('bl-next history <id> gives one record with the item log in file order and no commits key', async () => {
  const ctx = await backlog();
  const records = await history(ctx, ['S-2']);
  assert.deepEqual(records, [{ item_id: 'S-2', log: itemLogs(ctx, [existingItem(ctx, 'S-2')]).get('S-2') }]);
  assert.deepEqual(
    records[0].log.map(({ event }) => event),
    ['created', 'force'],
  );
});

test("bl-next history <id> --commits adds the reader's commit entries for the item", async () => {
  const ctx = await backlog();
  const [record] = await history(ctx, ['S-2', '--commits']);
  assert.deepEqual(record.commits, itemCommits(ctx, [existingItem(ctx, 'S-2')]).get('S-2'));
  assert.deepEqual(
    record.commits.map(({ status }) => status),
    ['refined', 'done'],
  );
});

test('bl-next history <a> <b> gives two records in the order given', async () => {
  const ctx = await backlog();
  const records = await history(ctx, ['S-2', 'S-1']);
  assert.deepEqual(
    records.map(({ item_id }) => item_id),
    ['S-2', 'S-1'],
  );
});

test('bl-next history --commits with a committed state.json that has no status is an error that names it', async () => {
  const ctx = await backlog();
  const path = `${existingItem(ctx, 'S-1').path}/state.json`;
  const state = readFileSync(join(ctx.backlogDir, path), 'utf8');
  commitFile(ctx.backlogDir, path, '{ "run": "idle" }\n', 'docs: no status, by hand');
  commitFile(ctx.backlogDir, path, state, 'docs: the status back, by hand');
  await assert.rejects(history(ctx, ['S-1', '--commits']), { message: /:stories\/S1-[^/]+\/state\.json: required/ });
});

test('bl-next history with an id that names no item is an error that names it', async () => {
  const ctx = await backlog();
  await assert.rejects(history(ctx, ['S-1', 'S-9']), { message: 'there is no item S-9 in the backlog' });
});
