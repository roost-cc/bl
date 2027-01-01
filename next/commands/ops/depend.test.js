/** `bl depend`: dependency entries added and removed in one store write, and its refusals. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { itemDir } from '../../store/items.js';
import { copies, createItems, engineBacklog } from '../../test/helpers/engine-backlog.js';
import { commitFile, git } from '../../test/helpers/git.js';
import { candidates } from '../complete.js';
import { dispatch } from '../dispatch.js';
import { OPS } from './index.js';

const IMPLEMENTED = 'status == "implemented"';

/** A backlog with a `depend` line in `commands.yaml`, and the draft stories S-1, S-2 and S-3. */
async function buildBacklog() {
  const ctx = {
    ...engineBacklog({}, 'repos: {}\n', undefined, {
      'config/commands.yaml': 'depend: { op: depend, help: add or remove a dependency entry }\n',
    }),
    ops: OPS,
  };
  const idle = (status) => ({ status, run: 'idle' });
  await createItems(ctx, [
    { type: 'story', state: idle('draft') },
    { type: 'story', state: idle('draft') },
    { type: 'story', state: idle('draft') },
  ]);
  return ctx;
}

/** A copy of its own of the backlog of `buildBacklog`, which the file builds once. */
const backlog = copies(buildBacklog);

/** Run `bl-next <argv>` through `dispatch`, and give its record or records. */
const run = async (ctx, ...argv) => /** @type {any} */ (await dispatch(argv, ctx)).result;

const head = (ctx) => git(ctx.backlogDir, 'rev-parse', 'HEAD');
const subject = (ctx) => git(ctx.backlogDir, 'log', '-1', '--format=%s');
const dependency = (ctx) => {
  const path = join(ctx.backlogDir, 'graphs/dependency.json');
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
};

/** Assert that nothing was written since `base`: no commit and a clean tree. */
const unchanged = (ctx, base) => {
  assert.equal(head(ctx), base, 'no commit');
  assert.equal(git(ctx.backlogDir, 'status', '--porcelain'), '');
};

test('bl-next depend adds the entry in one commit and gives its record; a repeat makes no commit', async () => {
  const ctx = await backlog();
  const base = head(ctx);
  const record = { item_id: 'S-2', status: 'in_progress', item: 'S-1', expression: IMPLEMENTED };
  assert.deepEqual(await run(ctx, 'depend', 's-2', 'in_progress', 's-1', IMPLEMENTED), record);
  assert.equal(git(ctx.backlogDir, 'rev-list', '--count', `${base}..HEAD`), '1');
  assert.equal(subject(ctx), 'S-2: depend on S-1 before in_progress (bl depend)');
  assert.deepEqual(dependency(ctx), { 'S-2': { in_progress: [{ 'S-1': IMPLEMENTED }] } });

  const after = head(ctx);
  assert.deepEqual(await run(ctx, 'depend', 'S-2', 'in_progress', 'S-1', IMPLEMENTED), record);
  unchanged(ctx, after);
});

test('bl-next depend --remove removes every entry of the other item in one commit, one record each', async () => {
  const ctx = await backlog();
  await run(ctx, 'depend', 'S-2', 'in_progress', 'S-1', IMPLEMENTED);
  await run(ctx, 'depend', 'S-2', 'in_progress', 'S-1', 'closed');
  await run(ctx, 'depend', 'S-2', 'in_progress', 'S-3', IMPLEMENTED);
  const base = head(ctx);
  assert.deepEqual(await run(ctx, 'depend', '--remove', 'S-2', 'in_progress', 'S-1'), [
    { item_id: 'S-2', status: 'in_progress', item: 'S-1', expression: 'closed' },
    { item_id: 'S-2', status: 'in_progress', item: 'S-1', expression: IMPLEMENTED },
  ]);
  assert.equal(git(ctx.backlogDir, 'rev-list', '--count', `${base}..HEAD`), '1');
  assert.equal(subject(ctx), 'S-2: remove the entries of S-1 before in_progress (bl depend --remove)');
  assert.deepEqual(dependency(ctx), { 'S-2': { in_progress: [{ 'S-3': IMPLEMENTED }] } });

  const after = head(ctx);
  await assert.rejects(run(ctx, 'depend', '--remove', 'S-2', 'in_progress', 'S-1'), {
    message: 'S-2 has no entry of S-1 under in_progress',
  });
  unchanged(ctx, after);
});

test('an expression with --remove, or none without it, is a usage error (exit 2)', async () => {
  const ctx = await backlog();
  const base = head(ctx);
  const usage = (message) => ({ status: 2, stdout: '', stderr: `bl-next depend: error: ${message}\n` });
  assert.deepEqual(
    await dispatch(['depend', '--remove', 'S-2', 'in_progress', 'S-1', IMPLEMENTED], ctx),
    usage('--remove takes no expression'),
  );
  assert.deepEqual(
    await dispatch(['depend', 'S-2', 'in_progress', 'S-1'], ctx),
    usage('an expression is required without --remove'),
  );
  unchanged(ctx, base);
});

test('bl-next depend refuses an unknown status, a broken expression, a cycle and an id that names no item', async () => {
  const ctx = await backlog();
  await run(ctx, 'depend', 'S-1', 'in_progress', 'S-2', IMPLEMENTED);
  const base = head(ctx);
  await assert.rejects(
    run(ctx, 'depend', 'S-2', 'in_progres', 'S-1', IMPLEMENTED),
    /the type story has no status in_progres/,
  );
  await assert.rejects(run(ctx, 'depend', 'S-2', 'in_progress', 'S-3', 'status =='), /cel/);
  await assert.rejects(run(ctx, 'depend', 'S-2', 'in_progress', 'S-1', IMPLEMENTED), /S-1 → S-2 → S-1 is a cycle/);
  await assert.rejects(run(ctx, 'depend', 'S-2', 'in_progress', 'S-9', IMPLEMENTED), /there is no item S-9/);
  unchanged(ctx, base);
  assert.deepEqual(dependency(ctx), { 'S-1': { in_progress: [{ 'S-2': IMPLEMENTED }] } });
});

test('a status that names an Object.prototype property is refused as an unknown status', async () => {
  const ctx = await backlog();
  // S-1 already gates on S-2 under in_progress; S-3 gates on nothing.
  await run(ctx, 'depend', 'S-1', 'in_progress', 'S-2', IMPLEMENTED);
  const base = head(ctx);
  for (const status of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    for (const gated of ['S-1', 'S-3']) {
      await assert.rejects(run(ctx, 'depend', gated, status, 'S-2', IMPLEMENTED), {
        name: 'StoreCheckError',
        message: new RegExp(`status at /${gated}/${status}: the type story has no status ${status}$`, 'm'),
      });
      await assert.rejects(run(ctx, 'depend', '--remove', gated, status, 'S-2'), {
        message: `${gated} has no entry of S-2 under ${status}`,
      });
    }
  }
  unchanged(ctx, base);
  assert.deepEqual(dependency(ctx), { 'S-1': { in_progress: [{ 'S-2': IMPLEMENTED }] } });
});

test('bl-next depend refuses an entry while the gated item, or the open other item, has a fault; a closed other item and --remove are not checked', async () => {
  const ctx = await backlog();
  await run(ctx, 'depend', 'S-1', 'in_progress', 'S-3', IMPLEMENTED);
  // S-1 gets a key that the story type does not declare, by a committed hand edit.
  commitFile(ctx.backlogDir, `${itemDir(ctx, 'S-1').path}/attributes.json`, '{ "bogus": true }\n', 'chore: edit');
  const base = head(ctx);
  const faulty = (/** @type {string} */ lead) => ({
    name: 'StoreCheckError',
    message: new RegExp(`^${lead} has these faults:\\n  S-1 attributes\\.json`),
  });
  await assert.rejects(
    run(ctx, 'depend', 'S-1', 'in_progress', 'S-2', IMPLEMENTED),
    faulty('S-1: bl depend adds no entry while S-1 or S-2'),
  );
  await assert.rejects(
    run(ctx, 'depend', 'S-2', 'in_progress', 'S-1', IMPLEMENTED),
    faulty('S-2: bl depend adds no entry while S-2 or S-1'),
  );
  unchanged(ctx, base);
  await run(ctx, 'depend', '--remove', 'S-1', 'in_progress', 'S-3');
  assert.deepEqual(dependency(ctx), {});
  // A closed S-1 is not checked, even for a fault of no definition rule: a log line that fails its
  // schema.
  const dir = itemDir(ctx, 'S-1').path;
  const state = JSON.parse(readFileSync(join(ctx.backlogDir, dir, 'state.json'), 'utf8'));
  commitFile(ctx.backlogDir, `${dir}/state.json`, JSON.stringify({ ...state, status: 'done' }), 'chore: close');
  const log = readFileSync(join(ctx.backlogDir, dir, 'log.jsonl'), 'utf8');
  commitFile(ctx.backlogDir, `${dir}/log.jsonl`, `${log}{}\n`, 'chore: break the log');
  await run(ctx, 'depend', 'S-2', 'in_progress', 'S-1', IMPLEMENTED);
  assert.deepEqual(dependency(ctx), { 'S-2': { in_progress: [{ 'S-1': IMPLEMENTED }] } });
});

test('bl-next depend takes an other item whose status cannot be read as open, and lists its read finding as bl-validate does', async () => {
  const ctx = await backlog();
  const base = head(ctx);
  const state = join(ctx.backlogDir, itemDir(ctx, 'S-2').path, 'state.json');
  rmSync(state);
  mkdirSync(state);
  await assert.rejects(run(ctx, 'depend', 'S-1', 'in_progress', 'S-2', IMPLEMENTED), {
    name: 'StoreCheckError',
    message: /^S-1: bl depend adds no entry while S-1 or S-2 has these faults:\n {2}S-2 .*state\.json: read: EISDIR/,
  });
  // The hand edit is the only change: no commit and no graph file.
  assert.equal(head(ctx), base, 'no commit');
  assert.equal(git(ctx.backlogDir, 'status', '--porcelain'), `D ${itemDir(ctx, 'S-2').path}/state.json`);
});

test('bl-complete gives item ids at the item and the other item of depend', async () => {
  const ctx = await backlog();
  const words = (line) => candidates(line, '', ctx).map(({ word }) => word);
  const ids = ['S-1', 'S-2', 'S-3'];
  assert.deepEqual(words(['depend']), ids, 'depend <item>');
  assert.deepEqual(words(['depend', 'S-2', 'in_progress']), ids, 'depend S-2 in_progress <other>');
  assert.deepEqual(words(['depend', 'S-2']), [], 'depend S-2 <status>');
});
