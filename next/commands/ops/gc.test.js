/** `bl gc [--dry-run]` through `dispatch`: its `--json` records and its exit status (F-206 D6). */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { STAGING_DIR, itemStagingName } from '../../lib/staging.js';
import { storeWrite } from '../../store/write.js';
import { prepareBacklog } from '../../test/helpers/prepare-backlog.js';
import { recorder } from '../../test/helpers/streams.js';
import { dispatch } from '../dispatch.js';
import { writeOutput } from '../output.js';
import { OPS } from './index.js';

/** A backlog with a `gc` line in `commands.yaml`, and a superseded story with the `.bl/tmp/` entry `entry`. */
async function backlog() {
  const b = await prepareBacklog({
    files: { 'config/commands.yaml': 'gc: { op: gc, help: remove what closed items left }\n' },
  });
  await storeWrite(b.ctx, { message: 'chore: supersede' }, (w) => {
    w.state(b.id, { status: 'superseded', run: 'idle' });
    return [];
  });
  const entry = join(b.ctx.backlogDir, STAGING_DIR, `${itemStagingName('pre-push', b.id)}-abc123`);
  mkdirSync(entry, { recursive: true });
  writeFileSync(join(entry, 'f'), 'x');
  return { ...b, entry };
}

/**
 * Run `bl-next gc <argv> --json` through `dispatch`, and give the exit status as `main` reads it
 * (the op's `status` of its records) and the printed lines.
 * @param {any} ctx
 * @param {string[]} argv
 */
async function gc(ctx, ...argv) {
  const done = /** @type {import('../dispatch.js').Run} */ (
    await dispatch(['gc', ...argv, '--json'], { ...ctx, ops: OPS })
  );
  const { stream, chunks } = recorder();
  const { name, op, args, result } = done;
  await writeOutput({ command: name, op, args, result, config: ctx.config, stdout: stream });
  const lines = chunks
    .join('')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return { status: /** @type {any} */ (op).status(result), lines };
}

test('bl-next gc --dry-run prints a would_remove record and removes nothing, and exits 0', async () => {
  const b = await backlog();
  assert.deepEqual(await gc(b.ctx, '--dry-run'), {
    status: 0,
    lines: [{ item_id: b.id, path: b.entry, action: 'would_remove', reason: null, bytes: 1 }],
  });
  assert.ok(existsSync(b.entry));
});

test('bl-next gc prints a removed record, and exits 0', async () => {
  const b = await backlog();
  assert.deepEqual(await gc(b.ctx), {
    status: 0,
    lines: [{ item_id: b.id, path: b.entry, action: 'removed', reason: null, bytes: 1 }],
  });
  assert.equal(existsSync(b.entry), false);
});

test('bl-next gc exits 1 when a removal fails', async () => {
  const b = await backlog();
  const locked = join(b.entry, 'locked');
  mkdirSync(locked);
  writeFileSync(join(locked, 'g'), 'y');
  chmodSync(locked, 0o500);
  try {
    const { status, lines } = await gc(b.ctx);
    assert.equal(status, 1);
    assert.deepEqual(
      lines.map(({ action }) => action),
      ['failed'],
    );
  } finally {
    chmodSync(locked, 0o700);
  }
});
