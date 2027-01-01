// The uTop task flow end to end with the real run_task_list, notify and wait steps: a task whose
// unit is merged runs its items, a failed item waits at wait_run_task until `bl outcome`, `bl close`
// ends a waiting task after `bl stop`, and the run entry refuses an operator task, a done task and
// a task whose work unit is not merged. The items run real `sh` children and report to files in
// a temporary directory.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { parse, stringify } from 'yaml';
import { itemHolder, signalHolder } from '../lib/lock.js';
import { DOCUMENT } from '../store/document.js';
import { LOG, readJsonl } from '../store/jsonl.js';
import { existingItem } from '../store/items.js';
import { record } from '../store/record.js';
import { storeWrite } from '../store/write.js';
import { fileFor } from '../steps/agent.js';
import { STEPS } from '../steps/index.js';
import { itemStatusLines } from '../test/helpers/config-fixture.js';
import { BACKLOG_YAML, copies, setGraph } from '../test/helpers/engine-backlog.js';
import { startFlowChild } from '../test/helpers/flow-child-run.js';
import { UTOP_STEPS } from '../test/helpers/flow-fixture.js';
import { git } from '../test/helpers/git.js';
import { channel, delivered, notifyBacklog } from '../test/helpers/notify-backlog.js';
import { suspending } from '../test/helpers/suspending.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { waitUntil } from '../test/helpers/wait-until.js';
import { recordOutcome } from './outcome.js';
import { runFlow } from './runner.js';

/** The uTop test catalogue with the real code steps, `run_task_list`, `notify` and `wait` among them. */
const CATALOGUE = Object.freeze({ ...UTOP_STEPS, ...STEPS });

/** The task definition of the seed: an owner, and the sections of a task. */
const TASK = [
  'dir: tasks',
  itemStatusLines('task').trimEnd(),
  'parents:',
  '  - { name: parent, types: [feature, story], min: 0, max: 1 }',
  'sections:',
  '  - { name: Why, required: true }',
  '  - { name: Task List, required: true }',
  '  - { name: Notes }',
  'attributes:',
  '  - { name: owner, schema: { enum: [operator, bl] }, required: true }',
  '',
].join('\n');

/**
 * The fixture's `backlog.yaml` with task a work type, as in the default configuration, so a
 * task's `unit` is the work unit that contains it.
 */
const WORK_TASKS = stringify({ ...parse(BACKLOG_YAML), work_types: ['feature', 'story', 'task'] });

/**
 * A copy of its own of the backlog of `taskBacklog` before its items, which the file builds once.
 * The items name a temporary directory of each call, so each call makes them.
 */
const notifying = copies(() =>
  notifyBacklog({
    channels: { terminal: channel('terminal'), bell: channel('bell') },
    catalogue: CATALOGUE,
    files: { 'backlog.yaml': WORK_TASKS, 'config/items/task.yaml': TASK },
  }),
);

/**
 * A copy of a backlog with the uTop flow set, its `defined-steps.yaml` with the step gates, the task
 * definition `TASK` and the channels `terminal` and `bell`; the feature F-1 at `unit`, and its
 * task child, made with `owner`, `state` and the `Task List` of the items `items`. Each item
 * appends its number to the file `ran` in `out`; item 2 then exits 1 unless `out` holds the file
 * `fixed`.
 * @param {{ unit?: string, owner?: string, state?: Record<string, unknown> }} [options]
 */
async function taskBacklog({ unit = 'merged', owner = 'bl', state = { status: 'refined', run: 'idle' } } = {}) {
  const ctx = notifying();
  const out = mkTempDir('bl-task-flow-');
  const items = [
    `- [ ] \`echo 1 >> ${out}/ran\``,
    `- [ ] \`echo 2 >> ${out}/ran; test -e ${out}/fixed\``,
    `- [ ] \`echo 3 >> ${out}/ran\``,
  ];
  const id = await storeWrite(ctx, { message: 'chore: items' }, (w) => {
    w.create('feature', 'feature 1', { state: { status: unit, run: 'idle' }, by: 'operator' });
    const task = w.create('task', 'Migrate', { state, attributes: { owner }, by: 'operator' });
    w.set(task, 'Why', 'The schema changed.');
    w.set(task, 'Task List', items.join('\n'));
    return task;
  });
  await setGraph(ctx, 'containment', { [id]: { parent: 'F-1' } });
  return { ctx, id, out };
}

/** The numbers of the items that ran, in order, across every run. */
const ran = (/** @type {string} */ out) => {
  const path = join(out, 'ran');
  return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n') : [];
};

/** The checkbox state of each item in the task's document: `x` or ` `. */
const boxes = (/** @type {any} */ ctx, /** @type {string} */ id) =>
  [...readFileSync(join(ctx.backlogDir, existingItem(ctx, id).path, DOCUMENT), 'utf8').matchAll(/^- \[([ x])\]/gm)].map(
    (m) => m[1],
  );

const stateOf = (/** @type {any} */ ctx, /** @type {string} */ id) => {
  const { status, run } = record(ctx, id);
  return { status, run };
};
const logOf = (/** @type {any} */ ctx, /** @type {string} */ id) => readJsonl(ctx, existingItem(ctx, id), LOG);
const head = (/** @type {any} */ ctx) => git(ctx.backlogDir, 'rev-parse', 'HEAD');

/** Wait until `id` is suspended at wait_run_task, its item lock held. */
const waiting = (/** @type {any} */ ctx, /** @type {string} */ id) =>
  waitUntil(
    () =>
      record(ctx, id).run === 'waiting: wait_run_task' && itemHolder(ctx.backlogDir, id) !== null ? true : undefined,
    `${id} waiting at wait_run_task`,
  );

const FAILED = 'item 2 of 3 failed (exit 1): echo 2 >>';

test('a bl-owned task whose unit is merged runs its three items in order, ticks each in a commit of its own, and ends done', async () => {
  const { ctx, id, out } = await taskBacklog({});
  writeFileSync(join(out, 'fixed'), '');
  const base = head(ctx);
  const result = await runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue: CATALOGUE });
  assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' });
  assert.deepEqual(ran(out), ['1', '2', '3']);
  assert.deepEqual(boxes(ctx, id), ['x', 'x', 'x']);
  assert.deepEqual(stateOf(ctx, id), { status: 'done', run: 'idle' });
  assert.deepEqual(git(ctx.backlogDir, 'log', '--reverse', '--format=%s', `${base}..HEAD`).split('\n'), [
    `${id}: run started`,
    `${id}: run_task item 1 of 3 passed`,
    `${id}: run_task item 2 of 3 passed`,
    `${id}: run_task item 3 of 3 passed`,
    `${id}: run_task success`,
  ]);
});

test('a failed item waits at wait_run_task with the earlier items ticked and the task_item_failed text sent; bl outcome success wakes it, and it runs only the unchecked items to done', async (t) => {
  const { ctx, id, out } = await taskBacklog({});
  const run = suspending(t, ctx, { id, entry: 'run', catalogue: CATALOGUE });
  await waiting(ctx, id);
  assert.deepEqual(stateOf(ctx, id), { status: 'refined', run: 'waiting: wait_run_task' });
  assert.deepEqual(ran(out), ['1', '2']);
  assert.deepEqual(boxes(ctx, id), ['x', ' ', ' ']);
  assert.equal(delivered(ctx, 'terminal'), `${id}: a task list item failed; see its Task List\n`);
  // The step's note is in the commit of its box, and the runner prints it with the box.
  const failed = git(ctx.backlogDir, 'log', '--format=%B', '--grep', `^${id}: run_task failure$`);
  assert.ok(failed.includes(`\n\n${FAILED} ${out}/ran; test -e ${out}/fixed`), failed);
  assert.ok(run.lines().includes(`run_task: ${FAILED} ${out}/ran; test -e ${out}/fixed`), run.lines().join('\n'));
  assert.equal(logOf(ctx, id).at(-1).ended, 'waiting: wait_run_task');

  writeFileSync(join(out, 'fixed'), '');
  await storeWrite(ctx, { message: `chore: ${id} wait_run_task success` }, (w) =>
    recordOutcome(w, id, 'wait_run_task', 'success', 'the migration lock is free'),
  );
  const result = await run.pending;
  t.mock.restoreAll();
  assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' });
  assert.deepEqual(ran(out), ['1', '2', '2', '3'], 'item 1 does not run again');
  assert.deepEqual(boxes(ctx, id), ['x', 'x', 'x']);
  assert.deepEqual(stateOf(ctx, id), { status: 'done', run: 'idle' });
});

test('task_flow_waiting_flow_end_keeps_failed_item_note', async () => {
  const { ctx, id, out } = await taskBacklog({});
  const result = await runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue: CATALOGUE });
  assert.equal(result.ended, 'waiting: wait_run_task');
  const end = logOf(ctx, id).at(-1);
  assert.deepEqual(
    { event: end.event, ended: end.ended, note: end.note },
    {
      event: 'flow_end',
      ended: 'waiting: wait_run_task',
      note: `${FAILED} ${out}/ran; test -e ${out}/fixed`,
    },
  );
});

test('task_flow_closes_while_run_is_suspended: bl close refuses while bl run waits at wait_run_task and names bl stop; after bl stop, bl close sets done and its flow_start has replaced: waiting: wait_run_task', async (t) => {
  const { ctx, id, out } = await taskBacklog({});
  // `bl run` waits in a process of its own, which holds the item lock.
  const run = startFlowChild(t, ctx.backlogDir, id, 'run', ['wake']);
  await waiting(ctx, id);
  assert.equal(itemHolder(ctx.backlogDir, id), run.child.pid);
  const base = head(ctx);
  await assert.rejects(runFlow(ctx, { id, by: 'operator', entry: 'close', catalogue: CATALOGUE }), {
    message: `${id}: process ${run.child.pid} runs or waits on this item; bl stop ${id} ends it`,
  });
  assert.equal(head(ctx), base, 'the refused close commits nothing');
  assert.deepEqual(stateOf(ctx, id), { status: 'refined', run: 'waiting: wait_run_task' });

  // What `bl stop` does (`commands/ops/stop.js`, a layer the engine does not import).
  assert.equal(signalHolder(ctx.backlogDir, id, 'SIGTERM', 'bl stop'), run.child.pid);
  assert.deepEqual(await run.exited, { code: 143, signal: null });
  const result = await runFlow(ctx, { id, by: 'operator', entry: 'close', catalogue: CATALOGUE });
  assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' });
  const { at, ...flowStart } = logOf(ctx, id).findLast(({ event }) => event === 'flow_start');
  assert.deepEqual(flowStart, {
    event: 'flow_start',
    entry: 'close',
    status: 'refined',
    replaced: 'waiting: wait_run_task',
    by: 'operator',
  });
  assert.deepEqual(stateOf(ctx, id), { status: 'done', run: 'idle' });
  assert.deepEqual(ran(out), ['1', '2'], 'close runs no item');
});

test('the run entry refuses an operator task, a done task and a task whose unit is not merged, runs no item and commits nothing', async () => {
  // [what, the options of taskBacklog, the reason]
  const cases = [
    [
      'an operator task',
      { owner: 'operator' },
      'the entry run is refused: the step gate of run_task fails: attributes.owner == "bl"',
    ],
    [
      'a done task',
      { state: { status: 'done', run: 'idle' } },
      'the entry run is refused: the status is done; it starts only from refined',
    ],
    [
      'a unit that is not merged',
      { unit: 'in_review' },
      'the entry run is refused: the step gate of run_task fails: item(unit).status == "merged"',
    ],
  ];
  for (const [what, options, reason] of cases) {
    const { ctx, id, out } = await taskBacklog(/** @type {any} */ (options));
    const base = head(ctx);
    await assert.rejects(
      runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue: CATALOGUE }),
      { message: `${id}: ${reason}` },
      /** @type {string} */ (what),
    );
    assert.deepEqual(ran(out), [], `${what}: no item ran`);
    assert.equal(head(ctx), base, `${what}: no commit`);
  }
});

/**
 * `CATALOGUE` whose `agent` step runs no session and gives `outcome`. Each run adds to `sessions`
 * the prompt file that the box's `prompt` names for the item's type (`fileFor`, as the session
 * reads it) and whether the step is interactive.
 * @param {'success'|'failure'} outcome
 * @param {Array<{ prompt: string, interactive: boolean }>} sessions
 */
const answering = (outcome, sessions) =>
  Object.freeze({
    ...CATALOGUE,
    agent: {
      ...STEPS.agent,
      // The runner starts no interactive step without a terminal; `sessions` records the mode.
      interactive: undefined,
      run: async (/** @type {any} */ ctx, /** @type {any} */ args) => {
        sessions.push({
          prompt: fileFor(args.prompt, ctx.type, 'prompt', ctx.box),
          interactive: STEPS.agent.interactive(args),
        });
        return { outcome };
      },
    },
  });

test('the run entry refuses a draft task; the refine entry runs refine-task.md interactively, and sets refined on success and draft on failure, from both statuses', async () => {
  const { ctx, id, out } = await taskBacklog({ state: { status: 'draft', run: 'idle' } });
  await assert.rejects(runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue: CATALOGUE }), {
    message: `${id}: the entry run is refused: the status is draft; it starts only from refined`,
  });
  assert.deepEqual(ran(out), []);
  /** @type {Array<['success'|'failure', string]>} */
  const refinements = [
    ['failure', 'draft'],
    ['success', 'refined'],
    ['success', 'refined'],
    ['failure', 'draft'],
  ];
  for (const [outcome, status] of refinements) {
    /** @type {Array<{ prompt: string, interactive: boolean }>} */
    const sessions = [];
    await runFlow(ctx, { id, by: 'operator', entry: 'refine', catalogue: answering(outcome, sessions) });
    assert.deepEqual(sessions, [{ prompt: 'refine-task.md', interactive: true }]);
    assert.deepEqual(stateOf(ctx, id), { status, run: 'idle' });
  }
});

test('the close and supersede entries take a task from draft and from refined', async () => {
  for (const status of ['draft', 'refined']) {
    for (const [entry, ended] of [
      ['close', 'done'],
      ['supersede', 'superseded'],
    ]) {
      const { ctx, id } = await taskBacklog({ state: { status, run: 'idle' } });
      await runFlow(ctx, { id, by: 'operator', entry, catalogue: CATALOGUE });
      assert.deepEqual(stateOf(ctx, id), { status: ended, run: 'idle' }, `${entry} from ${status}`);
    }
  }
});
