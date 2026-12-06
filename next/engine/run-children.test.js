// The run_children step (F-184 D3, Decisions A1 and A2): a parent's box starts its ready children
// in bl-child processes, at most `parallel` at once, and watches them. The parent runs in this
// process; each child runs in `bl-child-utop-steps.js`, the uTop fake steps with the real steps of
// a child's path (`BL_CHILD_STEPS`), among them the real wait.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { itemHolder } from '../lib/lock.js';
import { LOG, readJsonl } from '../store/jsonl.js';
import { existingItem } from '../store/items.js';
import { record } from '../store/record.js';
import { storeWrite } from '../store/write.js';
import { createItems, setGraph } from '../test/helpers/engine-backlog.js';
import { fakeAgentPath } from '../test/helpers/fake-agent.js';
import { faultLines, build } from '../test/helpers/flow-fixture.js';
import { withEnv } from '../test/helpers/env.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { BL_CHILD_STEPS } from '../test/helpers/utop-process-steps.js';
import { blNextEnv, utopBacklog } from '../test/helpers/utop-backlog.js';
import { waitUntil } from '../test/helpers/wait-until.js';
import { STEPS } from './flow-set.js';
import { recordOutcome } from './outcome.js';
import { runFlow } from './runner.js';

/** The child program: bl-child with the catalogue `BL_CHILD_STEPS`. */
const CHILD = join(import.meta.dirname, '..', 'test', 'helpers', 'bl-child-utop-steps.js');

/** The parent's catalogue: the child's, with the real run_children. */
const CATALOGUE = Object.freeze({ ...BL_CHILD_STEPS, run_children: STEPS.run_children });

/** A feature box that runs `with` of run_children, and its entry of the same name. */
const BOXES = {
  close_three: { type: 'story', entry: 'close', until: 'done', parallel: 2, pick: 'id' },
  hold_one: { type: 'task', entry: 'hold', until: 'done', parallel: 1, pick: 'id' },
  hold_two: { type: 'task', entry: 'hold', until: 'done', parallel: 2, pick: 'critical_path' },
  crash_tasks: { type: 'task', entry: 'crash', until: 'done', parallel: 2, pick: 'id' },
  linger_tasks: { type: 'task', entry: 'linger', until: 'done', parallel: 1, pick: 'id' },
};

/** The feature flow: each entry starts its run_children box, which sets done on success. */
const FEATURE_FLOW = JSON.stringify({
  flows: {
    feature: {
      initial: 'in_progress',
      statuses: { in_progress: {}, done: {} },
      entries: Object.fromEntries(Object.keys(BOXES).map((name) => [name, { from: ['in_progress'], start: name }])),
      steps: Object.fromEntries(
        Object.entries(BOXES).map(([name, args]) => [
          name,
          { use: 'run_children', with: args, success: { status: 'done', next: 'stop' }, failure: 'stop' },
        ]),
      ),
    },
  },
});

/**
 * The task flow: `hold` waits for an outcome; `crash` asserts a condition whose evaluation
 * throws (D-496); `linger` sets done, then waits for an outcome at `linger`.
 */
const TASK_FLOW = [
  'flows:',
  '  task:',
  '    initial: draft',
  '    statuses: { draft: {}, done: {}, superseded: {} }',
  '    entries:',
  '      hold: { from: [draft], start: hold }',
  '      crash: { from: [draft], start: crash }',
  '      linger: { from: [draft], start: mark }',
  '    steps:',
  '      hold: { use: operator_session, success: { status: done, next: stop }, failure: { status: superseded, next: stop } }',
  '      crash: { use: assert, with: [\'int("x") == 1\'], success: { status: done, next: stop }, failure: { status: superseded, next: stop } }',
  '      mark: { use: succeed, success: { status: done, next: linger } }',
  '      linger: { use: operator_session, success: stop, failure: stop }',
  '',
].join('\n');

/**
 * A uTop backlog with `FEATURE_FLOW` and `TASK_FLOW`, the feature F-1, and the children `specs`
 * of F-1: a story's unit, a task's parent.
 * @param {Array<{ type: string, state: Record<string, unknown> }>} specs
 */
async function backlog(specs) {
  const ctx = utopBacklog({
    flows: { 'feature.yaml': FEATURE_FLOW, 'task.yaml': TASK_FLOW },
    catalogue: CATALOGUE,
  });
  const [, ...ids] = await createItems(ctx, [
    { type: 'feature', state: { status: 'in_progress', run: 'idle' } },
    ...specs,
  ]);
  await setGraph(
    ctx,
    'containment',
    Object.fromEntries(ids.map((id, i) => [id, specs[i].type === 'story' ? { unit: 'F-1' } : { parent: 'F-1' }])),
  );
  return { ctx, ids };
}

/**
 * Run the entry `entry` of F-1 in this process, with the environment of a bl process in the
 * fixture home: no backlog in it, so each child finds the backlog through `BL_BACKLOG_DIR`.
 * @param {{ backlogDir: string }} ctx
 * @param {string} entry
 * @param {string} [childProgram]
 */
const runParent = (ctx, entry, childProgram = CHILD) =>
  withEnv(blNextEnv(dirname(ctx.backlogDir), { PATH: fakeAgentPath('claude', 'codex') }), () =>
    runFlow(/** @type {any} */ (ctx), {
      id: 'F-1',
      by: 'operator',
      entry,
      catalogue: CATALOGUE,
      childProgram,
      tty: null,
    }),
  );

/** The item's log entries. */
const log = (/** @type {any} */ ctx, /** @type {string} */ id) => readJsonl(ctx, existingItem(ctx, id), LOG);

/** Record the outcome `success` for the box `box` of the item `id`, as `bl outcome` does. */
const outcome = (/** @type {any} */ ctx, /** @type {string} */ id, /** @type {string} */ box) =>
  storeWrite(ctx, { message: `chore: ${id} ${box} success` }, (w) => recordOutcome(w, id, box, 'success'));

/**
 * Count the children `ids` whose item lock a process holds, every 10 ms, until `stop()`; give the
 * highest count seen.
 * @param {{ backlogDir: string }} ctx
 * @param {string[]} ids
 */
function lockCounter(ctx, ids) {
  let most = 0;
  const timer = setInterval(() => {
    most = Math.max(most, ids.filter((id) => itemHolder(ctx.backlogDir, id) !== null).length);
  }, 10);
  return {
    stop: () => {
      clearInterval(timer);
      return most;
    },
  };
}

/** Wait until the child `id` is suspended at its wait box `box`, its item lock held. */
const waiting = (/** @type {any} */ ctx, /** @type {string} */ id, /** @type {string} */ box) =>
  waitUntil(
    () => (record(ctx, id).run === `waiting: ${box}` && itemHolder(ctx.backlogDir, id) !== null ? true : undefined),
    `${id} waiting at ${box}`,
    20_000,
  );

const sleep = (/** @type {number} */ ms) => new Promise((done) => setTimeout(done, ms));

test("run_children with entry close and until done closes three implemented children: each is done, and its flow_start's by is the parent", async () => {
  const story = { type: 'story', state: { status: 'implemented', run: 'idle' } };
  const { ctx, ids } = await backlog([story, story, story]);
  assert.deepEqual(await runParent(ctx, 'close_three'), { ended: 'stop', status: 'done', outcome: 'success' });
  for (const id of ids) {
    assert.equal(record(ctx, id).status, 'done', id);
    assert.equal(record(ctx, id).run, 'idle', id);
    const starts = log(ctx, id).filter(({ event }) => event === 'flow_start');
    assert.deepEqual(
      starts.map(({ entry, by }) => ({ entry, by })),
      [{ entry: 'close', by: 'F-1' }],
      id,
    );
  }
});

test('a parent with no child of the type gives success at once and starts no process', async () => {
  const { ctx } = await backlog([{ type: 'task', state: { status: 'draft', run: 'idle' } }]);
  const dir = mkTempDir('bl-run-children-');
  const starts = join(dir, 'starts');
  const program = join(dir, 'records-start.mjs');
  writeFileSync(starts, '');
  writeFileSync(
    program,
    `import { appendFileSync } from 'fs';\nappendFileSync(${JSON.stringify(starts)}, 'start\\n');\n`,
  );
  assert.deepEqual(await runParent(ctx, 'close_three', program), {
    ended: 'stop',
    status: 'done',
    outcome: 'success',
  });
  assert.equal(readFileSync(starts, 'utf8'), '');
});

test('with parallel: 1 one child holds its lock at a time; a child at a wait box keeps the parent active, and after its outcome the next one starts', async () => {
  const task = { type: 'task', state: { status: 'draft', run: 'idle' } };
  const { ctx, ids } = await backlog([task, task]);
  const locks = lockCounter(ctx, ids);
  const parent = runParent(ctx, 'hold_one');
  // pick: id starts them in id order.
  for (const [i, id] of ids.entries()) {
    await waiting(ctx, id, 'hold');
    // The step does not start the other child while this one waits.
    await sleep(1000);
    assert.equal(record(ctx, 'F-1').run, 'active: hold_one');
    assert.deepEqual(
      ids.map((other) => record(ctx, other).status),
      ids.map((_, j) => (j < i ? 'done' : 'draft')),
    );
    await outcome(ctx, id, 'hold');
  }
  assert.deepEqual(await parent, { ended: 'stop', status: 'done', outcome: 'success' });
  assert.equal(locks.stop(), 1);
});

test('with parallel: 2 two children hold their locks at once; after the outcome of each the step gives success', async () => {
  const task = { type: 'task', state: { status: 'draft', run: 'idle' } };
  const { ctx, ids } = await backlog([task, task]);
  const locks = lockCounter(ctx, ids);
  const parent = runParent(ctx, 'hold_two');
  await Promise.all(ids.map((id) => waiting(ctx, id, 'hold')));
  assert.equal(record(ctx, 'F-1').run, 'active: hold_two');
  for (const id of ids) await outcome(ctx, id, 'hold');
  assert.deepEqual(await parent, { ended: 'stop', status: 'done', outcome: 'success' });
  assert.equal(locks.stop(), 2);
  for (const id of ids) assert.equal(record(ctx, id).status, 'done', id);
});

test('a child whose process ends before until, with none running or ready, makes the step give failure; the note names it, its status and its run state', async () => {
  const { ctx, ids } = await backlog([{ type: 'task', state: { status: 'draft', run: 'idle' } }]);
  assert.deepEqual(await runParent(ctx, 'crash_tasks'), { ended: 'stop', status: 'in_progress', outcome: 'failure' });
  const end = log(ctx, 'F-1').findLast(({ event }) => event === 'flow_end');
  assert.equal(
    end.note,
    `no child is running or ready: ${ids[0]} (status draft, run state interrupted: crash): ` +
      'the run state is interrupted: crash; it starts only from idle',
  );
});

test('a child whose process ends while the child is still ready is not started again: the step gives failure and names how the process ended', async () => {
  const { ctx, ids } = await backlog([{ type: 'task', state: { status: 'draft', run: 'idle' } }]);
  const dir = mkTempDir('bl-run-children-');
  const starts = join(dir, 'starts');
  const program = join(dir, 'exits-1.mjs');
  writeFileSync(starts, '');
  writeFileSync(
    program,
    `import { appendFileSync } from 'fs';\nappendFileSync(${JSON.stringify(starts)}, process.argv.slice(2).join(' ') + '\\n');\nprocess.exitCode = 1;\n`,
  );
  assert.deepEqual(await runParent(ctx, 'crash_tasks', program), {
    ended: 'stop',
    status: 'in_progress',
    outcome: 'failure',
  });
  assert.equal(readFileSync(starts, 'utf8'), `F-1 crash ${ids[0]}\n`);
  const end = log(ctx, 'F-1').findLast(({ event }) => event === 'flow_end');
  assert.equal(
    end.note,
    `no child is running or ready: ${ids[0]} (status draft, run state idle): its bl-child process exited 1`,
  );
});

test('the step does not end while a process it started is alive, though its child is finished', async () => {
  const { ctx, ids } = await backlog([{ type: 'task', state: { status: 'draft', run: 'idle' } }]);
  const [id] = ids;
  /** @type {unknown} */
  let result;
  const parent = runParent(ctx, 'linger_tasks').then((value) => (result = value));
  await waiting(ctx, id, 'linger');
  assert.equal(record(ctx, id).status, 'done');
  await sleep(1500);
  assert.equal(result, undefined, 'the step still runs');
  assert.equal(record(ctx, 'F-1').run, 'active: linger_tasks');
  await outcome(ctx, id, 'linger');
  await parent;
  assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' });
  assert.equal(itemHolder(ctx.backlogDir, id), null);
});

test('a run_children box without pick, or with parallel: 0, fails the load of the flow set', () => {
  const WITH = { type: 'task', entry: 'close', until: 'done', parallel: 2, pick: 'id' };
  const flows = (/** @type {Record<string, unknown>} */ args) => ({
    'flow-set.yaml': { max_box_visits: 20, gate_recheck_minutes: 15 },
    'story.yaml': {
      flows: {
        story: {
          initial: 'draft',
          statuses: { draft: {}, done: {} },
          entries: { run: { from: ['draft'], start: 'children' } },
          steps: {
            children: { use: 'run_children', with: args, success: { status: 'done', next: 'stop' }, failure: 'stop' },
          },
        },
      },
    },
  });
  const catalogue = { run_children: STEPS.run_children };
  assert.doesNotThrow(() => build(flows(WITH), catalogue));
  const at = 'config/flows/story.yaml: /flows/story/steps/children';
  const { pick: _, ...noPick } = WITH;
  for (const [key, args] of /** @type {const} */ ([
    ['pick', noPick],
    ['parallel', { ...WITH, parallel: 0 }],
  ])) {
    const lines = faultLines(flows(args), catalogue);
    assert.ok(
      lines.some((line) => line.startsWith(at) && line.includes(key)),
      `${key}: ${lines.join('\n')}`,
    );
  }
});
