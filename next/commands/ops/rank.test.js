/**
 * The rank op: one store write per call, one commit of the rank graph
 * file, which the store write pushes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { checkValue } from '../../config/check.js';
import { GITATTRIBUTES, graphOfEngine } from '../../store/graphs.js';
import { itemDir } from '../../store/items.js';
import { createItems, engineBacklog, setGraph, WITH_RANK } from '../../test/helpers/engine-backlog.js';
import { commitFile, git, pushedToOrigin, withOrigin } from '../../test/helpers/git.js';
import { dispatch } from '../dispatch.js';
import { OPS } from './index.js';

const OPEN = { status: 'draft', run: 'idle' };

/**
 * A backlog with a `rank` line, a rank graph (unless `withRank` is false), three open features
 * ranked F-1, F-2, F-3, and a bare remote `origin` that holds its `main`.
 */
async function backlog(withRank = true) {
  const ctx = engineBacklog({}, withRank ? WITH_RANK : undefined, undefined, {
    'config/commands.yaml': 'rank: { op: rank, help: move a unit in the rank chain }\n',
  });
  await createItems(ctx, [
    { type: 'feature', state: OPEN },
    { type: 'feature', state: OPEN },
    { type: 'feature', state: OPEN },
    { type: 'story', state: OPEN },
  ]);
  if (withRank) await setGraph(ctx, 'rank', ['F-1', 'F-2', 'F-3']);
  const { origin } = withOrigin(ctx.backlogDir);
  return { ctx, origin };
}

/** Run `bl-next rank <argv>` through `dispatch`, and give its records, one for each id. */
const ranks = async (/** @type {any} */ ctx, /** @type {string[]} */ ...argv) =>
  /** @type {any[]} */ (
    /** @type {import('../dispatch.js').Run} */ (await dispatch(['rank', ...argv], { ...ctx, ops: OPS })).result
  );

/** Run `bl-next rank <argv>` with one id, and give its one record. */
const rank = async (/** @type {any} */ ctx, /** @type {string[]} */ ...argv) => {
  const records = await ranks(ctx, ...argv);
  assert.equal(records.length, 1);
  return records[0];
};

const head = (/** @type {any} */ ctx) => git(ctx.backlogDir, 'rev-parse', 'HEAD');
const chainOf = (/** @type {any} */ ctx) =>
  JSON.parse(readFileSync(join(ctx.backlogDir, /** @type {any} */ (graphOfEngine(ctx, 'rank')).path), 'utf8'));

test('bl-next rank F-3 --before F-1 makes one commit whose only change is the rank graph file, and pushes it', async () => {
  const { ctx, origin } = await backlog();
  const base = head(ctx);
  const record = await rank(ctx, 'F-3', '--before', 'F-1');
  assert.deepEqual(record, { item_id: 'F-3', rank: 1 });
  assert.deepEqual(checkValue(OPS.rank.schema, record), []);
  assert.deepEqual(chainOf(ctx), ['F-3', 'F-1', 'F-2']);
  assert.equal(git(ctx.backlogDir, 'rev-list', '--count', `${base}..HEAD`), '1');
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%s'), 'F-3: rank --before (bl rank)');
  const path = /** @type {any} */ (graphOfEngine(ctx, 'rank')).path;
  assert.deepEqual(git(ctx.backlogDir, 'show', '--name-only', '--format=', 'HEAD').split('\n'), [path]);
  await pushedToOrigin(ctx.backlogDir);
  assert.equal(git(origin, 'rev-parse', 'main'), head(ctx), 'bl-push pushed the commit');
});

test('bl-next rank --top, --bottom, --after and --remove move the unit, and the record gives its new place or null', async () => {
  const { ctx } = await backlog();
  assert.deepEqual(await rank(ctx, 'F-3', '--top'), { item_id: 'F-3', rank: 1 });
  assert.deepEqual(chainOf(ctx), ['F-3', 'F-1', 'F-2']);
  assert.deepEqual(await rank(ctx, 'F-3', '--bottom'), { item_id: 'F-3', rank: 3 });
  assert.deepEqual(chainOf(ctx), ['F-1', 'F-2', 'F-3']);
  assert.deepEqual(await rank(ctx, 'F-1', '--after', 'F-2'), { item_id: 'F-1', rank: 2 });
  assert.deepEqual(chainOf(ctx), ['F-2', 'F-1', 'F-3']);
  assert.deepEqual(await rank(ctx, 'F-1', '--remove'), { item_id: 'F-1', rank: null });
  assert.deepEqual(chainOf(ctx), ['F-2', 'F-3']);
  assert.deepEqual(await rank(ctx, 'S-1', '--top'), { item_id: 'S-1', rank: 1 }, 'an unranked unit goes in');
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%s'), 'S-1: rank --top (bl rank)');
});

for (const [ids, place, chain, places] of /** @type {const} */ ([
  [['F-3', 'S-1', 'F-1'], ['--top'], ['F-3', 'S-1', 'F-1', 'F-2'], [1, 2, 3]],
  [['F-2', 'S-1', 'F-1'], ['--bottom'], ['F-3', 'F-2', 'S-1', 'F-1'], [2, 3, 4]],
  [
    ['F-3', 'S-1', 'F-2'],
    ['--before', 'F-1'],
    ['F-3', 'S-1', 'F-2', 'F-1'],
    [1, 2, 3],
  ],
  [
    ['F-3', 'S-1', 'F-2'],
    ['--after', 'F-1'],
    ['F-1', 'F-3', 'S-1', 'F-2'],
    [2, 3, 4],
  ],
  [['F-1', 'F-3'], ['--remove'], ['F-2'], [null, null]],
])) {
  test(`bl-next rank ${ids.join(' ')} ${place.join(' ')} moves the work units together, in the order given, in one commit of the rank graph file`, async () => {
    const { ctx, origin } = await backlog();
    const base = head(ctx);
    const records = await ranks(ctx, ...ids, ...place);
    assert.deepEqual(
      records,
      ids.map((id, i) => ({ item_id: id, rank: places[i] })),
    );
    for (const record of records) assert.deepEqual(checkValue(OPS.rank.schema, record), []);
    assert.deepEqual(chainOf(ctx), chain);
    assert.equal(git(ctx.backlogDir, 'rev-list', '--count', `${base}..HEAD`), '1');
    assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%s'), `${ids.join(', ')}: rank ${place[0]} (bl rank)`);
    const path = /** @type {any} */ (graphOfEngine(ctx, 'rank')).path;
    assert.deepEqual(git(ctx.backlogDir, 'show', '--name-only', '--format=', 'HEAD').split('\n'), [path]);
    await pushedToOrigin(ctx.backlogDir);
    assert.equal(git(origin, 'rev-parse', 'main'), head(ctx));
  });
}

// A store write that changes a graph file adds the missing graph lines to `.gitattributes` in the
// same commit (`next/store/write.js`); this holds for bl rank too.
test('bl-next rank of several work units in a backlog whose .gitattributes lacks the graph entries makes one commit of the rank graph file and .gitattributes', async () => {
  const { ctx } = await backlog();
  git(ctx.backlogDir, 'rm', '-q', GITATTRIBUTES);
  git(ctx.backlogDir, 'commit', '-qm', 'chore: no merge driver entries');
  const base = head(ctx);
  assert.deepEqual(await ranks(ctx, 'F-3', 'S-1', 'F-2', '--after', 'F-1'), [
    { item_id: 'F-3', rank: 2 },
    { item_id: 'S-1', rank: 3 },
    { item_id: 'F-2', rank: 4 },
  ]);
  assert.equal(git(ctx.backlogDir, 'rev-list', '--count', `${base}..HEAD`), '1');
  const path = /** @type {any} */ (graphOfEngine(ctx, 'rank')).path;
  assert.deepEqual(git(ctx.backlogDir, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort(), [
    GITATTRIBUTES,
    path,
  ]);
});

test('bl-next rank of several work units that leaves the chain as it was prints the records and makes no commit', async () => {
  const { ctx } = await backlog();
  const argv = ['F-3', 'S-1', 'F-2', '--after', 'F-1'];
  const first = await ranks(ctx, ...argv);
  const base = head(ctx);
  assert.deepEqual(await ranks(ctx, ...argv), first);
  assert.equal(head(ctx), base);
  assert.equal(git(ctx.backlogDir, 'status', '--porcelain'), '');
  assert.deepEqual(chainOf(ctx), ['F-1', 'F-3', 'S-1', 'F-2']);
});

// The store write compares file text, with the file on disk and with HEAD.
test('bl-next rank of several work units that leaves the chain as it was commits a reformat of a one-line rank graph file', async () => {
  const { ctx } = await backlog();
  const path = /** @type {any} */ (graphOfEngine(ctx, 'rank')).path;
  const stored = readFileSync(join(ctx.backlogDir, path), 'utf8');
  commitFile(ctx.backlogDir, path, '["F-1","F-2","F-3"]', 'chore: the rank graph file on one line');
  const base = head(ctx);
  assert.deepEqual(await ranks(ctx, 'F-1', 'F-2', '--top'), [
    { item_id: 'F-1', rank: 1 },
    { item_id: 'F-2', rank: 2 },
  ]);
  assert.equal(git(ctx.backlogDir, 'rev-list', '--count', `${base}..HEAD`), '1');
  assert.deepEqual(git(ctx.backlogDir, 'show', '--name-only', '--format=', 'HEAD').split('\n'), [path]);
  assert.equal(readFileSync(join(ctx.backlogDir, path), 'utf8'), stored, 'the store format');
  assert.deepEqual(chainOf(ctx), ['F-1', 'F-2', 'F-3']);
});

test('bl-next rank of several work units that undoes an uncommitted edit of the chain makes no commit and leaves a clean tree', async () => {
  const { ctx } = await backlog();
  const path = /** @type {any} */ (graphOfEngine(ctx, 'rank')).path;
  writeFileSync(join(ctx.backlogDir, path), JSON.stringify(['F-3', 'F-2', 'F-1']));
  const base = head(ctx);
  assert.deepEqual(await ranks(ctx, 'F-1', 'F-2', '--top'), [
    { item_id: 'F-1', rank: 1 },
    { item_id: 'F-2', rank: 2 },
  ]);
  assert.equal(head(ctx), base);
  assert.equal(git(ctx.backlogDir, 'status', '--porcelain'), '');
  assert.deepEqual(chainOf(ctx), ['F-1', 'F-2', 'F-3']);
});

test('bl-next rank takes the ids after the option and its value too', async () => {
  const { ctx } = await backlog();
  assert.deepEqual(await ranks(ctx, '--after', 'F-1', 'F-3', 'S-1'), [
    { item_id: 'F-3', rank: 2 },
    { item_id: 'S-1', rank: 3 },
  ]);
  assert.deepEqual(chainOf(ctx), ['F-1', 'F-3', 'S-1', 'F-2']);
});

const FIVE = /^give exactly one of --top, --bottom, --before, --after, --remove$/;

for (const [what, argv, message] of /** @type {const} */ ([
  ['no option', ['F-1'], FIVE],
  ['two options', ['F-1', '--top', '--after', 'F-2'], FIVE],
  ['an unknown id', ['F-9', '--top'], /^there is no item F-9 in the backlog$/],
  ['an unknown anchor', ['F-1', '--before', 'F-9'], /^there is no item F-9 in the backlog$/],
  ['an anchor equal to the id', ['F-1', '--after', 'F-1'], /^F-1 cannot be ranked before or after itself$/],
  ['an anchor that the chain does not hold', ['F-1', '--before', 'S-1'], /^S-1 is not in the rank chain/],
  ['a remove of a unit that the chain does not hold', ['S-1', '--remove'], /^S-1 is not in the rank chain/],
  ['an unknown id among several', ['F-1', 'F-9', '--top'], /^there is no item F-9 in the backlog$/],
  ['an id given twice', ['F-1', 'F-2', 'f-1', '--top'], /^F-1 is given twice$/],
  [
    'an anchor that is one of several ids',
    ['F-2', 'F-1', '--after', 'F-1'],
    /^F-1 cannot be ranked before or after itself$/,
  ],
  [
    'a remove of several work units, one of which the chain does not hold',
    ['F-1', 'S-1', '--remove'],
    /^S-1 is not in the rank chain, so it cannot be removed$/,
  ],
])) {
  test(`bl-next rank refuses ${what}, and commits nothing`, async () => {
    const { ctx } = await backlog();
    const base = head(ctx);
    await assert.rejects(rank(ctx, ...argv), { message });
    assert.equal(head(ctx), base);
    assert.deepEqual(chainOf(ctx), ['F-1', 'F-2', 'F-3']);
  });
}

test("bl-next rank's error names exactly the options that rank.args declares", async () => {
  const { ctx } = await backlog();
  const declared = Object.keys(OPS.rank.args).filter((name) => name.startsWith('--'));
  await assert.rejects(rank(ctx, 'F-1'), { message: `give exactly one of ${declared.join(', ')}` });
});

test('bl-next rank of an item that is no work unit is refused by the not-work-unit check, and nothing is committed', async () => {
  const { ctx } = await backlog();
  await setGraph(ctx, 'containment', { 'S-1': { unit: 'F-1' } });
  const base = head(ctx);
  await assert.rejects(rank(ctx, 'S-1', '--top'), /not-work-unit[\s\S]*S-1 is no work unit: it belongs to F-1/);
  assert.equal(head(ctx), base);
  assert.equal(git(ctx.backlogDir, 'status', '--porcelain'), '');
});

test('bl-next rank of several work units, one of which is no work unit, is refused whole, and nothing is committed', async () => {
  const { ctx } = await backlog();
  await setGraph(ctx, 'containment', { 'S-1': { unit: 'F-1' } });
  const base = head(ctx);
  await assert.rejects(ranks(ctx, 'F-3', 'S-1', '--top'), /not-work-unit[\s\S]*S-1 is no work unit: it belongs to F-1/);
  assert.equal(head(ctx), base);
  assert.equal(git(ctx.backlogDir, 'status', '--porcelain'), '');
});

// An id whose entry does not change, an id that --remove takes out, and the anchor of --before or
// --after get the rule too.
for (const argv of [
  ['F-2', 'S-1', '--top'],
  ['F-2', 'S-1', '--bottom'],
  ['F-2', 'S-1', '--before', 'F-1'],
  ['F-2', 'S-1', '--after', 'F-3'],
  ['F-2', 'S-1', '--after', 'F-1'],
  ['F-2', 'S-1', '--remove'],
  ['F-3', 'F-2', '--before', 'S-1'],
  ['F-1', 'F-3', '--after', 'S-1'],
  ['F-1', 'F-2', '--before', 'S-1'],
  ['F-3', '--after', 'S-1'],
]) {
  test(`bl-next rank ${argv.join(' ')}, where S-1 keeps its place after F-2 and is no work unit, is refused whole`, async () => {
    const { ctx } = await backlog();
    await setGraph(ctx, 'containment', { 'S-1': { unit: 'F-1' } });
    // The store write refuses this chain, so the test commits the file with git, as a hand edit would.
    const path = /** @type {any} */ (graphOfEngine(ctx, 'rank')).path;
    commitFile(ctx.backlogDir, path, `${JSON.stringify(['F-1', 'F-2', 'S-1', 'F-3'])}\n`, 'chore: rank');
    const base = head(ctx);
    await assert.rejects(ranks(ctx, ...argv), /not-work-unit[\s\S]*S-1 is no work unit: it belongs to F-1/);
    assert.equal(head(ctx), base);
    assert.equal(git(ctx.backlogDir, 'status', '--porcelain'), '');
    assert.deepEqual(chainOf(ctx), ['F-1', 'F-2', 'S-1', 'F-3']);
  });
}

test('bl-next rank of a unit that has a fault is refused with the fault, and nothing is committed; a unit put beside it moves', async () => {
  const { ctx } = await backlog();
  // A key that the feature type does not declare, by a committed hand edit.
  commitFile(ctx.backlogDir, `${itemDir(ctx, 'F-2').path}/attributes.json`, '{ "bogus": true }\n', 'chore: edit');
  const base = head(ctx);
  await assert.rejects(
    rank(ctx, 'F-2', '--top'),
    (/** @type {any} */ error) =>
      error.name === 'StoreCheckError' &&
      error.message.startsWith('F-2: bl rank moves no item that has these faults:\n  F-2 attributes.json'),
  );
  await assert.rejects(ranks(ctx, 'F-3', 'F-2', '--top'), { name: 'StoreCheckError' });
  assert.equal(head(ctx), base);
  assert.equal(git(ctx.backlogDir, 'status', '--porcelain'), '');
  assert.deepEqual(await rank(ctx, 'F-3', '--before', 'F-2'), { item_id: 'F-3', rank: 2 });
  assert.deepEqual(await rank(ctx, 'F-1', '--after', 'F-2'), { item_id: 'F-1', rank: 3 });
  assert.deepEqual(chainOf(ctx), ['F-3', 'F-2', 'F-1']);
});

test('bl-next rank with an id after the value of --after is a usage error, and commits nothing', async () => {
  const { ctx } = await backlog();
  const base = head(ctx);
  const exit = await dispatch(['rank', 'F-3', '--after', 'F-1', 'S-1'], { ...ctx, ops: OPS });
  assert.deepEqual(exit, { status: 2, stdout: '', stderr: 'bl-next rank: error: unrecognized arguments: S-1\n' });
  assert.equal(head(ctx), base);
  assert.deepEqual(chainOf(ctx), ['F-1', 'F-2', 'F-3']);
});

test('bl-next rank in a backlog with no graph of the engine rank says so', async () => {
  const { ctx } = await backlog(false);
  const base = head(ctx);
  await assert.rejects(rank(ctx, 'F-1', '--top'), {
    message: 'bl rank needs the graph of the engine rank, and backlog.yaml gives none',
  });
  assert.equal(head(ctx), base);
});

test('bl-next rank with BL_HEADLESS=1 set works as without it', async (t) => {
  const { ctx } = await backlog();
  const before = process.env.BL_HEADLESS;
  process.env.BL_HEADLESS = '1';
  t.after(() => {
    if (before === undefined) delete process.env.BL_HEADLESS;
    else process.env.BL_HEADLESS = before;
  });
  assert.deepEqual(await rank(ctx, 'F-2', '--top'), { item_id: 'F-2', rank: 1 });
  assert.deepEqual(chainOf(ctx), ['F-2', 'F-1', 'F-3']);
});
