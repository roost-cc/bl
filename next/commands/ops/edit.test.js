/** `bl edit <id>`: the editor on the item's index.md, then the findings of `bl-validate <id>` (F-206 D3). */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'fs';
import { delimiter, join } from 'path';
import { createItems } from '../../test/helpers/engine-backlog.js';
import { fakeAgentPath } from '../../test/helpers/fake-agent.js';
import { mkTempDir } from '../../test/helpers/tempdir.js';
import { blNextOn, utopBacklog } from '../../test/helpers/utop-backlog.js';
import { commandLines } from '../../store/history.js';
import { DOCUMENT } from '../../store/document.js';
import { itemDir } from '../../store/items.js';
import { SHELL } from '../terminal.js';

/**
 * A fake editor: it writes its working directory to `<dir>/cwd` and appends
 * `$APPEND` to its first argument.
 * @param {string} name  the file name of the script
 */
function fakeEditor(name = 'editor') {
  const dir = mkTempDir('bl-edit-');
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\npwd > '${join(dir, 'cwd')}'\nprintf '%s' "$APPEND" >> "$1"\n`);
  chmodSync(path, 0o755);
  return { dir, path, cwd: () => readFileSync(join(dir, 'cwd'), 'utf8').trim() };
}

/** A uTop backlog with an `edit` line in `commands.yaml`, and the draft story S-1. */
async function backlog() {
  const ctx = utopBacklog({ commands: 'edit: { op: edit, help: edit an item }\n' });
  await createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'idle' } }]);
  return { ctx, document: join(ctx.backlogDir, /** @type {any} */ (itemDir(ctx, 'S-1')).path, DOCUMENT) };
}

test('bl-next edit S-1 runs $VISUAL on its index.md in the backlog root, and prints nothing with no finding', async () => {
  const { ctx, document } = await backlog();
  const before = readFileSync(document, 'utf8');
  const editor = fakeEditor();
  const run = await blNextOn(ctx, ['edit', 'S-1'], { VISUAL: editor.path, APPEND: 'One more line.\n' });
  assert.deepEqual([run.status, run.stdout, run.stderr], [0, '', '']);
  assert.equal(readFileSync(document, 'utf8'), `${before}One more line.\n`);
  assert.equal(editor.cwd(), ctx.backlogDir);
  const shells = commandLines(ctx.backlogDir).filter(({ argv }) => argv.includes(editor.path) || argv[0] === SHELL);
  assert.deepEqual(shells, [], 'the editor is not in the command history');
});

test('bl-next edit S-1 gives the finding of bl-validate S-1 when the edit breaks the document, and exits 1', async () => {
  const { ctx } = await backlog();
  const editor = fakeEditor();
  const env = { VISUAL: editor.path, APPEND: '\n## Bogus Section\n\nText.\n' };
  const run = await blNextOn(ctx, ['edit', 'S-1', '--json'], env);
  assert.equal(run.stderr, '');
  assert.equal(run.status, 1);
  const validate = await blNextOn(ctx, ['edit', 'S-1', '--json'], { VISUAL: 'true' });
  assert.equal(validate.stdout, run.stdout, 'the same finding again, with no edit');
  const records = run.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(records.length, 1, run.stdout);
  assert.deepEqual(Object.keys(records[0]), ['where', 'rule', 'message']);
  assert.equal(records[0].where, 'S-1');
});

test('bl-next edit runs $EDITOR when $VISUAL is empty, and vi when both are empty', async () => {
  const { ctx, document } = await backlog();
  const before = readFileSync(document, 'utf8');
  const editor = fakeEditor();
  const byEditor = await blNextOn(ctx, ['edit', 'S-1'], { VISUAL: '', EDITOR: editor.path, APPEND: 'A.\n' });
  assert.deepEqual([byEditor.status, byEditor.stderr], [0, '']);
  assert.equal(readFileSync(document, 'utf8'), `${before}A.\n`);

  const vi = fakeEditor('vi');
  const PATH = `${vi.dir}${delimiter}${fakeAgentPath('claude', 'codex')}`;
  const byVi = await blNextOn(ctx, ['edit', 'S-1'], { VISUAL: '', EDITOR: '', PATH, APPEND: 'B.\n' });
  assert.deepEqual([byVi.status, byVi.stderr], [0, '']);
  assert.equal(readFileSync(document, 'utf8'), `${before}A.\nB.\n`);
  assert.ok(existsSync(join(vi.dir, 'cwd')), 'vi ran');
});

test('bl-next edit reads $VISUAL as a command line with its quotes: a quoted path with a space, and arguments', async () => {
  const { ctx, document } = await backlog();
  const before = readFileSync(document, 'utf8');
  const editor = fakeEditor('my editor');
  // The fake editor appends to its first argument, so the wrapper `sh -c '...' wrap` drops `--wait` first.
  const VISUAL = `sh -c 'shift; exec "$0" "$@"' '${editor.path}' --wait`;
  const run = await blNextOn(ctx, ['edit', 'S-1'], { VISUAL, APPEND: 'C.\n' });
  assert.deepEqual([run.status, run.stderr], [0, '']);
  assert.equal(readFileSync(document, 'utf8'), `${before}C.\n`);
});

test('bl-next edit ends with "the editor exited <status>" when the editor fails, and runs no check', async () => {
  const { ctx, document } = await backlog();
  // A broken document: the check would give a finding, so an empty stdout shows that none ran.
  writeFileSync(document, `${readFileSync(document, 'utf8')}\n## Bogus Section\n\nText.\n`);
  const run = await blNextOn(ctx, ['edit', 'S-1', '--json'], { VISUAL: 'false' });
  assert.deepEqual([run.status, run.stdout, run.stderr], [1, '', 'bl-next: the editor exited 1\n']);
});
