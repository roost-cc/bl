/**
 * The defer op: one store write sets an open finding's state to
 * `deferred`, appends it to the unit's Deferred section as a checkbox, and adds a `## bl defer`
 * block to `change.md`. Anything else is an error that names the id and changes nothing.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { join } from 'path';
import { readFindings } from '../../store/findings.js';
import { itemDir } from '../../store/items.js';
import { record } from '../../store/record.js';
import { storeWrite } from '../../store/write.js';
import { copies, createItems } from '../../test/helpers/engine-backlog.js';
import { FINDINGS, findingsBacklog } from '../../test/helpers/findings-backlog.js';
import { git } from '../../test/helpers/git.js';
import { dispatch } from '../dispatch.js';
import { recordsOf } from '../output.js';
import { OPS } from './index.js';

/** A copy of its own of the backlog of `findingsBacklog`, which the file builds once. */
const backlog = copies(findingsBacklog);

/** Run `bl-next defer <argv>` through `dispatch` (its section from `commands.yaml`), and give its records. */
const defer = async (ctx, argv) => {
  const run = /** @type {import('../dispatch.js').Run} */ (await dispatch(['defer', ...argv], { ...ctx, ops: OPS }));
  return Array.fromAsync(recordsOf(run.result));
};

test('bl-next defer F-1 R1-1 sets the state, appends the checkbox to Deferred and adds a change.md block, in one commit', async () => {
  const ctx = await backlog();
  const base = git(ctx.backlogDir, 'rev-parse', 'HEAD');
  const deferred = { ...FINDINGS[0], state: 'deferred' };
  assert.deepEqual(await defer(ctx, ['F-1', 'R1-1']), [deferred]);

  assert.equal(git(ctx.backlogDir, 'rev-parse', 'HEAD~1'), base);
  const dir = /** @type {any} */ (itemDir(ctx, 'F-1')).path;
  const changed = git(ctx.backlogDir, 'show', '--name-only', '--format=', 'HEAD').split('\n');
  for (const file of ['change.md', 'findings.json', 'index.md']) assert.ok(changed.includes(`${dir}/${file}`), file);
  assert.deepEqual(readFindings(ctx, /** @type {any} */ (itemDir(ctx, 'F-1'))), [deferred, FINDINGS[1], FINDINGS[2]]);
  assert.deepEqual(record(ctx, 'F-1').checkboxes.Deferred, [
    { checked: false, text: 'R1-1 footer.js: the date uses the server time zone' },
  ]);
  assert.equal(
    readFileSync(join(ctx.backlogDir, dir, 'change.md'), 'utf8'),
    '## bl defer\n\n- R1-1 → deferred to Deferred.\n',
  );
});

test('bl-next defer through a story defers in its unit; a finding with no file has no file in its bullet', async () => {
  const ctx = await backlog();
  await defer(ctx, ['F-1', 'R1-1']);
  await defer(ctx, ['S-1', 'R2-1']);
  assert.deepEqual(
    record(ctx, 'F-1').checkboxes.Deferred.map((c) => c.text),
    ['R1-1 footer.js: the date uses the server time zone', 'R2-1: test the empty list'],
  );
  assert.deepEqual(
    record(ctx, 'S-1').findings.map((f) => f.state),
    ['deferred', 'fixed', 'deferred'],
  );
});

test('bl-next defer of a finding whose text or file holds line breaks appends one checkbox on one line (multi_line_result_text_makes_one_bullet_and_one_title)', async () => {
  const ctx = await backlog();
  const dir = /** @type {any} */ (itemDir(ctx, 'F-1'));
  const text = 'first line\n\n- [ ] second box';
  await storeWrite(ctx, { message: 'chore: a finding over lines' }, (w) =>
    w.findings('F-1', (all) => all.map((f) => (f.id === 'R1-1' ? { ...f, text, file: 'a\nb.js' } : f))),
  );
  assert.deepEqual(await defer(ctx, ['F-1', 'R1-1']), [{ ...FINDINGS[0], text, file: 'a\nb.js', state: 'deferred' }]);
  assert.deepEqual(record(ctx, 'F-1').checkboxes.Deferred, [
    { checked: false, text: 'R1-1 a b.js: first line - [ ] second box' },
  ]);
  assert.match(
    readFileSync(join(ctx.backlogDir, dir.path, 'index.md'), 'utf8'),
    /- \[ \] R1-1 a b\.js: first line - \[ \] second box\n$/,
  );
});

test('bl-next defer of a finding that is not open, or an id the unit lacks, names the id and changes nothing', async () => {
  const ctx = await backlog();
  const [task] = await createItems(ctx, [{ type: 'task', state: { status: 'draft', run: 'idle' } }]);
  const base = git(ctx.backlogDir, 'rev-parse', 'HEAD');
  await assert.rejects(defer(ctx, ['F-1', 'R1-2']), { message: 'F-1: R1-2 is fixed, not open' });
  await assert.rejects(defer(ctx, ['F-1', 'R9-9']), { message: 'F-1 has no finding R9-9' });
  await assert.rejects(defer(ctx, ['S-2', 'R1-1']), { message: 'S-2 has no finding R1-1' });
  await assert.rejects(defer(ctx, [task, 'R1-1']), { message: `${task} has no work unit, so it has no findings` });
  await defer(ctx, ['F-1', 'R1-1']);
  const deferredBase = git(ctx.backlogDir, 'rev-parse', 'HEAD');
  await assert.rejects(defer(ctx, ['F-1', 'R1-1']), { message: 'F-1: R1-1 is deferred, not open' });
  assert.equal(git(ctx.backlogDir, 'rev-parse', 'HEAD~1'), base);
  assert.equal(git(ctx.backlogDir, 'rev-parse', 'HEAD'), deferredBase);
  assert.equal(git(ctx.backlogDir, 'status', '--porcelain'), '');
});
