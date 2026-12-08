/** `bl depend`: dependency entries added and removed in one store write, and its refusals (F-206 D1). */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { createItems, engineBacklog } from '../../test/helpers/engine-backlog.js';
import { git } from '../../test/helpers/git.js';
import { candidates } from '../complete.js';
import { dispatch } from '../dispatch.js';
import { OPS } from './index.js';

const IMPLEMENTED = 'status == "implemented"';

/** A backlog with a `depend` line in `commands.yaml`, and the draft stories S-1, S-2 and S-3. */
async function backlog() {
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

test('bl-complete gives item ids at the item and the other item of depend', async () => {
  const ctx = await backlog();
  const words = (line) => candidates(line, '', ctx).map(({ word }) => word);
  const ids = ['S-1', 'S-2', 'S-3'];
  assert.deepEqual(words(['depend']), ids, 'depend <item>');
  assert.deepEqual(words(['depend', 'S-2', 'in_progress']), ids, 'depend S-2 in_progress <other>');
  assert.deepEqual(words(['depend', 'S-2']), [], 'depend S-2 <status>');
});
