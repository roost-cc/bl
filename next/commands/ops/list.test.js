/**
 * The list op: candidates, records, the filters `--id`, `--type`, `--under`, `--all` and
 * `--grep`, the gates, `--where` and `--sort`, the default order and `--tree`, on
 * items of the uTop flow set; and the `--id` command lines `view`, `state`, `which` and `change`
 * and the `tree` line run as `bl-next` processes through their views.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { checkValue } from '../../config/check.js';
import { LOCK_FILE } from '../../lib/lock.js';
import { addDependency, attachEdge, graph, listingView } from '../../store/graphs.js';
import { ATTRIBUTES } from '../../store/item-json.js';
import { itemDir } from '../../store/items.js';
import { storeWrite } from '../../store/write.js';
import { typeDirReads, typeDirs } from '../../test/helpers/dir-reads.js';
import {
  copyBacklog,
  createItems,
  engineBacklog,
  setGraph,
  STORY_IN_TWO_FEATURES,
  WITH_RANK,
} from '../../test/helpers/engine-backlog.js';
import { git } from '../../test/helpers/git.js';
import { holdLock } from '../../test/helpers/hold-lock.js';
import { blNextOn as blNext, utopBacklog } from '../../test/helpers/utop-backlog.js';
import { dispatch } from '../dispatch.js';
import { OPS } from './index.js';

const OPEN = { status: 'draft', run: 'idle' };
const DONE = { status: 'done', run: 'idle' };

/**
 * A backlog with a `list` line and these items: F-1; S-1 to S-10, of which S-2 and S-4 are done;
 * T-1 under S-1, which is under F-1; and T-2, done. `backlogYaml` ends `backlog.yaml`, after its
 * graphs list.
 */
async function backlog(backlogYaml = 'repos: {}\n') {
  const ctx = engineBacklog({}, backlogYaml, undefined, {
    'config/commands.yaml': 'list: { op: list, help: list the items }\n',
  });
  const stories = Array.from({ length: 10 }, (_, i) => ({ type: 'story', state: i === 1 || i === 3 ? DONE : OPEN }));
  // Made out of id order, so the records' order is the op's.
  await createItems(ctx, [
    { type: 'task', state: OPEN },
    { type: 'task', state: DONE },
  ]);
  await createItems(ctx, stories);
  await createItems(ctx, [{ type: 'feature', state: OPEN }]);
  await setGraph(ctx, 'containment', { 'S-1': { unit: 'F-1' }, 'T-1': { parent: 'S-1' } });
  return ctx;
}

/** Run `bl-next list <argv>` through `dispatch`, and give the ids of its records. */
const ids = async (ctx, argv) => (await records(ctx, argv)).map((record) => record.item_id);

/** Run `bl-next list <argv>` through `dispatch`, and give its records. */
const records = async (ctx, argv) => {
  const run = /** @type {import('../dispatch.js').Run} */ (await dispatch(['list', ...argv], { ...ctx, ops: OPS }));
  return Array.fromAsync(/** @type {any} */ (run.result));
};

const STORIES = ['S-1', 'S-3', 'S-5', 'S-6', 'S-7', 'S-8', 'S-9', 'S-10'];

test('bl-next list gives one record per open item, each valid against the record schema, by id_prefix then id_number', async () => {
  const ctx = await backlog();
  const all = await records(ctx, []);
  assert.deepEqual(
    all.map((record) => record.item_id),
    ['F-1', ...STORIES, 'T-1'],
  );
  for (const record of all) assert.deepEqual(checkValue(OPS.list.schema, record), [], record.item_id);
  assert.ok(all.every((record) => record.closed === false));
});

test('bl-next list --id gives the named items, closed or not, each once; an unknown id names it', async () => {
  const ctx = await backlog();
  assert.deepEqual(await ids(ctx, ['--id', 'S-2', 'S-1', 's-2']), ['S-1', 'S-2']);
  await assert.rejects(ids(ctx, ['--id', 'S-1', 'S-99']), { message: 'there is no item S-99 in the backlog' });
});

test('bl-next list --all keeps closed items', async () => {
  const ctx = await backlog();
  assert.deepEqual(await ids(ctx, ['--all']), [
    'F-1',
    ...['S-1', 'S-2', 'S-3', 'S-4', 'S-5', 'S-6', 'S-7', 'S-8', 'S-9', 'S-10'],
    'T-1',
    'T-2',
  ]);
});

test('bl-next list --type, --under and --grep each select, and given together every one must match', async () => {
  const ctx = await backlog();
  assert.deepEqual(await ids(ctx, ['--type', 'story']), STORIES);
  assert.deepEqual(await ids(ctx, ['--type', 'task', 'feature']), ['F-1', 'T-1']);
  assert.deepEqual(await ids(ctx, ['--under', 'F-1']), ['S-1', 'T-1']);
  assert.deepEqual(await ids(ctx, ['--under', 'S-1']), ['T-1']);
  assert.deepEqual(await ids(ctx, ['--grep', '^# \\w+ 1$']), ['F-1', 'S-1', 'T-1']);
  assert.deepEqual(await ids(ctx, ['--under', 'F-1', '--type', 'story']), ['S-1']);
  assert.deepEqual(await ids(ctx, ['--under', 'F-1', '--grep', '^# task']), ['T-1']);
  assert.deepEqual(await ids(ctx, ['--type', 'story', '--grep', '^# task']), []);
  // --all and --id meet the other filters too.
  assert.deepEqual(await ids(ctx, ['--all', '--type', 'task']), ['T-1', 'T-2']);
  assert.deepEqual(await ids(ctx, ['--id', 'S-1', 'S-2', 'T-1', '--type', 'story']), ['S-1', 'S-2']);
});

test('one run of the list op checks --grep and --type once: the selection takes the checked values', async () => {
  const ctx = await backlog();
  // Each check reads its argument once: the regex is made from the text of `grep`, the types from `types.map`.
  const reads = { grep: 0, type: 0 };
  const grep = {
    toString: () => {
      reads.grep += 1;
      return '^# \\w+ 1$';
    },
  };
  const types = Object.assign(['story', 'task'], {
    map: (/** @type {any} */ fn) => {
      reads.type += 1;
      return ['story', 'task'].map(fn);
    },
  });
  const selected = await OPS.list.run({ grep, type: types, where: 'true', under: ['F-1'], id: ['S-1', 'T-1'] }, ctx);
  assert.deepEqual(
    selected.map((/** @type {any} */ record) => record.item_id),
    ['S-1', 'T-1'],
  );
  assert.deepEqual(reads, { grep: 1, type: 1 });
});

test('bl-next list --type with an unknown type lists the item types; --under an unknown id names it', async () => {
  const ctx = await backlog();
  await assert.rejects(ids(ctx, ['--type', 'story', 'epic']), {
    message: "'epic' is not an item type; the item types are feature, story, task",
  });
  await assert.rejects(ids(ctx, ['--under', 'F-9']), { message: 'there is no item F-9 in the backlog' });
});

// ---------------------------------------------------------------------------
// gates and --no-gate-check
// ---------------------------------------------------------------------------

/** A gated story's held arrow: close's success, which sets done from implemented. */
const GATED = { status: 'implemented', run: 'gated: done', held: { box: 'close', outcome: 'success' } };

/**
 * A backlog with a `list` line and these items: S-1 gated at done, with the open task T-1 under it
 * and a dependency entry on T-1; S-2 gated before a box of the self_check subflow, whose entry
 * gate fails; S-3 idle; and the step gate `stepGate` on that box.
 */
async function gatedBacklog(stepGate = 'true') {
  const gates = `step_gates:\n  self_check: ['false']\n  test_unit: ['${stepGate}']\n`;
  const ctx = engineBacklog({ 'gates.yaml': gates }, 'repos: {}\n', undefined, {
    'config/commands.yaml': 'list: { op: list, help: list the items }\n',
  });
  await createItems(ctx, [
    { type: 'story', state: GATED },
    { type: 'story', state: { status: 'in_review', run: 'gated before: deliver/self_check/test_unit' } },
    { type: 'story', state: OPEN },
    { type: 'task', state: OPEN },
  ]);
  await setGraph(ctx, 'containment', { 'T-1': { parent: 'S-1' } });
  await setGraph(ctx, 'dependency', { 'S-1': { done: [{ 'T-1': 'status == "done"' }] } });
  return ctx;
}

test("bl-next list gives a gated item the failing entries of its status gate, a dependency entry's included", async () => {
  const ctx = await gatedBacklog();
  const [gated] = await records(ctx, ['--id', 'S-1']);
  const gate = 'children("task").all(c, c.closed)';
  assert.deepEqual(gated.gates, [
    { entry: { condition: gate, class: 'expected' }, text: `${gate} (T-1)` },
    { entry: { item: 'T-1', expression: 'status == "done"' }, text: 'T-1: status == "done"' },
  ]);
  assert.deepEqual(checkValue(OPS.list.schema, gated), []);
});

test('bl-next list gives a gated before item the failing entries of its step gate with every entry gate', async () => {
  const ctx = await gatedBacklog('1 == 2');
  const [before] = await records(ctx, ['--id', 'S-2']);
  assert.deepEqual(before.gates, [
    { entry: 'false', text: 'false' },
    { entry: '1 == 2', text: '1 == 2' },
  ]);
  assert.deepEqual(checkValue(OPS.list.schema, before), []);
});

test('bl-next list gives every other record gates: [], and with --no-gate-check no record has gates', async () => {
  const ctx = await gatedBacklog();
  const all = await records(ctx, []);
  assert.deepEqual(
    all.filter((record) => record.gates.length === 0).map((record) => record.item_id),
    ['S-3', 'T-1'],
  );
  // A step gate that throws shows that --no-gate-check evaluates no gate.
  const throwing = await gatedBacklog('attributes.owner == "bl"');
  const unchecked = await records(throwing, ['--no-gate-check']);
  assert.deepEqual(
    unchecked.map((record) => record.item_id),
    ['S-1', 'S-2', 'S-3', 'T-1'],
  );
  assert.ok(unchecked.every((record) => !('gates' in record)));
  for (const record of unchecked) assert.deepEqual(checkValue(OPS.list.schema, record), [], record.item_id);
});

test('bl-next list gives no error for an item that another session creates after the selection read the directories', async () => {
  const ctx = await gatedBacklog();
  /**
   * A listing view, as a selection has made it when the store write of another session lands:
   * that write creates an item of `type` and stages `edge` to it.
   */
  const viewBefore = async (/** @type {string} */ type, /** @type {(w: any, made: string) => void} */ edge) => {
    const view = await listingView(ctx);
    await storeWrite(ctx, { message: 'new: late' }, (w) =>
      edge(w, w.create(type, 'late', { state: OPEN, by: 'operator' })),
    );
    return view;
  };
  const before = ['S-1', 'S-2', 'S-3', 'T-1'];
  // A new child of the gated S-1, whose status gate calls children().
  const child = await viewBefore('task', (w, made) => attachEdge(ctx, w, made, 'S-1'));
  assert.deepEqual(await ids(child, []), before);
  // A new item that a dependency entry of the gated S-1 names.
  const named = await viewBefore('story', (w, made) => addDependency(ctx, w, 'S-1', 'done', made, 'status == "done"'));
  assert.deepEqual(await ids(named, []), [...before, 'T-2']);
  // A new item in the tree of S-3, which --tree builds after the selection.
  const inTree = await viewBefore('story', (w, made) => addDependency(ctx, w, 'S-3', 'done', made, 'status == "done"'));
  assert.deepEqual(await ids(inTree, ['--tree', '--id', 'S-3']), []);
  // The next selection gives each new item.
  assert.deepEqual(await ids(ctx, []), ['S-1', 'S-2', 'S-3', 'S-4', 'S-5', 'T-1', 'T-2']);
  assert.deepEqual(await ids(ctx, ['--tree', '--id', 'S-3']), ['S-3', 'S-5']);
});

// ---------------------------------------------------------------------------
// --where and --sort
// ---------------------------------------------------------------------------

test('bl-next list --where keeps the records for which the value is true, and reads gates', async () => {
  const ctx = await backlog();
  assert.deepEqual(await ids(ctx, ['--all', '--where', 'status == "done"']), ['S-2', 'S-4', 'T-2']);
  assert.deepEqual(await ids(ctx, ['--where', 'record.type != "story" && id_number == 1']), ['F-1', 'T-1']);
  const gated = await gatedBacklog();
  assert.deepEqual(await ids(gated, ['--where', 'size(gates) > 0']), ['S-1', 'S-2']);
});

/** Write `usage.jsonl` of item `id` with one entry per output count in `outputs`. */
const writeUsage = (ctx, id, outputs) =>
  writeFileSync(
    join(ctx.backlogDir, itemDir(ctx, id).path, 'usage.jsonl'),
    outputs
      .map((output) =>
        JSON.stringify({
          at: '2026-11-01T00:00:00Z',
          step: 'implement',
          agent: 'headless',
          input: 1,
          output,
          cache_creation: 0,
          cache_read: 0,
        }),
      )
      .join('\n'),
  );

test('bl-next list --where and --sort read usage, the token sums of the usage log, null with none', async () => {
  const ctx = await backlog();
  writeUsage(ctx, 'S-3', [100, 50]);
  writeUsage(ctx, 'S-5', [20]);
  const kept = await records(ctx, ['--where', 'usage != null', '--sort', 'usage == null ? 0 : usage.output']);
  assert.deepEqual(
    kept.map((record) => [record.item_id, record.usage]),
    [
      ['S-5', { input: 1, output: 20, cache_creation: 0, cache_read: 0 }],
      ['S-3', { input: 2, output: 150, cache_creation: 0, cache_read: 0 }],
    ],
  );
  assert.deepEqual(await ids(ctx, ['--type', 'story', '--sort', 'usage == null ? 0 : usage.output * -1']), [
    'S-3',
    'S-5',
    ...STORIES.filter((id) => !['S-3', 'S-5'].includes(id)),
  ]);
});

test('bl-next list --where with an absent key, or a value that is not a bool, names the expression and the item', async () => {
  const ctx = await backlog();
  await assert.rejects(ids(ctx, ['--where', 'attributes.owner == "bl"']), {
    message: '--where attributes.owner == "bl": F-1: No such key: owner',
  });
  await assert.rejects(ids(ctx, ['--where', 'title']), {
    message: '--where title: F-1: the value is a string, not a bool',
  });
  // Without gates (--no-gate-check), an expression that reads them fails, never counts as false.
  await assert.rejects(ids(ctx, ['--no-gate-check', '--where', 'size(gates) == 0']), {
    message: /^--where size\(gates\) == 0: F-1: /,
  });
});

test('bl-next list --sort rank --sort id_number orders by rank with null last, then id_number, then the default order', async () => {
  const ctx = await backlog(WITH_RANK);
  await setGraph(ctx, 'rank', ['S-5', 'F-1', 'S-3']);
  assert.deepEqual(await ids(ctx, ['--sort', 'rank', '--sort', 'id_number']), [
    ...['S-5', 'F-1', 'S-3'],
    ...['S-1', 'T-1', 'S-6', 'S-7', 'S-8', 'S-9', 'S-10'],
  ]);
});

test('bl-next list --sort orders strings by code unit and booleans false first', async () => {
  const ctx = await backlog();
  assert.deepEqual(await ids(ctx, ['--type', 'story', '--sort', 'title']), [
    ...['S-1', 'S-10', 'S-3', 'S-5'],
    ...['S-6', 'S-7', 'S-8', 'S-9'],
  ]);
  assert.deepEqual(await ids(ctx, ['--sort', 'record.type == "story"', '--sort', 'id_number * -1']), [
    ...['F-1', 'T-1'],
    ...['S-10', 'S-9', 'S-8', 'S-7', 'S-6', 'S-5', 'S-3', 'S-1'],
  ]);
  assert.deepEqual(
    await ids(ctx, [
      '--type',
      'story',
      '--sort',
      'timestamp("2026-01-01T00:00:00Z") - duration(string(id_number) + "s")',
    ]),
    ['S-10', 'S-9', 'S-8', 'S-7', 'S-6', 'S-5', 'S-3', 'S-1'],
  );
});

test('bl-next list --sort with values of two kinds, or an evaluation that throws, names the expression', async () => {
  const ctx = await backlog();
  await assert.rejects(ids(ctx, ['--sort', 'record.type == "story" ? id_number : dyn(title)']), {
    message:
      /^--sort record\.type == "story" \? id_number : dyn\(title\): [A-Z]-\d+, [A-Z]-\d+: cannot order a (number and a string|string and a number)$/,
  });
  await assert.rejects(ids(ctx, ['--sort', 'attributes.owner']), {
    message: '--sort attributes.owner: F-1: No such key: owner',
  });
  await assert.rejects(ids(ctx, ['--sort', 'item_id == "S-1" ? 0.0 / 0.0 : double(id_number)']), {
    message: /^--sort item_id == "S-1" \? .*: S-1: cannot order a number that is NaN$/,
  });
});

test('sort_rejects_nan_with_null_and_singleton: every --sort key is checked, compared or not', async () => {
  const ctx = await treeBacklog();
  for (const [label, argv, message] of [
    [
      'NaN beside null',
      ['--sort', 'item_id == "S-1" ? 0.0 / 0.0 : dyn(null)'],
      '--sort item_id == "S-1" ? 0.0 / 0.0 : dyn(null): S-1: cannot order a number that is NaN',
    ],
    [
      'a NaN key in a one-record result',
      ['--id', 'S-1', '--sort', '0.0 / 0.0'],
      '--sort 0.0 / 0.0: S-1: cannot order a number that is NaN',
    ],
    ['a map key in a one-record result', ['--id', 'S-1', '--sort', '{}'], '--sort {}: S-1: cannot order a map'],
    [
      'a NaN key of a tree item that the filters left out',
      ['--tree', '--id', 'S-10', '--sort', 'item_id == "S-2" ? 0.0 / 0.0 : 1.0'],
      '--sort item_id == "S-2" ? 0.0 / 0.0 : 1.0: S-2: cannot order a number that is NaN',
    ],
  ]) {
    await assert.rejects(ids(ctx, argv), { message }, label);
  }
});

// ---------------------------------------------------------------------------
// --tree
// ---------------------------------------------------------------------------

/**
 * The dependency graph of the tree tests: a chain S-1 → S-3 → S-5; a diamond S-6 → S-7, S-8 → S-9;
 * S-10 waiting for the done S-2; T-2 (done) waiting for the done S-4; and F-1 with a self-entry only,
 * which is no edge.
 */
const TREES = {
  'S-1': { done: [{ 'S-3': 'status == "done"' }] },
  'S-3': { done: [{ 'S-5': 'status == "done"' }] },
  'S-6': { done: [{ 'S-7': 'status == "done"' }, { 'S-8': 'status == "done"' }] },
  'S-7': { done: [{ 'S-9': 'status == "done"' }] },
  'S-8': { done: [{ 'S-9': 'status == "done"' }] },
  'S-10': { done: [{ 'S-2': 'status == "done"' }] },
  'T-2': { done: [{ 'S-4': 'status == "done"' }] },
  'F-1': { done: [{ 'F-1': 'true' }] },
};

/** The backlog of `backlog` with the dependency graph `TREES`. */
async function treeBacklog() {
  const ctx = await backlog();
  await setGraph(ctx, 'dependency', TREES);
  return ctx;
}

/** Run `bl-next list <argv>`, and give each record as `<id>@<depth>`. */
const tree = async (ctx, argv) => (await records(ctx, argv)).map((record) => `${record.item_id}@${record.depth}`);

test('bl-next list --tree gives a chain and a diamond depth-first, a shared child under each item that waits for it', async () => {
  const ctx = await treeBacklog();
  assert.deepEqual(await tree(ctx, ['--tree']), [
    ...['S-1@0', 'S-3@1', 'S-5@2'],
    ...['S-6@0', 'S-7@1', 'S-9@2', 'S-8@1', 'S-9@2'],
    ...['S-10@0', 'S-2@1'],
  ]);
  for (const record of await records(ctx, ['--tree'])) {
    assert.deepEqual(checkValue(OPS.list.schema, record), [], record.item_id);
  }
});

test('bl-next list --tree gives every tree that holds a selected record whole, closed and unselected items included', async () => {
  const ctx = await treeBacklog();
  // S-5 alone is selected; its tree comes whole. S-2 is done, and its tree holds the open S-10.
  assert.deepEqual(await tree(ctx, ['--tree', '--id', 'S-5']), ['S-1@0', 'S-3@1', 'S-5@2']);
  const [closed] = (await records(ctx, ['--tree'])).filter((record) => record.item_id === 'S-2');
  assert.equal(closed.closed, true);
  assert.deepEqual(closed.gates, []);
  // T-2's tree holds only closed items, so it shows only with --all.
  assert.ok(!(await tree(ctx, ['--tree'])).includes('T-2@0'));
  assert.deepEqual((await tree(ctx, ['--tree', '--all'])).slice(-2), ['T-2@0', 'S-4@1']);
  // A record with no edge, F-1's self-entry included, gives no tree.
  assert.deepEqual(await tree(ctx, ['--tree', '--type', 'feature', 'task']), []);
  // With --no-gate-check, no record of a tree has gates.
  assert.ok((await records(ctx, ['--tree', '--no-gate-check'])).every((record) => !('gates' in record)));
});

test('bl-next list --tree orders roots, children and trees by --sort, then the default order', async () => {
  const ctx = await treeBacklog();
  assert.deepEqual(await tree(ctx, ['--tree', '--sort', 'id_number * -1']), [
    ...['S-10@0', 'S-2@1'],
    ...['S-6@0', 'S-8@1', 'S-9@2', 'S-7@1', 'S-9@2'],
    ...['S-1@0', 'S-3@1', 'S-5@2'],
  ]);
});

test("bl-next list --tree reads each type's dir once, also for the items of the tree that the selection left out", async (t) => {
  const ctx = await treeBacklog();
  const dirReads = typeDirReads(t, ctx);
  // --id S-3 selects S-3 alone, so the op builds the two other records of its tree after the selection.
  assert.deepEqual(await tree(ctx, ['--tree', '--id', 'S-3']), ['S-1@0', 'S-3@1', 'S-5@2']);
  assert.deepEqual(dirReads(), typeDirs(ctx));
});

test('bl-next list gives the read error of the dependency graph only with --tree, and after the checks of --sort and of the --tree id', async () => {
  const ctx = await backlog();
  // A directory in the place of the dependency graph's file: no read of it succeeds.
  mkdirSync(join(ctx.backlogDir, graph(ctx, 'dependency').path), { recursive: true });
  assert.deepEqual(await ids(ctx, ['--no-gate-check']), ['F-1', ...STORIES, 'T-1']);
  await assert.rejects(ids(ctx, ['--tree', 'S-1', '--no-gate-check']), { code: 'EISDIR' });
  await assert.rejects(ids(ctx, ['--tree', 'S-99']), { message: 'there is no item S-99 in the backlog' });
  await assert.rejects(ids(ctx, ['--sort', '(']), { message: /^--sort: / });
});

test('list_tree_rejects_cycle_without_root: a cycle in a graph file changed by hand is an error of --tree and --under', async () => {
  const ctx = await treeBacklog();
  // The store write refuses a cycle, so the test writes each file as a hand edit does.
  const write = (name, value) => writeFileSync(join(ctx.backlogDir, `graphs/${name}.json`), JSON.stringify(value));
  write('dependency', { ...TREES, 'S-5': { done: [{ 'S-1': 'closed' }] } });
  for (const argv of [['--tree'], ['--tree', 'S-1'], ['--tree', 'S-6'], ['--tree', 'F-1'], ['--tree', '--id', 'S-9']]) {
    await assert.rejects(records(ctx, argv), {
      message: 'the dependency graph has a cycle:\n  S-1 → S-3 → S-5 → S-1 is a cycle',
    });
  }
  // A dependency cycle leaves --under and a list without --tree as they are.
  assert.deepEqual(await ids(ctx, ['--under', 'F-1']), ['S-1', 'T-1']);
  write('dependency', TREES);
  write('containment', { 'S-1': { unit: 'F-1' }, 'T-1': { parent: 'S-1' }, 'F-1': { epic: 'T-1' } });
  for (const under of ['F-1', 'S-3']) {
    await assert.rejects(ids(ctx, ['--under', under]), {
      message: /^the containment graph has a cycle:\n {2}.* is a cycle$/,
    });
  }
  assert.ok((await ids(ctx, [])).includes('S-1'));
});

// ---------------------------------------------------------------------------
// --tree <id>: what blocks a work unit and what it blocks, in work units
// ---------------------------------------------------------------------------

/**
 * The work units of the `--tree <id>` tests: F-1 holds S-1 and S-2, F-2 holds S-3, F-3 holds S-4 and
 * S-10; F-4 is done; the other stories are loose. F-1 waits for F-2 by three entries, which give two
 * pairs of items, and for the loose S-5; F-2 waits for S-5: a chain, with S-5 under two rows. S-6
 * only shares the prerequisite S-5. S-1 waits for S-2 inside F-1. F-1's entry on S-7 is true, and
 * its entry on F-4 names a closed work unit: neither holds. F-3 and S-9 wait for each other. S-1
 * names S-3 under two statuses, which gives the pair once. S-2's entry on S-3, the last entry from
 * F-1 to F-2, is true: the entries of S-1 that are not true keep the block.
 */
const UNIT_DEPENDENCIES = {
  'S-1': {
    in_progress: [{ 'S-3': 'status == "done"' }],
    done: [{ 'S-2': 'status == "done"' }, { 'S-3': 'status == "done"' }, { 'S-5': 'status == "done"' }],
  },
  'S-2': { done: [{ 'S-3': 'true' }] },
  'S-3': { done: [{ 'S-5': 'status == "done"' }] },
  'S-6': { done: [{ 'S-5': 'status == "done"' }] },
  'F-1': { done: [{ 'S-7': 'true' }, { 'F-4': 'false' }] },
  'S-7': { done: [{ 'S-8': 'status == "done"' }] },
  'S-4': { done: [{ 'S-9': 'status == "done"' }] },
  'S-9': { done: [{ 'S-10': 'status == "done"' }] },
};

/** The commands of the backlogs of the `--tree <id>` tests. */
const UNIT_COMMANDS = {
  'config/commands.yaml': 'list: { op: list, help: list the items }\nnext: { op: next, help: the next work unit }\n',
};

/** @type {Promise<any> | undefined} */
let unitBuilt;

/** A copy of the backlog of the `--tree <id>` tests, which the file builds once. */
async function unitBacklog() {
  unitBuilt ??= (async () => {
    const ctx = engineBacklog({}, 'repos: {}\n', undefined, UNIT_COMMANDS);
    await createItems(ctx, [
      ...[OPEN, OPEN, OPEN, DONE].map((state) => ({ type: 'feature', state })),
      ...Array.from({ length: 10 }, () => ({ type: 'story', state: OPEN })),
    ]);
    const units = { 'S-1': 'F-1', 'S-2': 'F-1', 'S-3': 'F-2', 'S-4': 'F-3', 'S-10': 'F-3' };
    await setGraph(ctx, 'containment', Object.fromEntries(Object.entries(units).map(([s, f]) => [s, { unit: f }])));
    await setGraph(ctx, 'dependency', UNIT_DEPENDENCIES);
    return ctx;
  })();
  return copyBacklog(await unitBuilt);
}

/** Run `bl-next list --tree <argv>`, and give each record as `<direction> <id>@<depth>`, with its marks. */
const rows = async (ctx, argv) =>
  (await records(ctx, ['--tree', ...argv])).map(
    (r) =>
      `${r.direction} ${r.item_id}@${r.depth}${r.holds ? '' : ' gone'}${r.repeated ? ' repeated' : ''}${r.leaf ? ' leaf' : ''}`,
  );

test('bl-next list --tree <id> gives the work units that block it and those that it blocks, each tree from a row of it', async () => {
  const ctx = await unitBacklog();
  // F-2 and the loose S-5 block F-1, and S-5 blocks F-2; S-5's second row is not expanded again. S-6
  // only shares S-5, and the entry S-1 → S-2 is inside F-1: neither gives a row.
  const blockedBy = ['blocked_by F-1@0', 'blocked_by F-2@1', 'blocked_by S-5@2 leaf', 'blocked_by S-5@1 repeated leaf'];
  assert.deepEqual(await rows(ctx, ['F-1']), [...blockedBy, 'blocks F-1@0 leaf']);
  assert.deepEqual(await rows(ctx, ['F-1', '--blocked-by', '--blocks']), [...blockedBy, 'blocks F-1@0 leaf']);
  assert.deepEqual(await rows(ctx, ['F-1', '--blocked-by']), blockedBy);
  // S-5 blocks F-1, F-2 and S-6, and F-2 blocks F-1, which the tree expanded before.
  assert.deepEqual(await rows(ctx, ['S-5', '--blocks']), [
    ...['blocks S-5@0', 'blocks F-1@1 leaf', 'blocks F-2@1', 'blocks F-1@2 repeated leaf', 'blocks S-6@1 leaf'],
  ]);
  // A story of a feature gives the trees of the feature.
  assert.deepEqual(await rows(ctx, ['S-3', '--blocked-by']), ['blocked_by F-2@0', 'blocked_by S-5@1 leaf']);
  // Two work units that wait for each other: the walk ends at the second row of F-3.
  assert.deepEqual(await rows(ctx, ['F-3', '--blocked-by']), [
    ...['blocked_by F-3@0', 'blocked_by S-9@1', 'blocked_by F-3@2 repeated leaf'],
  ]);
  for (const record of await records(ctx, ['--tree', 'F-1', '--all'])) {
    assert.deepEqual(checkValue(OPS.list.schema, record), [], record.item_id);
  }
});

test('bl-next list --tree <id> gives each row the pairs of items of its entries, the same in both trees', async () => {
  const ctx = await unitBacklog();
  const via = async (argv) => (await records(ctx, ['--tree', ...argv])).map((r) => [r.item_id, r.via]);
  const pairs = [
    { gated: 'S-1', item: 'S-3' },
    { gated: 'S-2', item: 'S-3' },
  ];
  assert.deepEqual((await via(['F-1', '--blocked-by'])).slice(0, 2), [
    ['F-1', []],
    ['F-2', pairs],
  ]);
  assert.deepEqual(await via(['F-2', '--blocks']), [
    ['F-2', []],
    ['F-1', pairs],
  ]);
});

test('bl-next list --tree <id> gives each record its gates, and none with --no-gate-check, which still evaluates the entries', async () => {
  const ctx = await unitBacklog();
  const gated = async (argv) =>
    (await records(ctx, ['--tree', 'F-1', '--blocked-by', ...argv])).map((r) => [r.item_id, 'gates' in r]);
  assert.deepEqual(await gated([]), [
    ['F-1', true],
    ['F-2', true],
    ['S-5', true],
    ['S-5', true],
  ]);
  assert.deepEqual(await gated(['--no-gate-check']), [
    ['F-1', false],
    ['F-2', false],
    ['S-5', false],
    ['S-5', false],
  ]);
});

test('bl-next list --tree <id> --all adds a row with no row under it for each block that no longer holds', async () => {
  const ctx = await unitBacklog();
  // F-1's entry on S-7 is true, and F-4 is done. S-7 waits for S-8, which gives no row under S-7.
  assert.deepEqual(await rows(ctx, ['F-1', '--blocked-by', '--all']), [
    ...['blocked_by F-1@0', 'blocked_by F-2@1', 'blocked_by S-5@2 leaf', 'blocked_by F-4@1 gone leaf'],
    ...['blocked_by S-5@1 repeated leaf', 'blocked_by S-7@1 gone leaf'],
  ]);
  // A closed work unit blocks nothing; with --all, its row shows what waited for it.
  assert.deepEqual(await rows(ctx, ['F-4', '--blocks']), ['blocks F-4@0 leaf']);
  assert.deepEqual(await rows(ctx, ['F-4', '--blocks', '--all']), ['blocks F-4@0', 'blocks F-1@1 gone leaf']);
});

test('bl-next list --tree <id> orders the rows under one row by --sort, then the default order', async () => {
  const ctx = await unitBacklog();
  const byKey = ['blocked_by F-1@0', 'blocked_by S-5@1 leaf', 'blocked_by F-2@1', 'blocked_by S-5@2 repeated leaf'];
  assert.deepEqual(await rows(ctx, ['F-1', '--blocked-by', '--sort', 'id_number * -1']), byKey);
  // A key reads the work unit's record of the list, without the fields of the tree.
  assert.deepEqual(await rows(ctx, ['F-1', '--blocked-by', '--sort', 'has(record.leaf) ? 0 : id_number * -1']), byKey);
});

test('the rows directly under an open work unit in the blocked by tree are the work units of its waits for: reason in bl next', async () => {
  const ctx = await unitBacklog();
  const run = /** @type {import('../dispatch.js').Run} */ (await dispatch(['next'], { ...ctx, ops: OPS }));
  const [first] = await Array.fromAsync(/** @type {any} */ (run.result));
  const under = (await records(ctx, ['--tree', first.item_id, '--blocked-by'])).filter((r) => r.depth === 1);
  assert.equal(first.skipped, `waits for: ${under.map((r) => r.item_id).join(', ')}`);
});

test('bl-next list --tree <id> refuses --blocked-by or --blocks without an id, and a selection option with one, before any item is read', async () => {
  const ctx = await unitBacklog();
  for (const argv of [
    ['--blocks'],
    ['--tree', '--blocked-by'],
    ...[
      ['--id', 'S-1'],
      ['--type', 'story'],
      ['--under', 'F-1'],
      ['--grep', 'x'],
      ['--where', 'true'],
    ].map((option) => ['--tree', 'S-99', ...option]),
  ]) {
    const exit = /** @type {any} */ (await dispatch(['list', ...argv], { ...ctx, ops: OPS }));
    assert.equal(exit.status, 2, argv.join(' '));
    assert.match(exit.stderr, /--blocked-by|--where/, argv.join(' '));
  }
});

test('bl-next list --tree <id> builds no record of an item that it does not show or evaluate', async () => {
  const ctx = await unitBacklog();
  // An attributes.json that does not parse makes every build of S-6's record fail.
  writeFileSync(join(ctx.backlogDir, itemDir(ctx, 'S-6').path, ATTRIBUTES), '{');
  assert.equal((await rows(ctx, ['F-1'])).length, 5);
  await assert.rejects(ids(ctx, []), /attributes\.json/);
});

test('bl-next list --tree <id> --blocks builds no record of a work unit that a waiting work unit also waits for', async () => {
  const ctx = await unitBacklog();
  // S-6 waits for S-5 and for S-4 of F-3. The tree of what S-5 blocks shows S-6, and not F-3.
  await setGraph(ctx, 'dependency', {
    ...UNIT_DEPENDENCIES,
    'S-6': { done: [{ 'S-5': 'status == "done"' }, { 'S-4': 'status == "done"' }] },
  });
  writeFileSync(join(ctx.backlogDir, itemDir(ctx, 'F-3').path, ATTRIBUTES), '{');
  assert.deepEqual((await rows(ctx, ['S-5', '--blocks'])).at(-1), 'blocks S-6@1 leaf');
});

test('bl-next list --tree <id> of a closed work unit builds no record of an open work unit whose story alone waits for it', async () => {
  const ctx = await unitBacklog();
  // S-3 of F-2 waits for the done F-4. F-2 holds no entry, and the closed F-4 blocks nothing.
  await setGraph(ctx, 'dependency', { ...UNIT_DEPENDENCIES, 'S-3': { done: [{ 'F-4': 'false' }] } });
  writeFileSync(join(ctx.backlogDir, itemDir(ctx, 'F-2').path, ATTRIBUTES), '{');
  assert.deepEqual(await rows(ctx, ['F-4']), ['blocked_by F-4@0 leaf', 'blocks F-4@0 leaf']);
});

test('bl-next list --tree <id> lifts an entry of or on a task of no work type to the work unit above it, and an item with no work unit to none', async () => {
  const ctx = await unitBacklog();
  // Tasks have no work type here. T-1 is under F-1 and T-2 under nothing. The loose S-8 waits for
  // T-1, T-1 waits for the loose S-6, and T-2 waits for S-6 too.
  await createItems(ctx, [
    { type: 'task', state: OPEN },
    { type: 'task', state: OPEN },
  ]);
  await setGraph(ctx, 'containment', {
    ...Object.fromEntries(['S-1', 'S-2'].map((s) => [s, { unit: 'F-1' }])),
    'S-3': { unit: 'F-2' },
    ...Object.fromEntries(['S-4', 'S-10'].map((s) => [s, { unit: 'F-3' }])),
    'T-1': { parent: 'F-1' },
  });
  await setGraph(ctx, 'dependency', {
    ...UNIT_DEPENDENCIES,
    'S-8': { done: [{ 'T-1': 'false' }] },
    'T-1': { done: [{ 'S-6': 'false' }] },
    'T-2': { done: [{ 'S-6': 'false' }] },
  });
  const under = async (argv) =>
    (await records(ctx, ['--tree', ...argv, '--all'])).filter((r) => r.depth === 1).map((r) => [r.item_id, r.via]);
  // Both trees show the edge between S-8 and F-1, the work unit of T-1.
  const named = [{ gated: 'S-8', item: 'T-1' }];
  assert.deepEqual(await under(['S-8', '--blocked-by']), [['F-1', named]]);
  assert.deepEqual(await under(['F-1', '--blocks']), [['S-8', named]]);
  // T-1's entry makes S-6 block F-1. T-2 is in no work unit, so its entry gives no row.
  assert.deepEqual(await under(['S-6', '--blocks']), [['F-1', [{ gated: 'T-1', item: 'S-6' }]]]);
});

test('bl-next list --tree <id> lifts an entry of a story in two features to both, in both trees, and an entry inside a shared feature to none', async () => {
  const ctx = engineBacklog({}, 'repos: {}\n', undefined, { ...UNIT_COMMANDS, ...STORY_IN_TWO_FEATURES });
  await createItems(ctx, [
    ...[1, 2].map(() => ({ type: 'feature', state: OPEN })),
    ...[1, 2, 3].map(() => ({ type: 'story', state: OPEN })),
  ]);
  await setGraph(ctx, 'containment', { 'S-1': { unit: ['F-1', 'F-2'] }, 'S-2': { unit: ['F-1'] } });
  // S-1 shares F-1 with S-2 and with itself: those entries are orderings, not blocks.
  await setGraph(ctx, 'dependency', { 'S-1': { done: [{ 'S-3': 'false' }, { 'S-2': 'false' }, { 'S-1': 'false' }] } });
  assert.deepEqual(await rows(ctx, ['F-1', '--blocked-by']), ['blocked_by F-1@0', 'blocked_by S-3@1 leaf']);
  assert.deepEqual(await rows(ctx, ['F-2', '--blocked-by']), ['blocked_by F-2@0', 'blocked_by S-3@1 leaf']);
  assert.deepEqual(await rows(ctx, ['S-3', '--blocks']), ['blocks S-3@0', 'blocks F-1@1 leaf', 'blocks F-2@1 leaf']);
  assert.deepEqual(await rows(ctx, ['F-2', '--blocks']), ['blocks F-2@0 leaf']);
});

// ---------------------------------------------------------------------------
// bl-next as a process: the --id command lines and their views, and an invalid --grep
// ---------------------------------------------------------------------------

const COMMANDS = `list: { op: list, help: list the items }
view: { op: list, args: [--id], help: show an item }
state: { op: list, args: [--id], help: the state of an item }
which: { op: list, args: [--id], help: the path of an item's index.md }
change: { op: list, args: [--id], help: the change document of an item's work unit }
`;

const VIEWS = `view: { template: "{{title}} ({{status}})" }
state: { template: "{{item_id}}: {{status}}, {{run}}" }
which: { template: "{{path}}" }
change: { template: "{{change}}" }
`;

test('bl-next view, state, which and change S-1 print the item through each view, also for a closed item', async () => {
  const ctx = utopBacklog({ commands: COMMANDS, files: { 'config/views.yaml': VIEWS } });
  const [open, done] = await createItems(ctx, [
    { type: 'story', state: OPEN },
    { type: 'story', state: DONE },
  ]);
  const dir = itemDir(ctx, done).path;
  writeFileSync(join(ctx.backlogDir, dir, 'change.md'), '# The change\n');
  git(ctx.backlogDir, 'add', '.');
  git(ctx.backlogDir, 'commit', '-q', '-m', 'change');
  const printed = async (/** @type {string[]} */ argv) => {
    const { status, stdout, stderr } = await blNext(ctx, argv);
    assert.equal(stderr, '', argv.join(' '));
    assert.equal(status, 0, argv.join(' '));
    return stdout;
  };
  assert.equal(await printed(['view', open]), 'story 1 (draft)\n');
  assert.equal(await printed(['state', open]), `${open}: draft, idle\n`);
  assert.equal(await printed(['which', open]), `${join(ctx.backlogDir, itemDir(ctx, open).path, 'index.md')}\n`);
  assert.equal(await printed(['view', done]), 'story 2 (done)\n');
  assert.equal(await printed(['state', done]), `${done}: done, idle\n`);
  assert.equal(await printed(['which', done]), `${join(ctx.backlogDir, dir, 'index.md')}\n`);
  assert.equal(await printed(['change', done]), '# The change\n');
});

test("bl-next view of an item with no children builds no other item's record, through a page that lists its children", async () => {
  const views = `list:
  columns:
    - { field: item_id, header: ID, justify: left, truncate: false }
view: { template: "{{title}}\\n{{#bl}}list --under {{item_id}}{{/bl}}" }
`;
  const ctx = utopBacklog({ commands: COMMANDS, files: { 'config/views.yaml': views } });
  const [alone, parent, child, other] = await createItems(ctx, [
    { type: 'story', state: OPEN },
    { type: 'story', state: OPEN },
    { type: 'task', state: OPEN },
    { type: 'story', state: OPEN },
  ]);
  await setGraph(ctx, 'containment', { [child]: { parent } });
  // An attributes.json that does not parse makes every build of the other item's record fail.
  writeFileSync(join(ctx.backlogDir, itemDir(ctx, other).path, ATTRIBUTES), '{');
  const view = async (/** @type {string} */ id) => {
    const { status, stdout, stderr } = await blNext(ctx, ['view', id], { NO_COLOR: '1', FORCE_COLOR: undefined });
    return { status, stdout, stderr };
  };
  assert.deepEqual(await view(alone), { status: 0, stdout: 'story 1\n| ID |\n| :-- |\n', stderr: '' });
  assert.deepEqual(await view(parent), { status: 0, stdout: `story 2\n| ID |\n| :-- |\n| ${child} |\n`, stderr: '' });
  // A list that keeps the other item still fails on it.
  const all = await view(other);
  assert.equal(all.status, 1);
  assert.match(all.stderr, /attributes\.json: json/);
});

test('bl-next tree prints each child indented two spaces per level through a view whose id column indents by depth', async () => {
  const commands = `${COMMANDS}tree: { op: list, args: [--tree], help: the dependency trees }\n`;
  const views =
    'tree:\n  columns:\n    - { field: item_id, header: ID, justify: left, truncate: false, indent: depth }\n';
  const ctx = utopBacklog({ commands, files: { 'config/views.yaml': views } });
  await createItems(ctx, [
    { type: 'story', state: OPEN },
    { type: 'story', state: OPEN },
    { type: 'story', state: OPEN },
  ]);
  await setGraph(ctx, 'dependency', {
    'S-1': { done: [{ 'S-2': 'status == "done"' }] },
    'S-2': { done: [{ 'S-3': 'status == "done"' }] },
  });
  const { status, stdout, stderr } = await blNext(ctx, ['tree']);
  assert.equal(stderr, '');
  assert.equal(status, 0);
  assert.equal(stdout, 'ID\nS-1\n  S-2\n    S-3\n');
  assert.equal((await blNext(ctx, ['tree', '--id', 'S-3'])).stdout, 'ID\nS-1\n  S-2\n    S-3\n');
});

test('bl-next list <pattern> prints the rows whose printed line matches, highlighted; --json and {{#bl}} keep the same records', async () => {
  const commands = `${COMMANDS}page: { op: list, help: a page }\n`;
  const views = `list:
  columns:
    - { field: item_id, header: ID, justify: left, truncate: false }
    - { field: title, header: Title, justify: left, truncate: false }
page: { records_template: "{{#bl}}list 'y 2'{{/bl}}" }
`;
  const ctx = utopBacklog({ commands, files: { 'config/views.yaml': views } });
  await createItems(ctx, [
    { type: 'story', state: OPEN },
    { type: 'story', state: OPEN },
    { type: 'story', state: OPEN },
  ]);
  const printed = async (/** @type {string[]} */ argv, /** @type {Record<string, string|undefined>} */ env = {}) => {
    const { status, stdout, stderr } = await blNext(ctx, argv, env);
    assert.equal(stderr, '', argv.join(' '));
    assert.equal(status, 0, argv.join(' '));
    return stdout;
  };
  const plain = { NO_COLOR: '1', FORCE_COLOR: undefined };
  // With no pattern, every row; the pattern matches over the whole line, across the gap of two cells.
  assert.equal(await printed(['list'], plain), 'ID   Title\nS-1  story 1\nS-2  story 2\nS-3  story 3\n');
  assert.equal(await printed(['list', 'y 2'], plain), 'ID   Title\nS-2  story 2\n');
  assert.equal(await printed(['list', '2  s'], plain), 'ID   Title\nS-2  story 2\n');
  assert.equal(await printed(['list', 'nothing'], plain), 'ID  Title\n');
  assert.equal(
    await printed(['list', 'y 2'], { FORCE_COLOR: '1', NO_COLOR: undefined }),
    'ID   Title\nS-2  stor\x1b[1my 2\x1b[22m\n',
  );
  const json = (await printed(['list', 'y 2', '--json']))
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line).item_id);
  assert.deepEqual(json, ['S-2']);
  assert.equal(await printed(['page'], plain), '| ID | Title |\n| :-- | :-- |\n| S-2 | story 2 |\n');
});

test('bl-next list prints usage.output through a columns view, and an empty cell for an item with no usage', async () => {
  const views = `list:
  columns:
    - { field: item_id, header: ID, justify: left, truncate: false }
    - { field: usage.output, header: Output, justify: right, truncate: false }
`;
  const ctx = utopBacklog({ commands: COMMANDS, files: { 'config/views.yaml': views } });
  const [used] = await createItems(ctx, [
    { type: 'story', state: OPEN },
    { type: 'story', state: OPEN },
  ]);
  writeUsage(ctx, used, [7, 5]);
  const { status, stdout, stderr } = await blNext(ctx, ['list'], { NO_COLOR: '1', FORCE_COLOR: undefined });
  assert.equal(stderr, '');
  assert.equal(status, 0);
  assert.equal(stdout, 'ID   Output\nS-1      12\nS-2\n');
});

test('bl-next list <pattern> with no columns view is a usage error before the op runs', async () => {
  const commands = `${COMMANDS}titles: { op: list, help: the titles }\n`;
  const views = `${VIEWS}titles: { template: "{{title}}" }\n`;
  const ctx = utopBacklog({ commands, files: { 'config/views.yaml': views } });
  for (const argv of [
    ['list', 'S-1'],
    ['titles', 'S-1'],
    ['titles', 'S-1', '--json'],
  ]) {
    const { status, stdout, stderr } = await blNext(ctx, argv);
    assert.match(stderr, /^bl-next \w+: error: a search pattern needs a columns view, and '\w+' has none\n$/, argv[0]);
    assert.equal(status, 2, argv[0]);
    assert.equal(stdout, '', argv[0]);
  }
});

test('bl-next list --grep with an invalid regex exits 1 with one line that names --grep', async () => {
  const ctx = utopBacklog({ commands: COMMANDS });
  const { status, stdout, stderr } = await blNext(ctx, ['list', '--grep', '(']);
  assert.equal(stderr, 'bl-next: --grep: Invalid regular expression: /(/m: Unterminated group\n');
  assert.equal(status, 1);
  assert.equal(stdout, '');
});

test('bl-next list --where or --sort that does not compile exits 1 with one line that names the argument', async () => {
  const ctx = utopBacklog({ commands: COMMANDS });
  for (const [option, expr] of [
    ['--where', 'nope == 1'],
    ['--where', 'status =='],
    ['--sort', 'id_number +'],
  ]) {
    const { status, stdout, stderr } = await blNext(ctx, ['list', '--sort', 'rank', option, expr]);
    assert.match(stderr, new RegExp(`^bl-next: ${option}: [^\\n]+\\n$`), expr);
    assert.equal(status, 1, expr);
    assert.equal(stdout, '', expr);
  }
});

test('bl-next list gives the error of a wrong --grep, --where, --sort or --type, and of an --id, --under or --tree text that is no item id, with no wait for the backlog lock, while another process holds it', async () => {
  const ctx = utopBacklog({ commands: COMMANDS });
  await createItems(ctx, [{ type: 'story', state: OPEN }]);
  const lock = holdLock(join(ctx.backlogDir, LOCK_FILE));
  try {
    for (const [option, value, error] of [
      ['--grep', '[', /^bl-next: --grep: [^\n]+\n$/],
      ['--where', 'id ==', /^bl-next: --where: [^\n]+\n$/],
      ['--sort', '(', /^bl-next: --sort: [^\n]+\n$/],
      ['--type', 'epic', /^bl-next: 'epic' is not an item type; [^\n]+\n$/],
      // The form of an id: no known prefix, no number, a number that is too large.
      ['--id', 'nonsense', /^bl-next: not an item id: "nonsense" starts with no known prefix\n$/],
      ['--under', 'S-', /^bl-next: not an item id: "S-" has no number after its prefix S\n$/],
      ['--tree', 'S-9007199254740993', /^bl-next: not an item id: "S-9007199254740993" has a number above \d+\n$/],
    ]) {
      // One line on stderr: the error of the argument, and no line of a wait for the lock.
      const { status, stdout, stderr } = await blNext(ctx, ['list', option, value]);
      assert.match(stderr, error, option);
      assert.equal(status, 1, option);
      assert.equal(stdout, '', option);
    }
    // In the op itself, with an id of no item too: the lookup of an id reads a directory, so it comes after these checks.
    for (const [argv, message] of [
      [['--grep', '[', '--tree', '--id', 'S-99'], /^--grep: /],
      [['--where', 'id ==', '--id', 'S-99'], /^--where: /],
      [['--sort', '(', '--tree', 'S-99'], /^--sort: /],
      [['--type', 'epic', '--under', 'S-99'], /^'epic' is not an item type; /],
    ]) {
      await assert.rejects(ids(ctx, argv), { message }, argv.join(' '));
    }
  } finally {
    lock.release();
  }
  // With the lock free, the lookup of an id still gives its error.
  await assert.rejects(ids(ctx, ['--tree', 'S-99']), { message: 'there is no item S-99 in the backlog' });
});

test('bl-next list exits 1 with one line that names a gate entry whose evaluation throws', async () => {
  const flows = { 'throws.yaml': 'step_gates:\n  test_unit: [\'attributes.owner == "bl"\']\n' };
  const ctx = utopBacklog({ commands: COMMANDS, flows });
  await createItems(ctx, [
    { type: 'story', state: { status: 'in_review', run: 'gated before: deliver/self_check/test_unit' } },
  ]);
  const { status, stdout, stderr } = await blNext(ctx, ['list']);
  assert.equal(stderr, 'bl-next: attributes.owner == "bl": No such key: owner\n');
  assert.equal(status, 1);
  assert.equal(stdout, '');
});
