/**
 * The list op (F-150 D1): candidates, records, the filters `--id`, `--type`, `--under`, `--all` and
 * `--grep`, and the default order, on items of the uTop flow set; and the `--id` command lines
 * `view`, `state`, `which` and `change` run as `bl-next` processes through their views.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { checkValue } from '../../config/check.js';
import { itemDir } from '../../store/items.js';
import { createItems, engineBacklog, setGraph } from '../../test/helpers/engine-backlog.js';
import { fakeAgentPath } from '../../test/helpers/fake-agent.js';
import { git } from '../../test/helpers/git.js';
import { spawnToFiles } from '../../test/helpers/spawn-files.js';
import { blNextEnv, utopBacklog } from '../../test/helpers/utop-backlog.js';
import { dispatch } from '../dispatch.js';
import { OPS } from './index.js';

const OPEN = { status: 'draft', run: 'idle' };
const DONE = { status: 'done', run: 'idle' };

/**
 * A backlog with a `list` line and these items: F-1; S-1 to S-10, of which S-2 and S-4 are done;
 * T-1 under S-1, which is under F-1; and T-2, done.
 */
async function backlog() {
  const ctx = engineBacklog({}, 'repos: {}\n', undefined, {
    'config/commands.yaml': 'list: { op: list, help: list the items }\n',
  });
  const stories = Array.from({ length: 10 }, (_, i) => ({ type: 'story', state: i === 1 || i === 3 ? DONE : OPEN }));
  // Made out of id order, so the records' order is the op's.
  await createItems(ctx, [
    { type: 'task', state: OPEN },
    { type: 'task', state: DONE },
  ]);
  await createItems(ctx, stories);
  await createItems(ctx, [{ type: 'feature', state: OPEN }]);
  await setGraph(ctx, 'containment', { 'S-1': { unit: 'F-1' }, 'T-1': { parent: 'S-1' } });
  return ctx;
}

/** Run `bl-next list <argv>` through `dispatch`, and give the ids of its records. */
const ids = async (ctx, argv) => (await records(ctx, argv)).map((record) => record.item_id);

/** Run `bl-next list <argv>` through `dispatch`, and give its records. */
const records = async (ctx, argv) => {
  const run = /** @type {import('../dispatch.js').Run} */ (await dispatch(['list', ...argv], { ...ctx, ops: OPS }));
  return Array.fromAsync(/** @type {any} */ (run.result));
};

const STORIES = ['S-1', 'S-3', 'S-5', 'S-6', 'S-7', 'S-8', 'S-9', 'S-10'];

test('bl-next list gives one record per open item, each valid against the record schema, by id_prefix then id_number', async () => {
  const ctx = await backlog();
  const all = await records(ctx, []);
  assert.deepEqual(
    all.map((record) => record.item_id),
    ['F-1', ...STORIES, 'T-1'],
  );
  for (const record of all) assert.deepEqual(checkValue(OPS.list.schema, record), [], record.item_id);
  assert.ok(all.every((record) => record.closed === false));
});

test('bl-next list --id gives the named items, closed or not, each once; an unknown id names it', async () => {
  const ctx = await backlog();
  assert.deepEqual(await ids(ctx, ['--id', 'S-2', 'S-1', 's-2']), ['S-1', 'S-2']);
  await assert.rejects(ids(ctx, ['--id', 'S-1', 'S-99']), { message: 'there is no item S-99 in the backlog' });
});

test('bl-next list --all keeps closed items', async () => {
  const ctx = await backlog();
  assert.deepEqual(await ids(ctx, ['--all']), [
    'F-1',
    ...['S-1', 'S-2', 'S-3', 'S-4', 'S-5', 'S-6', 'S-7', 'S-8', 'S-9', 'S-10'],
    'T-1',
    'T-2',
  ]);
});

test('bl-next list --type, --under and --grep each select, and given together every one must match', async () => {
  const ctx = await backlog();
  assert.deepEqual(await ids(ctx, ['--type', 'story']), STORIES);
  assert.deepEqual(await ids(ctx, ['--type', 'task', 'feature']), ['F-1', 'T-1']);
  assert.deepEqual(await ids(ctx, ['--under', 'F-1']), ['S-1', 'T-1']);
  assert.deepEqual(await ids(ctx, ['--under', 'S-1']), ['T-1']);
  assert.deepEqual(await ids(ctx, ['--grep', '^# \\w+ 1$']), ['F-1', 'S-1', 'T-1']);
  assert.deepEqual(await ids(ctx, ['--under', 'F-1', '--type', 'story']), ['S-1']);
  assert.deepEqual(await ids(ctx, ['--under', 'F-1', '--grep', '^# task']), ['T-1']);
  assert.deepEqual(await ids(ctx, ['--type', 'story', '--grep', '^# task']), []);
  // --all and --id meet the other filters too.
  assert.deepEqual(await ids(ctx, ['--all', '--type', 'task']), ['T-1', 'T-2']);
  assert.deepEqual(await ids(ctx, ['--id', 'S-1', 'S-2', 'T-1', '--type', 'story']), ['S-1', 'S-2']);
});

test('bl-next list --type with an unknown type lists the item types; --under an unknown id names it', async () => {
  const ctx = await backlog();
  await assert.rejects(ids(ctx, ['--type', 'story', 'epic']), {
    message: "'epic' is not an item type; the item types are feature, story, task",
  });
  await assert.rejects(ids(ctx, ['--under', 'F-9']), { message: 'there is no item F-9 in the backlog' });
});

// ---------------------------------------------------------------------------
// bl-next as a process: the --id command lines and their views, and an invalid --grep
// ---------------------------------------------------------------------------

/** bl-next with the fake steps of the uTop flow set, which its flow set needs. */
const WITH_UTOP_STEPS = fileURLToPath(new URL('../../test/helpers/bl-next-utop-steps.js', import.meta.url));

const COMMANDS = `list: { op: list, help: list the items }
view: { op: list, args: [--id], help: show an item }
state: { op: list, args: [--id], help: the state of an item }
which: { op: list, args: [--id], help: the path of an item's index.md }
change: { op: list, args: [--id], help: the change document of an item's work unit }
`;

const VIEWS = `view: { template: "{{title}} ({{status}})" }
state: { template: "{{item_id}}: {{status}}, {{run}}" }
which: { template: "{{path}}" }
change: { template: "{{change}}" }
`;

/** Run `bl-next <argv>` on the backlog of `ctx`, with a fake claude and codex for the start check. */
const blNext = (/** @type {any} */ ctx, /** @type {string[]} */ argv) => {
  const home = dirname(ctx.backlogDir);
  const env = blNextEnv(home, { BL_BACKLOG_DIR: ctx.backlogDir, PATH: fakeAgentPath('claude', 'codex') });
  return spawnToFiles(process.execPath, [WITH_UTOP_STEPS, ...argv], { cwd: home, env }).closed;
};

test('bl-next view, state, which and change S-1 print the item through each view, also for a closed item', async () => {
  const ctx = utopBacklog({ commands: COMMANDS, files: { 'config/views.yaml': VIEWS } });
  const [open, done] = await createItems(ctx, [
    { type: 'story', state: OPEN },
    { type: 'story', state: DONE },
  ]);
  const dir = itemDir(ctx, done).path;
  writeFileSync(join(ctx.backlogDir, dir, 'change.md'), '# The change\n');
  git(ctx.backlogDir, 'add', '.');
  git(ctx.backlogDir, 'commit', '-q', '-m', 'change');
  const printed = async (/** @type {string[]} */ argv) => {
    const { status, stdout, stderr } = await blNext(ctx, argv);
    assert.equal(stderr, '', argv.join(' '));
    assert.equal(status, 0, argv.join(' '));
    return stdout;
  };
  assert.equal(await printed(['view', open]), 'story 1 (draft)\n');
  assert.equal(await printed(['state', open]), `${open}: draft, idle\n`);
  assert.equal(await printed(['which', open]), `${join(ctx.backlogDir, itemDir(ctx, open).path, 'index.md')}\n`);
  assert.equal(await printed(['view', done]), 'story 2 (done)\n');
  assert.equal(await printed(['state', done]), `${done}: done, idle\n`);
  assert.equal(await printed(['which', done]), `${join(ctx.backlogDir, dir, 'index.md')}\n`);
  assert.equal(await printed(['change', done]), '# The change\n');
});

test('bl-next list --grep with an invalid regex exits 1 with one line that names --grep', async () => {
  const ctx = utopBacklog({ commands: COMMANDS });
  const { status, stdout, stderr } = await blNext(ctx, ['list', '--grep', '(']);
  assert.equal(stderr, 'bl-next: --grep: Invalid regular expression: /(/m: Unterminated group\n');
  assert.equal(status, 1);
  assert.equal(stdout, '');
});
