/**
 * The rank op (F-171 D2, Decision A2): one store write per move, one commit of the rank graph
 * file, which the store write pushes (F-153 Decision A1).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { join } from 'path';
import { checkValue } from '../../config/check.js';
import { graphOfEngine } from '../../store/graphs.js';
import { createItems, engineBacklog, setGraph, WITH_RANK } from '../../test/helpers/engine-backlog.js';
import { git } from '../../test/helpers/git.js';
import { mkTempDir } from '../../test/helpers/tempdir.js';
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
  const origin = join(mkTempDir('rank-origin-'), 'origin.git');
  git(ctx.backlogDir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(ctx.backlogDir, 'remote', 'add', 'origin', origin);
  git(ctx.backlogDir, 'push', '-q', 'origin', 'HEAD:main');
  return { ctx, origin };
}

/** Run `bl-next rank <argv>` through `dispatch`, and give its record. */
const rank = async (/** @type {any} */ ctx, /** @type {string[]} */ ...argv) =>
  /** @type {any} */ (
    /** @type {import('../dispatch.js').Run} */ (await dispatch(['rank', ...argv], { ...ctx, ops: OPS })).result
  );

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
  assert.equal(git(origin, 'rev-parse', 'main'), head(ctx), 'the store write pushed the commit (F-153 Decision A1)');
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

const FIVE = /^give exactly one of --top, --bottom, --before, --after, --remove$/;

for (const [what, argv, message] of /** @type {const} */ ([
  ['no option', ['F-1'], FIVE],
  ['two options', ['F-1', '--top', '--after', 'F-2'], FIVE],
  ['an unknown id', ['F-9', '--top'], /^there is no item F-9 in the backlog$/],
  ['an unknown anchor', ['F-1', '--before', 'F-9'], /^there is no item F-9 in the backlog$/],
  ['an anchor equal to the id', ['F-1', '--after', 'F-1'], /^F-1 cannot be ranked before or after itself$/],
  ['an anchor that the chain does not hold', ['F-1', '--before', 'S-1'], /^S-1 is not in the rank chain/],
  ['a remove of a unit that the chain does not hold', ['S-1', '--remove'], /^S-1 is not in the rank chain/],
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

test('bl-next rank in a backlog with no graph of the engine rank says so', async () => {
  const { ctx } = await backlog(false);
  const base = head(ctx);
  await assert.rejects(rank(ctx, 'F-1', '--top'), {
    message: 'bl rank needs the graph of the engine rank, and backlog.yaml gives none',
  });
  assert.equal(head(ctx), base);
});

test('bl-next rank with BL_HEADLESS=1 set works as without it (F-171 D2, 2026-12-01)', async (t) => {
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
