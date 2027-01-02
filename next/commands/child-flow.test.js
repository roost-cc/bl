/**
 * `bl-child <parent> <entry> <child>`: one entry of a child's flow for its parent, as a process
 * on a uTop backlog, through `bl-child-utop-steps.js`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { BL_CHILD_PATH } from '../lib/child.js';
import { itemHolder } from '../lib/lock.js';
import { itemDir } from '../store/items.js';
import { storeWrite } from '../store/write.js';
import { contextCopies, createItems } from '../test/helpers/engine-backlog.js';
import { fakeAgentPath } from '../test/helpers/fake-agent.js';
import { fakeTmux } from '../test/helpers/fake-tmux.js';
import { git } from '../test/helpers/git.js';
import { spawnToFiles } from '../test/helpers/spawn-files.js';
import { BL_CHILD_STEPS } from '../test/helpers/utop-process-steps.js';
import { TASK_SUPERSEDE } from '../test/helpers/flow-fixture.js';
import { blNextEnv, utopBacklog } from '../test/helpers/utop-backlog.js';
import { waitUntil } from '../test/helpers/wait-until.js';
import { dispatch } from './dispatch.js';
import { OPS } from './ops/index.js';

/** bl-child with the catalogue `BL_CHILD_STEPS`: uTop's fake steps with the real steps of a child's path. */
const WITH_UTOP_STEPS = join(import.meta.dirname, '..', 'test', 'helpers', 'bl-child-utop-steps.js');

/**
 * The uTop flow set with its task flow replaced. Each entry starts at its own box: `pass`
 * succeeds, `hold` is a wait box, `probe` asserts `has_terminal()`, and `crash` asserts a
 * condition whose evaluation throws, which is a crash.
 */
const TASK_FLOW = [
  'flows:',
  '  task:',
  '    entries:',
  '      pass: { from: [draft], start: pass }',
  '      run: { from: [draft], start: hold }',
  '      probe: { from: [draft], start: probe }',
  '      crash: { from: [draft], start: crash }',
  TASK_SUPERSEDE.entry,
  '    steps:',
  TASK_SUPERSEDE.step,
  '      pass: { use: succeed, success: { status: done, next: stop } }',
  '      hold: { use: operator_session, success: { status: done, next: stop }, failure: { status: superseded, next: stop } }',
  "      probe: { use: assert, with: ['has_terminal()'], success: { status: done, next: stop }, failure: { status: superseded, next: stop } }",
  '      crash: { use: assert, with: [\'int("x") == 1\'], success: { status: done, next: stop }, failure: { status: superseded, next: stop } }',
  '',
].join('\n');

/**
 * A uTop backlog with `TASK_FLOW`, a `run` line and an `outcome` line, and a feature, the parent
 * of each run. With a `title`, the `run` line has it, and a `pass` line with it is added.
 * @param {string} [title]
 */
async function buildBacklog(title) {
  const titled = title === undefined ? '' : `, title: '${title}'`;
  const pass = title === undefined ? '' : `pass: { entry: pass, help: pass an item${titled} }\n`;
  const ctx = utopBacklog({
    flows: { 'task.yaml': TASK_FLOW },
    commands: `run: { entry: run, help: run an item${titled} }\n${pass}outcome: { op: outcome, help: record an outcome }\n`,
    catalogue: BL_CHILD_STEPS,
  });
  const [parent] = await createItems(ctx, [{ type: 'feature', state: { status: 'in_progress', run: 'idle' } }]);
  return { ctx, parent };
}

/** The backlog of `buildBacklog` with no title, which the file builds once: a copy of its own for each call. */
const untitled = contextCopies(() => buildBacklog());

/**
 * The backlog of `buildBacklog`: a copy of the one build with no `title`, else a build of its own.
 * @param {string} [title]
 */
const backlog = (title) => (title === undefined ? untitled() : buildBacklog(title));

/** The containment slot that names a type's parent (`engine-backlog.js`). */
const SLOT = { story: 'unit', task: 'parent' };

/** Make one item of `type` with `state`, a child of `parent` in the containment graph, and give its id. */
const item = async (ctx, type, state, parent) => {
  const [id] = await createItems(ctx, [{ type, state }]);
  await storeWrite(ctx, { message: 'chore: containment' }, (w) =>
    w.graph('containment', (value) => ({ ...value, [id]: { [SLOT[type]]: parent } })),
  );
  return id;
};

/** A copy of the untitled backlog with one draft task, a child of its feature, which the file builds once. */
const draftTask = contextCopies(async () => {
  const { ctx, parent } = await untitled();
  return { ctx, parent, id: await item(ctx, 'task', { status: 'draft', run: 'idle' }, parent) };
});

/**
 * Start `bl-child <argv>` on the backlog of `ctx` from its fixture home; `bin` is the program, and
 * `extra` adds to the environment.
 */
const blChild = (ctx, argv, bin = WITH_UTOP_STEPS, extra = {}) => {
  const home = dirname(ctx.backlogDir);
  const env = blNextEnv(home, { BL_BACKLOG_DIR: ctx.backlogDir, PATH: fakeAgentPath('claude', 'codex'), ...extra });
  return spawnToFiles(process.execPath, [bin, ...argv], { cwd: home, env });
};

/** The item's committed log entries and state. */
const stored = (ctx, id) => {
  const show = (/** @type {string} */ file) => git(ctx.backlogDir, 'show', `HEAD:${itemDir(ctx, id).path}/${file}`);
  return {
    log: show('log.jsonl')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
    state: JSON.parse(show('state.json')),
  };
};

test('bl-child <parent> <entry> <child> runs the entry: the flow_start names the entry and by: <parent>, it exits 0 and prints nothing on stdout', async () => {
  const { ctx, parent, id } = await draftTask();
  const { status, stdout, stderr } = await blChild(ctx, [parent, 'pass', id]).closed;
  assert.equal(stderr, '');
  assert.equal(status, 0);
  assert.equal(stdout, '');
  const { log, state } = stored(ctx, id);
  const starts = log.filter(({ event }) => event === 'flow_start');
  assert.deepEqual(
    starts.map(({ entry, by }) => ({ entry, by })),
    [{ entry: 'pass', by: parent }],
  );
  assert.deepEqual(state, { status: 'done', run: 'idle' });
});

test('bl-child sets no tab title, also when the line of its entry has one', async () => {
  const { ctx, parent } = await backlog('{{status}} {{id}}');
  const id = await item(ctx, 'task', { status: 'draft', run: 'idle' }, parent);
  const fake = fakeTmux();
  const { status } = await blChild(
    ctx,
    [parent, 'pass', id],
    WITH_UTOP_STEPS,
    fake.env(fakeAgentPath('claude', 'codex')),
  ).closed;
  assert.equal(status, 0);
  assert.deepEqual(fake.calls(), []);
});

test('bl-child suspends at a wait box and holds the item lock; after bl outcome for the box it goes on and exits 0 at the end of the flow', async (t) => {
  const { ctx, parent, id } = await draftTask();
  const run = blChild(ctx, [parent, 'run', id]);
  t.after(() => run.child.kill('SIGKILL'));
  const line = `${id}: suspended at waiting: hold`;
  await waitUntil(
    () => (itemHolder(ctx.backlogDir, id) === run.child.pid && run.read().stderr.includes(line) ? true : undefined),
    line,
  );
  assert.deepEqual(stored(ctx, id).state, { status: 'draft', run: 'waiting: hold' });

  // The commit of the op wakes the process: no signal.
  const outcome = /** @type {any} */ (await dispatch(['outcome', id, 'success'], { ...ctx, ops: OPS }));
  await Array.fromAsync(outcome.result);
  const { status, stdout } = await run.closed;
  assert.equal(status, 0);
  assert.equal(stdout, '');
  assert.equal(itemHolder(ctx.backlogDir, id), null);
  assert.deepEqual(stored(ctx, id).state, { status: 'done', run: 'idle' });
});

test('in bl-child, has_terminal() is false, and an interactive step does not start: the invocation ends idle with that box next', async () => {
  const { ctx, parent, id: task } = await draftTask();
  const probe = await blChild(ctx, [parent, 'probe', task]).closed;
  assert.equal(probe.status, 0, probe.stderr);
  assert.equal(probe.stdout, '');
  assert.equal(stored(ctx, task).state.status, 'superseded', 'has_terminal() was false');

  // refine is an agent box of mode: interactive (defined-steps.yaml).
  const story = await item(ctx, 'story', { status: 'draft', run: 'idle' }, parent);
  const refine = await blChild(ctx, [parent, 'refine', story]).closed;
  assert.equal(refine.status, 0, refine.stderr);
  assert.equal(refine.stdout, '');
  assert.ok(refine.stderr.includes('refine: no terminal for the interactive step refine'), refine.stderr);
  assert.deepEqual(stored(ctx, story).state, { status: 'draft', run: 'idle', next: 'refine' });
  assert.ok(!stored(ctx, story).log.some(({ event }) => event === 'usage'));
});

test('bl-child exits 1 with one stderr line bl-child: <message> on a refused entry and on a crash, and prints nothing on stdout', async () => {
  const { ctx, parent } = await backlog();
  const story = await item(ctx, 'story', { status: 'draft', run: 'idle' }, parent);
  const base = git(ctx.backlogDir, 'rev-parse', 'HEAD');
  const refused = await blChild(ctx, [parent, 'run', story]).closed;
  assert.equal(refused.status, 1);
  assert.equal(refused.stdout, '');
  assert.equal(
    refused.stderr,
    `bl-child: ${story}: the entry run is refused: the status is draft; it starts only from refined\n`,
  );
  assert.equal(git(ctx.backlogDir, 'rev-parse', 'HEAD'), base);

  const task = await item(ctx, 'task', { status: 'draft', run: 'idle' }, parent);
  const crash = await blChild(ctx, [parent, 'crash', task]).closed;
  assert.equal(crash.status, 1);
  assert.equal(crash.stdout, '');
  assert.match(crash.stderr, /^bl-child: [^\n]+\n$/);
  assert.ok(crash.stderr.includes('int("x") == 1'), crash.stderr);
  assert.equal(stored(ctx, task).state.status, 'draft');
});

test('child_flow_rejects_parent_outside_containment: bl-child exits 1 before the flow starts when the parent does not contain the child', async () => {
  const { ctx, parent } = await backlog();
  const [other] = await createItems(ctx, [{ type: 'feature', state: { status: 'in_progress', run: 'idle' } }]);
  const loose = (await createItems(ctx, [{ type: 'task', state: { status: 'draft', run: 'idle' } }]))[0];
  const contained = await item(ctx, 'task', { status: 'draft', run: 'idle' }, parent);
  const cases = [
    [
      'a child with no parent',
      [parent, 'pass', loose],
      `${loose} is not a child of ${parent} in the containment graph`,
    ],
    ['another parent', [other, 'pass', contained], `${contained} is not a child of ${other} in the containment graph`],
    [
      'the child as its own parent',
      [contained, 'pass', contained],
      `${contained} is not a child of ${contained} in the containment graph`,
    ],
    ['a parent not in the backlog', ['F-99', 'pass', contained], 'there is no item F-99 in the backlog'],
    ['a child not in the backlog', [parent, 'pass', 'T-99'], 'there is no item T-99 in the backlog'],
  ];
  for (const [name, argv, message] of cases) {
    const base = git(ctx.backlogDir, 'rev-parse', 'HEAD');
    const run = await blChild(ctx, argv).closed;
    assert.equal(run.stderr, `bl-child: ${message}\n`, name);
    assert.equal(run.status, 1, name);
    assert.equal(run.stdout, '', name);
    assert.equal(git(ctx.backlogDir, 'rev-parse', 'HEAD'), base, `${name}: no commit, so no flow_start`);
  }
  for (const id of [loose, contained]) assert.deepEqual(stored(ctx, id).state, { status: 'draft', run: 'idle' });
});

test('next/bin/bl-child runs childFlow: without three arguments it exits 1 with the usage line and prints nothing on stdout', async () => {
  const { ctx, parent } = await backlog();
  const { status, stdout, stderr } = await blChild(ctx, [parent, 'run'], BL_CHILD_PATH).closed;
  assert.equal(status, 1);
  assert.equal(stdout, '');
  assert.equal(stderr, 'bl-child: usage: bl-child <parent> <entry> <child>\n');
});
