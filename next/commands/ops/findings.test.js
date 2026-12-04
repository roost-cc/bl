/**
 * The findings op (F-142 D3): the findings of the item's work unit, in file order, and with
 * `--open` only the open ones.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkValue } from '../../config/check.js';
import { FINDINGS, findingsBacklog } from '../../test/helpers/findings-backlog.js';
import { dispatch } from '../dispatch.js';
import { OPS } from './index.js';
import { findings as op } from './findings.js';

/** Run `bl-next findings <argv>` through `dispatch`, and give its records. */
const findings = async (ctx, argv) => {
  const run = /** @type {import('../dispatch.js').Run} */ (await dispatch(['findings', ...argv], { ...ctx, ops: OPS }));
  return Array.fromAsync(/** @type {any} */ (run.result));
};

test("bl-next findings of a story in F-1 gives F-1's findings in file order, each valid against the op's schema", async () => {
  const ctx = await findingsBacklog();
  const records = await findings(ctx, ['S-1']);
  assert.deepEqual(records, FINDINGS);
  for (const record of records) assert.deepEqual(checkValue(op.schema, record), [], record.id);
  assert.deepEqual(await findings(ctx, ['F-1']), FINDINGS);
});

test('bl-next findings --open keeps only the findings with state open', async () => {
  const ctx = await findingsBacklog();
  assert.deepEqual(
    (await findings(ctx, ['S-1', '--open'])).map((f) => f.id),
    ['R1-1', 'R2-1'],
  );
});

test('bl-next findings of an item with no findings gives no records; an unknown item names it', async () => {
  const ctx = await findingsBacklog();
  assert.deepEqual(await findings(ctx, ['S-2']), []);
  await assert.rejects(findings(ctx, ['S-99']), { message: 'there is no item S-99 in the backlog' });
});
