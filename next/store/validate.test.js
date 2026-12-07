/**
 * The passes of `bl-validate` (F-145, "One check, three callers"): `itemFindings`,
 * `graphFindings` and `backlogFindings` on a backlog that store writes made and that hand edits
 * then broke.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { createItems, engineBacklog, setGraph, withItemDefinition } from '../test/helpers/engine-backlog.js';
import { itemDir } from './items.js';
import { backlogFindings, graphFindings, itemFindings } from './validate.js';
import { storeWrite } from './write.js';

/**
 * A backlog that passes every check: the features F-1 (open) and F-2 (closed), the stories S-1
 * and S-2, S-1 in F-1, and S-3, whose `created` entry names S-2.
 */
async function backlog() {
  const ctx = engineBacklog();
  await createItems(ctx, [
    { type: 'feature', state: { status: 'in_progress', run: 'idle' } },
    { type: 'feature', state: { status: 'done', run: 'idle' } },
    { type: 'story', state: { status: 'draft', run: 'idle' } },
    { type: 'story', state: { status: 'draft', run: 'idle' } },
  ]);
  await storeWrite(ctx, { message: 'chore: S-3' }, (w) =>
    w.create('story', 'three', { state: { status: 'draft', run: 'idle' }, by: 'operator', items: { found_by: 'S-2' } }),
  );
  await setGraph(ctx, 'containment', { 'S-1': { unit: 'F-1' } });
  return ctx;
}

/** Write `text` to the backlog file `path` by hand, as a direct edit does. */
const edit = (ctx, path, text) => writeFileSync(join(ctx.backlogDir, path), text);

/**
 * The hand edits of the tests below: S-1's `attributes.json` holds a key its type does not
 * declare, S-2's directory is gone (S-3's log names it), and the containment file puts S-3 in
 * the closed F-2 and holds an entry for S-9, which is no item.
 */
function breakBacklog(ctx) {
  edit(ctx, `${itemDir(ctx, 'S-1').path}/attributes.json`, '{ "bogus": true }\n');
  rmSync(join(ctx.backlogDir, itemDir(ctx, 'S-2').path), { recursive: true });
  edit(
    ctx,
    'graphs/containment.json',
    JSON.stringify({ 'S-1': { unit: 'F-1' }, 'S-3': { unit: 'F-2' }, 'S-9': { unit: 'F-1' } }),
  );
}

/** Each finding as `[item, file, rule]`. */
const brief = (findings) => findings.map(({ item, file, rule }) => [item, file, rule]);

test('a backlog that passes every check has no finding in any pass', async () => {
  const ctx = await backlog();
  assert.deepEqual(backlogFindings(ctx), []);
  assert.deepEqual(graphFindings(ctx), []);
  assert.deepEqual(itemFindings(ctx, ['F-1', 'F-2', 'S-1', 'S-2', 'S-3']), []);
});

test('backlogFindings gives one finding for a broken item file, a log line that names a deleted item, an untouched graph entry and an open child of a closed parent', async () => {
  const ctx = await backlog();
  breakBacklog(ctx);
  assert.deepEqual(brief(backlogFindings(ctx)), [
    ['S-1', 'attributes.json', 'additionalProperties'],
    ['S-3', 'log.jsonl', 'no-item'],
    ['S-9', 'graphs/containment.json', 'no-item'],
    ['S-3', 'graphs/containment.json', 'closed-parent'],
  ]);
});

test('itemFindings gives only the findings of the named items and of their graph entries', async () => {
  const ctx = await backlog();
  breakBacklog(ctx);
  assert.deepEqual(brief(itemFindings(ctx, ['S-1'])), [['S-1', 'attributes.json', 'additionalProperties']]);
  assert.deepEqual(brief(itemFindings(ctx, ['s3'])), [
    ['S-3', 'log.jsonl', 'no-item'],
    ['S-3', 'graphs/containment.json', 'closed-parent'],
  ]);
  // The closed parent's side of the same edge, under the parent's id.
  assert.deepEqual(brief(itemFindings(ctx, ['F-2'])), [['F-2', 'graphs/containment.json', 'closed-parent']]);
  assert.deepEqual(itemFindings(ctx, ['F-1']), []);
});

test('itemFindings checks an item that two ids name once, and gives one no-item for an id named twice', async () => {
  const ctx = await backlog();
  breakBacklog(ctx);
  assert.deepEqual(brief(itemFindings(ctx, ['S-3', 's3', 'S-7', 'S-7'])), [
    ['S-7', 'stories', 'no-item'],
    ['S-3', 'log.jsonl', 'no-item'],
    ['S-3', 'graphs/containment.json', 'closed-parent'],
  ]);
});

test('itemFindings gives no-item for an id that names no item, and for a text that is no id', async () => {
  const ctx = await backlog();
  assert.deepEqual(itemFindings(ctx, ['S-9', 'X-1']), [
    { item: 'S-9', file: 'stories', rule: 'no-item', message: 'there is no item S-9 in the backlog' },
    {
      item: 'X-1',
      file: 'backlog.yaml',
      rule: 'no-item',
      message: 'not an item id: "X-1" starts with no known prefix',
    },
  ]);
});

test('graphFindings gives each fault of the graph configuration as a graphs finding of backlog.yaml', async () => {
  const ctx = withItemDefinition(await backlog(), 'story', (definition) => ({
    ...definition,
    parents: [{ name: 'unit', types: ['epic'], min: 0, max: 1 }],
  }));
  assert.deepEqual(graphFindings(ctx), [
    {
      item: null,
      file: 'backlog.yaml',
      rule: 'graphs',
      message: 'the slot unit of the type story names the type epic, which id_prefixes does not give',
    },
  ]);
});

test('graphFindings gives a schema finding for a graph file that is not JSON, and checks the other graphs', async () => {
  const ctx = await backlog();
  edit(ctx, 'graphs/containment.json', '{ not json');
  edit(ctx, 'graphs/dependency.json', JSON.stringify({ 'S-1': { done: [{ 'S-9': 'true' }] } }));
  assert.deepEqual(brief(graphFindings(ctx)), [
    [null, 'graphs/containment.json', 'schema'],
    ['S-1', 'graphs/dependency.json', 'no-item'],
  ]);
});
