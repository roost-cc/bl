/**
 * The backlog_plugin op: `bl format` and `bl lint` run their stage once per Markdown
 * file of the named items and paths, give one record per file, and exit with the worst status.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { setTimeout as delay } from 'timers/promises';
import { fileURLToPath } from 'url';
import { checkValue } from '../../config/check.js';
import { LOCK_FILE } from '../../lib/lock.js';
import { contextCopies, createItems } from '../../test/helpers/engine-backlog.js';
import { holdLock } from '../../test/helpers/hold-lock.js';
import { mkTempDir } from '../../test/helpers/tempdir.js';
import { blNextOn, utopBacklog } from '../../test/helpers/utop-backlog.js';
import { dispatch } from '../dispatch.js';
import { OPS } from './index.js';

const KERNEL_LOCK = fileURLToPath(new URL('../../lib/kernel-lock.js', import.meta.url));

const COMMANDS = [
  'format: { op: backlog_plugin, args: [backlog.format], help: format backlog Markdown }',
  'lint: { op: backlog_plugin, args: [backlog.lint], help: lint backlog Markdown }',
  '',
].join('\n');

/**
 * A committed backlog with the `format` and `lint` lines, the stages `format` and `lint` (YAML
 * values), one story, and `docs/a.md`, `docs/b.md`, `docs/c.txt` and `roadmap.md`.
 * @param {{ format?: string, lint?: string }} stages
 */
async function backlog({ format = 'none', lint = 'none' }) {
  const ctx = utopBacklog({
    commands: COMMANDS,
    backlogYaml: `plugin_registry: { stages: { backlog.format: ${format}, backlog.lint: ${lint} } }\n`,
    files: { 'docs/a.md': '# a\n', 'docs/b.md': '# b\n', 'docs/c.txt': 'c\n', 'roadmap.md': '# roadmap\n' },
  });
  const [id] = await createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'idle' } }]);
  return { ctx, id };
}

/** The `backlog` whose format stage appends `formatted`, which the file builds once: a copy of its own for each call. */
const formatting = contextCopies(() => backlog({ format: `'printf "formatted\\n" >> {{path}}'` }));

/**
 * A command that appends `<path> held|free` to a new log file, by whether a process holds the
 * backlog lock while it runs, and the log.
 */
function lockProbe() {
  const dir = mkTempDir('backlog-plugin-probe-');
  const script = join(dir, 'probe.mjs');
  const log = join(dir, 'LOG');
  writeFileSync(
    script,
    [
      `import { appendFileSync } from 'fs';`,
      `import { holderOf } from ${JSON.stringify(KERNEL_LOCK)};`,
      'const [log, path] = process.argv.slice(2);',
      "appendFileSync(log, `${path} ${holderOf('.bl/lock/backlog.lock') === null ? 'free' : 'held'}\\n`);",
      '',
    ].join('\n'),
  );
  return {
    command: `'node ${script} ${log} {{path}}'`,
    lines: () => readFileSync(log, 'utf8').split('\n').slice(0, -1),
  };
}

/** Run `bl-next <argv>` through `dispatch`. */
const run = async (/** @type {any} */ ctx, /** @type {string[]} */ ...argv) =>
  /** @type {any} */ (await dispatch(argv, { ...ctx, ops: OPS }));

test('bl-next format <id> --path runs backlog.format on every Markdown file of the item and the paths, under the backlog lock', async () => {
  const probe = lockProbe();
  const { ctx, id } = await backlog({ format: probe.command });
  const { result } = await run(ctx, 'format', id, '--path', 'docs', '--path', 'roadmap.md');
  const itemFiles = result
    .map((/** @type {any} */ r) => r.path)
    .filter((/** @type {string} */ p) => !p.startsWith('docs/') && p !== 'roadmap.md');
  assert.ok(itemFiles.length > 0, 'the item has Markdown files');
  const files = [...itemFiles, 'docs/a.md', 'docs/b.md', 'roadmap.md'].sort();
  assert.deepEqual(
    result,
    files.map((path) => ({ stage: 'backlog.format', path, status: 0, note: null })),
  );
  for (const record of result) assert.deepEqual(checkValue(OPS.backlog_plugin.schema, record), []);
  assert.deepEqual(
    probe.lines(),
    files.map((path) => `${path} held`),
  );
  assert.equal(OPS.backlog_plugin.status?.(result), 0);
});

test('bl-next lint runs backlog.lint with no lock held, and bl-next format with backlog.format none runs nothing', async () => {
  const probe = lockProbe();
  const { ctx } = await backlog({ lint: probe.command });
  const { result } = await run(ctx, 'lint', '--path', 'docs');
  assert.deepEqual(
    result.map((/** @type {any} */ r) => [r.stage, r.path]),
    [
      ['backlog.lint', 'docs/a.md'],
      ['backlog.lint', 'docs/b.md'],
    ],
  );
  assert.deepEqual(probe.lines(), ['docs/a.md free', 'docs/b.md free']);
  assert.deepEqual((await run(ctx, 'format', '--path', 'docs')).result, []);
  assert.equal(OPS.backlog_plugin.status?.([]), 0);
});

test('bl-next lint --json prints a record per file as JSON Lines and exits with the worst status', async () => {
  const lint = `'test {{path}} != docs/b.md || { echo b is bad >&2; exit 3; }'`;
  const { ctx } = await backlog({ lint });
  const out = await blNextOn(ctx, ['lint', '--path', 'docs', '--json']);
  assert.equal(out.stderr, 'b is bad\n', "the command's own stderr");
  assert.equal(out.status, 3);
  assert.deepEqual(
    out.stdout
      .split('\n')
      .slice(0, -1)
      .map((line) => JSON.parse(line)),
    [
      { stage: 'backlog.lint', path: 'docs/a.md', status: 0, note: null },
      { stage: 'backlog.lint', path: 'docs/b.md', status: 3, note: 'b is bad' },
    ],
  );
});

test('bl-next lint with a command that is not found prints every record, then exits 127', async () => {
  const { ctx } = await backlog({ lint: "'no-such-linter-xyz {{path}}'" });
  const out = await blNextOn(ctx, ['lint', '--path', 'docs', '--json']);
  assert.equal(out.status, 127);
  const records = out.stdout
    .split('\n')
    .slice(0, -1)
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    records.map((/** @type {any} */ r) => [r.path, r.status]),
    [
      ['docs/a.md', 127],
      ['docs/b.md', 127],
    ],
  );
  assert.match(records[0].note, /no-such-linter-xyz.*not found/);
});

test('bl-next format leaves a file that a link in the backlog points to outside it as it is', async () => {
  const { ctx } = await formatting();
  const outside = join(mkTempDir('backlog-plugin-outside-'), 'external.md');
  writeFileSync(outside, '# external\n');
  symlinkSync(outside, join(ctx.backlogDir, 'docs/link.md'));
  for (const path of ['docs', 'docs/link.md']) {
    const { result } = await run(ctx, 'format', '--path', path);
    assert.ok(!result.some((/** @type {any} */ r) => r.path === 'docs/link.md'), path);
  }
  assert.equal(readFileSync(outside, 'utf8'), '# external\n');
});

test('backlog_plugin_format_lists_files_after_lock', async () => {
  const { ctx } = await formatting();
  const outside = join(mkTempDir('backlog-plugin-outside-'), 'external.md');
  writeFileSync(outside, '# external\n');
  const lock = holdLock(join(ctx.backlogDir, LOCK_FILE));
  const pending = run(ctx, 'format', '--path', 'docs');
  await delay(200);
  // While the op waits for the lock: a file is created, one deleted, one replaced by a link out.
  writeFileSync(join(ctx.backlogDir, 'docs/new.md'), '# new\n');
  rmSync(join(ctx.backlogDir, 'docs/b.md'));
  rmSync(join(ctx.backlogDir, 'docs/a.md'));
  symlinkSync(outside, join(ctx.backlogDir, 'docs/a.md'));
  lock.release();
  const { result } = await pending;
  assert.deepEqual(result, [{ stage: 'backlog.format', path: 'docs/new.md', status: 0, note: null }]);
  assert.equal(readFileSync(join(ctx.backlogDir, 'docs/new.md'), 'utf8'), '# new\nformatted\n');
  assert.equal(readFileSync(outside, 'utf8'), '# external\n');
});

test('bl-next format with no id and no --path, or with a refused --path, is a usage error, exit 2', async () => {
  const { ctx, id } = await backlog({});
  const none = await blNextOn(ctx, ['format']);
  assert.equal(none.status, 2);
  assert.equal(none.stdout, '');
  assert.equal(none.stderr, 'bl-next format: error: give at least one item id or --path\n');
  const refused = await run(ctx, 'lint', '--path', '/etc');
  assert.equal(refused.status, 2);
  assert.equal(refused.stderr, "bl-next lint: error: --path '/etc' is absolute, not relative to the backlog\n");
  const inside = await run(ctx, 'lint', '--path', `stories/${id}`);
  assert.equal(inside.status, 2);
  // An item that does not exist is an error of the op, not a usage error.
  await assert.rejects(run(ctx, 'lint', 'S-99'), /there is no item S-99/);
});
