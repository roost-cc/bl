/**
 * The passes of `bl-validate`: `itemFindings`, `graphFindings`, `backlogFindings` and the check
 * before work (`workFindings`) on a backlog that store writes made and that hand edits then broke.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import {
  copies,
  createItems,
  engineBacklog,
  setGraph,
  WITH_RANK,
  withItemDefinition,
} from '../test/helpers/engine-backlog.js';
import { listingView } from './graphs.js';
import { itemDir } from './items.js';
import { appendLine, LOG } from './jsonl.js';
import { backlogFindings, graphFindings, itemFindings, listing, refuseWork, workFindings } from './validate.js';
import { StoreCheckError, storeWrite } from './write.js';

/**
 * A backlog that passes every check: the features F-1 (open) and F-2 (closed), the stories S-1
 * and S-2, S-1 in F-1, and S-3, whose `created` entry names S-2. It has a rank graph `rank`. Each
 * call gives a copy of its own of the backlog, which the file builds once.
 */
const backlog = copies(async () => {
  const ctx = engineBacklog({}, WITH_RANK);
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
});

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

test("a pass takes the second directories of an id from the one read of each type's dir, and searches for none itself", async () => {
  const ctx = await backlog();
  const view = await listingView(ctx);
  assert.deepEqual(listing(view).findings, []);
  // The view's read of the stories' dir, with an answer that only this read holds: a pass that
  // searched the directories again would not give it.
  const read = /** @type {any} */ (view).listings.get('story')();
  const twice = [{ item: read.items[0], message: 'from the one read' }];
  const marked = { ...view, listings: new Map([...view.listings, ['story', () => ({ ...read, twice })]]) };
  assert.deepEqual(listing(marked).findings, [
    { item: 'S-1', file: read.items[0].path, rule: 'duplicate', message: 'from the one read' },
  ]);
  // A lookup throws the first one of the same read.
  assert.throws(() => itemDir(marked, 'S-1'), { message: 'from the one read' });
});

test('backlogFindings gives one finding for a broken item file, an untouched graph entry and an open child of a closed parent, and none for a log line that names a deleted item', async () => {
  const ctx = await backlog();
  breakBacklog(ctx);
  assert.deepEqual(brief(backlogFindings(ctx)), [
    ['S-1', 'attributes.json', 'additionalProperties'],
    ['S-9', 'graphs/containment.json', 'no-item'],
    ['S-3', 'graphs/containment.json', 'closed-parent'],
  ]);
});

test('a pass reports each definition fault of an open item, also one its last edit did not add, and none of a closed item', async () => {
  const ctx = await backlog();
  // The open F-1 and the closed F-2 hold a key their type does not declare, and the open S-1 held
  // it before its last edit, which the check of an edit does not refuse.
  for (const id of ['F-1', 'F-2', 'S-1']) edit(ctx, `${itemDir(ctx, id).path}/attributes.json`, '{ "bogus": true }\n');
  await storeWrite({ ...ctx, edit: true }, { message: 'm' }, (w) => w.attributes('S-1', { bogus: false }));
  const expected = [
    ['F-1', 'attributes.json', 'additionalProperties'],
    ['S-1', 'attributes.json', 'additionalProperties'],
  ];
  assert.deepEqual(brief(backlogFindings(ctx)), expected);
  assert.deepEqual(brief(itemFindings(ctx, ['F-1', 'F-2', 'S-1'])), expected);
});

test('itemFindings reports a slot that the type does not give in the graph entry of an open item, and not in the entry of a closed one', async () => {
  const ctx = await backlog();
  const state = `${itemDir(ctx, 'S-2').path}/state.json`;
  edit(ctx, state, readFileSync(join(ctx.backlogDir, state), 'utf8').replace('"draft"', '"done"'));
  // The slot `old`, as a rename of the slot `unit` would leave the entries.
  edit(ctx, 'graphs/containment.json', JSON.stringify({ 'S-1': { old: 'F-1' }, 'S-2': { old: 'F-1' } }));
  assert.deepEqual(brief(itemFindings(ctx, ['S-1'])), [['S-1', 'graphs/containment.json', 'slot']]);
  assert.deepEqual(itemFindings(ctx, ['S-2']), []);
});

test('a log line that names an item that does not exist is no finding of a pass', async () => {
  const ctx = await backlog();
  // S-3's `created` entry names S-2, which is deleted. A hand edit adds a line that names S-9,
  // which never was an item, and Q-1, which is no id.
  rmSync(join(ctx.backlogDir, itemDir(ctx, 'S-2').path), { recursive: true });
  const log = `${itemDir(ctx, 'S-3').path}/${LOG}`;
  const line = {
    at: '2026-12-09T10:00:00Z',
    event: 'created',
    by: 'operator',
    items: { found_by: 'S-9', other: 'Q-1' },
  };
  const append = (entry) => edit(ctx, log, appendLine(readFileSync(join(ctx.backlogDir, log), 'utf8'), entry));
  append(line);
  assert.deepEqual(backlogFindings(ctx), []);
  assert.deepEqual(itemFindings(ctx, ['S-3']), []);
  // A line that fails the log entry's schema is still a finding.
  append({ ...line, by: undefined });
  assert.deepEqual(brief(itemFindings(ctx, ['S-3'])), [['S-3', 'log.jsonl', 'required']]);
});

test('workFindings gives the faults of the named items and, when asked, of each open item below them, and none of a closed item below them', async () => {
  const ctx = await backlog();
  // The closed S-2 is in F-1 too, with a log line that fails its schema: a fault of no definition rule.
  await setGraph(ctx, 'containment', { 'S-1': { unit: 'F-1' }, 'S-2': { unit: 'F-1' } });
  const state = `${itemDir(ctx, 'S-2').path}/state.json`;
  edit(ctx, state, readFileSync(join(ctx.backlogDir, state), 'utf8').replace('"draft"', '"done"'));
  const log = `${itemDir(ctx, 'S-2').path}/${LOG}`;
  edit(ctx, log, appendLine(readFileSync(join(ctx.backlogDir, log), 'utf8'), { at: '2026-12-09T10:00:00Z' }));
  assert.deepEqual(brief(itemFindings(ctx, ['S-2'])), [['S-2', 'log.jsonl', 'required']]);
  assert.deepEqual(workFindings(ctx, ['F-1'], true), []);
  assert.doesNotThrow(() => refuseWork(ctx, ['F-1'], 'lead:', true));
  // The open S-1 under F-1 gets a fault.
  edit(ctx, `${itemDir(ctx, 'S-1').path}/attributes.json`, '{ "bogus": true }\n');
  const fault = [['S-1', 'attributes.json', 'additionalProperties']];
  assert.deepEqual(workFindings(ctx, ['F-1'], false), []);
  assert.deepEqual(brief(workFindings(ctx, ['F-1'], true)), fault);
  assert.deepEqual(brief(workFindings(ctx, ['S-1'], false)), fault);
  assert.throws(
    () => refuseWork(ctx, ['F-1'], 'lead:', true),
    (error) =>
      error instanceof StoreCheckError &&
      error.message.startsWith('lead:\n  S-1 attributes.json') &&
      brief(error.findings).length === 1,
  );
  assert.doesNotThrow(() => refuseWork(ctx, ['F-1'], 'lead:'));
});

test('workFindings depends only on the named items, the open items below them and their graph entries: a fault elsewhere in the containment graph is no error', async () => {
  const ctx = await backlog();
  // A cycle between S-2 and S-3, which are not below F-1: bl-validate F-1 gives nothing for it.
  edit(
    ctx,
    'graphs/containment.json',
    JSON.stringify({ 'S-1': { unit: 'F-1' }, 'S-2': { unit: 'S-3' }, 'S-3': { unit: 'S-2' } }),
  );
  assert.deepEqual(itemFindings(ctx, ['F-1']), []);
  assert.deepEqual(workFindings(ctx, ['F-1'], true), []);
  assert.doesNotThrow(() => refuseWork(ctx, ['F-1'], 'lead:', true));
  // An entry of a second shape, and a file that is not JSON: each is the finding that
  // bl-validate F-1 gives, and refuseWork throws it with the lead line.
  for (const text of [JSON.stringify({ 'S-1': 'F-1' }), '{ not json']) {
    edit(ctx, 'graphs/containment.json', text);
    const expected = itemFindings(ctx, ['F-1']);
    assert.equal(expected.length, 1);
    assert.deepEqual(workFindings(ctx, ['F-1'], true), expected);
    assert.throws(
      () => refuseWork(ctx, ['F-1'], 'lead:', true),
      (error) => error instanceof StoreCheckError && error.message.startsWith('lead:\n'),
    );
  }
});

test('workFindings gives the no-item finding of a child below the named item once, as bl-validate gives it', async () => {
  const ctx = await backlog();
  edit(ctx, 'graphs/containment.json', JSON.stringify({ 'S-1': { unit: 'F-1' }, 'S-9': { unit: 'F-1' } }));
  const expected = [['S-9', 'graphs/containment.json', 'no-item']];
  assert.deepEqual(brief(itemFindings(ctx, ['F-1'])), expected);
  assert.deepEqual(brief(workFindings(ctx, ['F-1'], true)), expected);
});

test('itemFindings gives only the findings of the named items and of their graph entries', async () => {
  const ctx = await backlog();
  breakBacklog(ctx);
  assert.deepEqual(brief(itemFindings(ctx, ['S-1'])), [['S-1', 'attributes.json', 'additionalProperties']]);
  assert.deepEqual(brief(itemFindings(ctx, ['s3'])), [['S-3', 'graphs/containment.json', 'closed-parent']]);
  // The closed parent takes part in the same edge, which the whole run gives under the child's id.
  assert.deepEqual(brief(itemFindings(ctx, ['F-2'])), [['S-3', 'graphs/containment.json', 'closed-parent']]);
  // S-9's entry, which names no item, names F-1.
  assert.deepEqual(brief(itemFindings(ctx, ['F-1'])), [['S-9', 'graphs/containment.json', 'no-item']]);
});

test('itemFindings reports the cycle, the repeat and the incoming edges of a named item', async () => {
  const ctx = await backlog();
  const cases = [
    {
      what: 'a dependency cycle whose fault is under another key',
      files: {
        'graphs/dependency.json': {
          'S-1': { done: [{ 'S-2': 'true' }] },
          'S-2': { done: [{ 'S-3': 'true' }] },
          'S-3': { done: [{ 'S-1': 'true' }] },
        },
      },
      id: 'S-3',
      want: [['S-1', 'graphs/dependency.json', 'cycle']],
    },
    {
      what: 'a containment cycle',
      files: { 'graphs/containment.json': { 'S-1': { unit: 'F-1' }, 'S-2': { unit: 'S-3' }, 'S-3': { unit: 'S-2' } } },
      id: 'S-3',
      want: [
        ['S-2', 'graphs/containment.json', 'cycle'],
        ['S-2', 'graphs/containment.json', 'parent-type'],
        ['S-3', 'graphs/containment.json', 'parent-type'],
      ],
    },
    {
      what: 'a rank repeat',
      files: { 'graphs/rank.json': ['F-1', 'F-1'] },
      id: 'F-1',
      want: [['F-1', 'graphs/rank.json', 'repeat']],
    },
    {
      what: "another item's dependency entry that names it",
      files: { 'graphs/dependency.json': { 'S-2': { done: [{ 'S-1': '(((' }] } } },
      id: 'S-1',
      want: [['S-2', 'graphs/dependency.json', 'cel']],
    },
    {
      what: "a child's entry that names it",
      files: { 'graphs/containment.json': { 'S-1': { nosuchslot: 'F-1' } } },
      id: 'F-1',
      want: [['S-1', 'graphs/containment.json', 'slot']],
    },
  ];
  const clean = {
    'graphs/containment.json': { 'S-1': { unit: 'F-1' } },
    'graphs/dependency.json': {},
    'graphs/rank.json': [],
  };
  for (const { what, files, id, want } of cases) {
    for (const [path, value] of Object.entries({ ...clean, ...files })) edit(ctx, path, JSON.stringify(value));
    // The whole run gives the same findings, and the named run gives them too.
    assert.deepEqual(brief(backlogFindings(ctx)), want, what);
    assert.deepEqual(brief(itemFindings(ctx, [id])), want, what);
  }
});

test("bl-validate <id> and item_valid() fail when another entry of an item's graph fails its schema", async () => {
  // Each case: a hand edit that hides S-1's faults behind a fault under another key, and the
  // findings that the whole run and `itemFindings(ctx, ['S-1'])` give for it.
  const cases = [
    {
      what: 'S-1 in the closed F-2, and an entry of S-2 that fails the schema',
      files: { 'graphs/containment.json': { 'S-1': { unit: 'F-2' }, 'S-2': 5 } },
      want: [['S-2', 'graphs/containment.json', 'schema']],
    },
    {
      what: 'a dependency cycle through S-1, and an entry of F-1 that fails the schema',
      files: {
        'graphs/dependency.json': {
          'S-1': { done: [{ 'S-2': 'true' }] },
          'S-2': { done: [{ 'S-1': 'true' }] },
          'F-1': 5,
        },
      },
      want: [['F-1', 'graphs/dependency.json', 'schema']],
    },
    {
      what: 'a rank that repeats S-1 and holds an empty string',
      files: { 'graphs/rank.json': ['S-1', 'S-1', ''] },
      want: [['', 'graphs/rank.json', 'schema']],
    },
    {
      what: 'a rank that repeats S-1 and holds a number',
      files: { 'graphs/rank.json': ['S-1', 'S-1', 7] },
      want: [[null, 'graphs/rank.json', 'schema']],
    },
  ];
  const clean = {
    'graphs/containment.json': { 'S-1': { unit: 'F-1' } },
    'graphs/dependency.json': {},
    'graphs/rank.json': [],
  };
  const ctx = await backlog();
  for (const { what, files, want } of cases) {
    for (const [path, value] of Object.entries({ ...clean, ...files })) edit(ctx, path, JSON.stringify(value));
    assert.deepEqual(brief(backlogFindings(ctx)), want, what);
    // `item_valid()` is `itemFindings(ctx, [id]).length === 0`.
    assert.deepEqual(brief(itemFindings(ctx, ['S-1'])), want, what);
  }
  // A type's dir that cannot be listed is why an id of that type names no item.
  const listed = await backlog();
  rmSync(join(listed.backlogDir, 'features'), { recursive: true });
  edit(listed, 'features', 'x\n');
  assert.deepEqual(brief(itemFindings(listed, ['F-1'])), [
    ['F-1', 'features', 'no-item'],
    [null, 'features', 'read'],
  ]);
});

test('an unreadable graph file is one read finding and gives no slot-count finding', async () => {
  // Every story takes one parent; S-1 has one, and S-2 and S-3 get one below.
  const ctx = withItemDefinition(await backlog(), 'story', (definition) => ({
    ...definition,
    parents: [{ name: 'unit', types: ['feature'], min: 1, max: 1 }],
  }));
  const parents = { 'S-1': { unit: 'F-1' }, 'S-2': { unit: 'F-1' }, 'S-3': { unit: 'F-1' } };
  edit(ctx, 'graphs/containment.json', JSON.stringify(parents));
  assert.deepEqual(backlogFindings(ctx), []);
  rmSync(join(ctx.backlogDir, 'graphs/containment.json'));
  mkdirSync(join(ctx.backlogDir, 'graphs/containment.json'));
  const read = [[null, 'graphs/containment.json', 'read']];
  assert.deepEqual(brief(backlogFindings(ctx)), read);
  assert.deepEqual(brief(itemFindings(ctx, ['S-1'])), read);
  // An unreadable state.json is the item checks' read finding, and gives no status to a graph rule.
  rmSync(join(ctx.backlogDir, 'graphs/containment.json'), { recursive: true });
  edit(ctx, 'graphs/containment.json', JSON.stringify(parents));
  const state = `${itemDir(ctx, 'F-1').path}/state.json`;
  rmSync(join(ctx.backlogDir, state));
  mkdirSync(join(ctx.backlogDir, state));
  assert.deepEqual(brief(backlogFindings(ctx)), [['F-1', state, 'read']]);
});

test('a closed item under a closed parent is no finding of a pass: the rule on a new edge is a rule of a write', async () => {
  const ctx = await backlog();
  edit(ctx, `${itemDir(ctx, 'S-2').path}/state.json`, '{ "status": "done", "run": "idle" }\n');
  edit(ctx, 'graphs/containment.json', JSON.stringify({ 'S-1': { unit: 'F-1' }, 'S-2': { unit: 'F-2' } }));
  assert.deepEqual(backlogFindings(ctx), []);
  assert.deepEqual(itemFindings(ctx, ['S-2', 'F-2']), []);
});

test('itemFindings checks an item that two ids name once, and gives one no-item for an id named twice', async () => {
  const ctx = await backlog();
  breakBacklog(ctx);
  assert.deepEqual(brief(itemFindings(ctx, ['S-1', 's1', 'S-7', 'S-7'])), [
    ['S-7', 'stories', 'no-item'],
    ['S-1', 'attributes.json', 'additionalProperties'],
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
