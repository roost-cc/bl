/** `bl attach` and `bl detach`: one containment edge, and the refusal of a started child. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { copies, createItems, engineBacklog } from '../../test/helpers/engine-backlog.js';
import { git } from '../../test/helpers/git.js';
import { candidates } from '../complete.js';
import { dispatch } from '../dispatch.js';
import { OPS } from './index.js';

/**
 * A backlog with `attach` and `detach` lines in `commands.yaml`, features F-1 and F-2, a draft
 * story S-1 and a started story S-2 (`in_progress`).
 */
async function buildBacklog() {
  const ctx = {
    ...engineBacklog({}, 'repos: {}\n', undefined, {
      'config/commands.yaml': [
        'attach: { op: attach, help: put an item in a parent }',
        'detach: { op: detach, help: take an item out of a parent }',
        '',
      ].join('\n'),
    }),
    ops: OPS,
  };
  const idle = (status) => ({ status, run: 'idle' });
  await createItems(ctx, [
    { type: 'feature', state: idle('draft') },
    { type: 'feature', state: idle('draft') },
    { type: 'story', state: idle('draft') },
    { type: 'story', state: idle('in_progress') },
  ]);
  return ctx;
}

/** A copy of its own of the backlog of `buildBacklog`, which the file builds once. */
const backlog = copies(buildBacklog);

/** Run `bl-next <argv>` through `dispatch`, and give its record. */
const run = async (ctx, ...argv) => /** @type {any} */ (await dispatch(argv, ctx)).result;

const head = (ctx) => git(ctx.backlogDir, 'rev-parse', 'HEAD');
const subject = (ctx) => git(ctx.backlogDir, 'log', '-1', '--format=%s');
const containment = (ctx) => {
  const path = join(ctx.backlogDir, 'graphs/containment.json');
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
};

test('bl-next attach writes the edge in the slot that takes a feature, in one commit, and gives its record', async () => {
  const ctx = await backlog();
  const base = head(ctx);
  assert.deepEqual(await run(ctx, 'attach', 's-1', 'f-1'), { item_id: 'S-1', parent: 'F-1', slot: 'unit' });
  assert.equal(git(ctx.backlogDir, 'rev-list', '--count', `${base}..HEAD`), '1');
  assert.equal(subject(ctx), 'S-1: attach to F-1 (bl attach)');
  assert.deepEqual(containment(ctx)['S-1'], { unit: 'F-1' });
});

test('a second attach of the same edge makes no commit; an attach to another feature names the holder', async () => {
  const ctx = await backlog();
  await run(ctx, 'attach', 'S-1', 'F-1');
  const base = head(ctx);
  assert.deepEqual(await run(ctx, 'attach', 'S-1', 'F-1'), { item_id: 'S-1', parent: 'F-1', slot: 'unit' });
  assert.equal(head(ctx), base, 'no commit');

  await assert.rejects(run(ctx, 'attach', 'S-1', 'F-2'), /S-1's slot unit holds F-1; detach first: bl detach S-1 F-1/);
  assert.equal(head(ctx), base, 'no commit');
  assert.deepEqual(containment(ctx)['S-1'], { unit: 'F-1' });
  assert.equal(git(ctx.backlogDir, 'status', '--porcelain'), '');
});

test('bl-next detach removes the edge in one commit; a detach from an item that does not hold it is refused', async () => {
  const ctx = await backlog();
  await run(ctx, 'attach', 'S-1', 'F-1');
  const base = head(ctx);
  await assert.rejects(run(ctx, 'detach', 'S-1', 'F-2'), /S-1 is not in F-2/);
  assert.equal(head(ctx), base, 'no commit');

  assert.deepEqual(await run(ctx, 'detach', 'S-1', 'F-1'), { item_id: 'S-1', parent: 'F-1', slot: 'unit' });
  assert.equal(git(ctx.backlogDir, 'rev-list', '--count', `${base}..HEAD`), '1');
  assert.equal(subject(ctx), 'S-1: detach from F-1 (bl detach)');
  assert.equal(containment(ctx)['S-1'], undefined);
});

test('bl-next attach and detach refuse a started child, name its status, and write nothing', async () => {
  const ctx = await backlog();
  const base = head(ctx);
  await assert.rejects(
    run(ctx, 'attach', 'S-2', 'F-1'),
    /S-2 is started \(status in_progress\); bl attach changes no started item, because its commits are on a branch/,
  );
  await assert.rejects(run(ctx, 'detach', 'S-2', 'F-1'), /S-2 is started \(status in_progress\); bl detach/);
  assert.equal(head(ctx), base, 'no commit');
  assert.equal(existsSync(join(ctx.backlogDir, 'graphs/containment.json')), false, 'no graph file');
  assert.equal(git(ctx.backlogDir, 'status', '--porcelain'), '');
});

test('bl-next attach and detach refuse an id that names no item', async () => {
  const ctx = await backlog();
  await assert.rejects(run(ctx, 'attach', 'S-1', 'F-9'), /there is no item F-9 in the backlog/);
  await assert.rejects(run(ctx, 'detach', 'S-9', 'F-1'), /there is no item S-9 in the backlog/);
});

test('bl-complete gives item ids at the child and the parent of attach and detach', async () => {
  const ctx = await backlog();
  const words = (line) => candidates(line, '', ctx).map(({ word }) => word);
  const ids = ['F-1', 'F-2', 'S-1', 'S-2'];
  for (const op of ['attach', 'detach']) {
    assert.deepEqual(words([op]), ids, `${op} <child>`);
    assert.deepEqual(words([op, 'S-1']), ids, `${op} S-1 <parent>`);
  }
});
