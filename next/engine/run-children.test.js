// The run_children step: a parent's box starts its ready children in bl-child processes, at most
// `parallel` at once, and watches them. The parent runs in this process; each child runs in
// `bl-child-utop-steps.js`, the uTop fake steps with the real steps of a child's path
// (`BL_CHILD_STEPS`), among them the real wait.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'fs';
import { hostname } from 'os';
import { dirname, join } from 'path';
import { itemHolder, itemLockPath, LOCK_FILE } from '../lib/lock.js';
import { LOG, readJsonl } from '../store/jsonl.js';
import { existingItem } from '../store/items.js';
import { record } from '../store/record.js';
import { storeWrite } from '../store/write.js';
import { copies, createItems, keyedCopies, setGraph } from '../test/helpers/engine-backlog.js';
import { fakeAgentPath } from '../test/helpers/fake-agent.js';
import { faultLines, build, buildLoaded, TASK_SUPERSEDE } from '../test/helpers/flow-fixture.js';
import { withEnv } from '../test/helpers/env.js';
import { git } from '../test/helpers/git.js';
import { holdLock, holdLockInChild } from '../test/helpers/hold-lock.js';
import { recording } from '../test/helpers/recording.js';
import { sendUsr2, stepPasses } from '../test/helpers/sigusr2.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { BL_CHILD_STEPS } from '../test/helpers/utop-process-steps.js';
import { blNextEnv, utopBacklog } from '../test/helpers/utop-backlog.js';
import { waitUntil } from '../test/helpers/wait-until.js';
import { childStates } from './children.js';
import { STEPS } from './flow-set.js';
import { recordOutcome } from './outcome.js';
import { runChildrenFaults } from './run-children.js';
import { runFlow } from './runner.js';
import { watchItem } from './watch.js';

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
  linger_tasks: { type: 'task', entry: 'linger', until: 'marked', parallel: 1, pick: 'id' },
};

/** The feature flow: each entry starts its run_children box, which sets done on success. */
const FEATURE_FLOW = JSON.stringify({
  flows: {
    feature: {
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
 * throws; `linger` sets marked, then waits for an outcome at `linger`. A flow ends when it sets
 * a closed status, so `linger`'s child reaches its `until` at an open status. After the outcome,
 * `linger` closes the child, so the parent may close.
 */
const TASK_FLOW = [
  'flows:',
  '  task:',
  '    entries:',
  '      hold: { from: [draft], start: hold }',
  '      crash: { from: [draft], start: crash }',
  '      linger: { from: [draft], start: mark }',
  TASK_SUPERSEDE.entry,
  '    steps:',
  TASK_SUPERSEDE.step,
  '      hold: { use: operator_session, success: { status: done, next: stop }, failure: { status: superseded, next: stop } }',
  '      crash: { use: assert, with: [\'int("x") == 1\'], success: { status: done, next: stop }, failure: { status: superseded, next: stop } }',
  '      mark: { use: succeed, success: { status: marked, next: linger } }',
  '      linger: { use: operator_session, success: { status: done, next: stop }, failure: stop }',
  '',
].join('\n');

/** The task's item definition, with `refined`, which the uTop flows set, and `marked`, which `linger` sets. */
const TASK_ITEM = [
  'dir: tasks',
  'initial: draft',
  'statuses: { open: [draft, refined, marked], closed: [done, superseded] }',
  'properties:',
  `  in_scope: 'status != "superseded"'`,
  `  ready: 'status in ["draft"]'`,
  'parents:',
  '  - { name: parent, types: [feature, story], min: 0, max: 1 }',
  '',
].join('\n');

/**
 * A copy of its own of a uTop backlog with `FEATURE_FLOW` and `TASK_FLOW` and the feature F-1,
 * which the file builds once.
 */
const withFeature = copies(async () => {
  const ctx = utopBacklog({
    flows: { 'feature.yaml': FEATURE_FLOW, 'task.yaml': TASK_FLOW },
    catalogue: CATALOGUE,
    files: { 'config/items/task.yaml': TASK_ITEM },
  });
  await createItems(ctx, [{ type: 'feature', state: { status: 'in_progress', run: 'idle' } }]);
  return ctx;
});

/**
 * A copy of a uTop backlog with `FEATURE_FLOW` and `TASK_FLOW`, the feature F-1, and the children `specs`
 * of F-1: a story's unit, a task's parent. The file builds each set of children once (`keyedCopies`).
 */
const backlog = keyedCopies(async (/** @type {Array<{ type: string, state: Record<string, unknown> }>} */ specs) => {
  const ctx = await withFeature();
  const ids = await createItems(ctx, specs);
  await setGraph(
    ctx,
    'containment',
    Object.fromEntries(ids.map((id, i) => [id, specs[i].type === 'story' ? { unit: 'F-1' } : { parent: 'F-1' }])),
  );
  return { ctx, ids };
});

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
  // A closed task: the parent closes, and a parent with an open child does not.
  const { ctx } = await backlog([{ type: 'task', state: { status: 'done', run: 'idle' } }]);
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

test('with parallel: 1 one child holds its lock at a time; a child at a wait box keeps the parent active, and after its outcome the next one starts', async (t) => {
  const task = { type: 'task', state: { status: 'draft', run: 'idle' } };
  const { ctx, ids } = await backlog([task, task]);
  const locks = lockCounter(ctx, ids);
  const parent = runParent(ctx, 'hold_one');
  const step = stepPasses(t);
  // pick: id starts them in id order.
  for (const [i, id] of ids.entries()) {
    await waiting(ctx, id, 'hold');
    // The step does not start the other child while this one waits: not in a pass after it waits.
    await step.another();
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

test('the step does not end while a process it started is alive, though its child is finished', async (t) => {
  const { ctx, ids } = await backlog([{ type: 'task', state: { status: 'draft', run: 'idle' } }]);
  const [id] = ids;
  /** @type {unknown} */
  let result;
  const parent = runParent(ctx, 'linger_tasks').then((value) => (result = value));
  const step = stepPasses(t);
  await waiting(ctx, id, 'linger');
  assert.equal(record(ctx, id).status, 'marked');
  await step.another();
  assert.equal(result, undefined, 'the step still runs');
  assert.equal(record(ctx, 'F-1').run, 'active: linger_tasks');
  await outcome(ctx, id, 'linger');
  await parent;
  assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' });
  assert.equal(itemHolder(ctx.backlogDir, id), null);
});

test('run_children_wakes_when_external_child_lock_releases_without_backlog_commit: a released item lock wakes the step at once, with no commit', async (t) => {
  /** How long the step may take after the release: lock checks and one child process, far less than gate_recheck_minutes. */
  const DEADLINE_MS = 10_000;
  /** A child program that takes the child's item lock and exits 0 with no backlog commit. */
  const lockAndExit = () => {
    const program = join(mkTempDir('bl-run-children-'), 'locks-and-exits.mjs');
    const lib = join(import.meta.dirname, '..', 'lib');
    writeFileSync(
      program,
      `import { tryLock } from ${JSON.stringify(join(lib, 'kernel-lock.js'))};\n` +
        `import { itemLockPath } from ${JSON.stringify(join(lib, 'lock.js'))};\n` +
        `tryLock(itemLockPath(process.env.BL_BACKLOG_DIR, process.argv[4]));\n`,
    );
    return program;
  };
  const interrupted = (/** @type {string} */ id) =>
    `no child is running or ready: ${id} (status draft, run state interrupted: crash): ` +
    'the run state is interrupted: crash; it starts only from idle';
  const cases = {
    // Another process holds the lock of a child that this host left active: once it lets go, the child is stuck.
    'an independent holder of an active child exits': {
      run: `active: crash`,
      held: true,
      program: CHILD,
      note: interrupted,
    },
    // Another process holds the lock of an idle child: once it lets go, the step starts the child, which crashes.
    'an independent holder of an idle child exits': { run: 'idle', held: true, program: CHILD, note: interrupted },
    // A child started here that takes its lock and exits with no commit, possibly while childStates reads it.
    'a child started here exits with no commit': {
      run: 'idle',
      held: false,
      program: lockAndExit(),
      note: (/** @type {string} */ id) =>
        `no child is running or ready: ${id} (status draft, run state idle): its bl-child process exited 0`,
    },
  };
  for (const [what, { run, held, program, note }] of Object.entries(cases)) {
    await t.test(what, async (st) => {
      const state = { status: 'draft', run, ...(run === 'idle' ? {} : { host: hostname() }) };
      const { ctx, ids } = await backlog([{ type: 'task', state }]);
      const [id] = ids;
      const holder = held ? await holdLockInChild(itemLockPath(ctx.backlogDir, id)) : null;
      if (holder !== null) st.after(() => holder.kill());
      const parent = runParent(ctx, 'crash_tasks', program);
      const step = stepPasses(st);
      await waitUntil(() => (record(ctx, 'F-1').run === 'active: crash_tasks' ? true : undefined), 'F-1 active');
      const head = git(ctx.backlogDir, 'rev-parse', 'HEAD');
      if (holder !== null) {
        await step.another();
        assert.equal(record(ctx, 'F-1').run, 'active: crash_tasks', `${what}: the held child keeps F-1 active`);
        assert.equal(git(ctx.backlogDir, 'rev-parse', 'HEAD'), head, `${what}: nothing commits meanwhile`);
        await holder.kill();
      }
      /** @type {NodeJS.Timeout|undefined} */
      let timer;
      const late = new Promise((done) => (timer = setTimeout(() => done('late'), DEADLINE_MS)));
      const first = await Promise.race([parent, late]);
      clearTimeout(timer);
      if (first === 'late') {
        // SIGUSR2 wakes the waiting step (as bl resume does), so the parent ends and the test does not hang.
        sendUsr2();
        await parent;
        assert.fail(`${what}: the step did not wake within ${DEADLINE_MS} ms of the release`);
      }
      assert.deepEqual(first, { ended: 'stop', status: 'in_progress', outcome: 'failure' });
      assert.equal(log(ctx, 'F-1').findLast(({ event }) => event === 'flow_end').note, note(id), what);
    });
  }
});

test('run_children_fails_after_lock_release_during_classification: a child lock released at any file read of childStates ends the step', async (t) => {
  /** How long the step may take: one lock check after the release, far less than gate_recheck_minutes. */
  const DEADLINE_MS = 10_000;
  // T-2 is finished; its record read comes after T-1's, so a release can fall between T-1's reads.
  const { ctx, ids } = await backlog([
    { type: 'task', state: { status: 'draft', run: 'active: crash', host: hostname() } },
    { type: 'task', state: { status: 'done', run: 'idle' } },
  ]);
  const [id] = ids;
  const lockPath = itemLockPath(ctx.backlogDir, id);
  const file = ctx.config.file.bind(ctx.config);
  /** The file reads of one childStates over F-1 with the child's lock held. */
  const reads = await (async () => {
    let count = 0;
    const lock = holdLock(lockPath);
    try {
      const config = { ...ctx.config, file: (/** @type {any[]} */ ...args) => (count++, file(...args)) };
      await childStates(/** @type {any} */ ({ ...ctx, config }), 'F-1', BOXES.crash_tasks);
    } finally {
      lock.release();
    }
    return count;
  })();
  // Whether childStates is on the stack. A stack holds 10 frames by default; the deepest reads of
  // childStates are further down, so the check reads the whole stack.
  const inChildStates = () => {
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = Infinity;
    try {
      return new Error().stack?.includes('childStates') ?? false;
    } finally {
      Error.stackTraceLimit = limit;
    }
  };
  for (let at = 0; at < reads; at++) {
    await t.test(`released before file read ${at} of ${reads}`, async () => {
      const lock = holdLock(lockPath);
      let inside = 0;
      // The release comes at the read `at` that childStates makes, through the step's config.
      const config = {
        ...ctx.config,
        file: (/** @type {any[]} */ ...args) => {
          if (inChildStates() && inside++ === at) lock.release();
          return file(...args);
        },
      };
      const parent = runParent({ ...ctx, config }, 'crash_tasks');
      /** @type {NodeJS.Timeout|undefined} */
      let timer;
      const late = new Promise((done) => (timer = setTimeout(() => done('late'), DEADLINE_MS)));
      const first = await Promise.race([parent, late]);
      clearTimeout(timer);
      lock.release();
      if (first === 'late') {
        // SIGUSR2 wakes the waiting step (as bl resume does), so the parent ends and the test does not hang.
        sendUsr2();
        await parent;
        assert.fail(`the step did not end within ${DEADLINE_MS} ms of the release`);
      }
      assert.deepEqual(first, { ended: 'stop', status: 'in_progress', outcome: 'failure' });
      assert.equal(
        log(ctx, 'F-1').findLast(({ event }) => event === 'flow_end').note,
        `no child is running or ready: ${id} (status draft, run state interrupted: crash): ` +
          'the run state is interrupted: crash; it starts only from idle',
      );
    });
  }
});

test('runChildrenFaults: an entry that is not an entry of the child flow, an until that is not a status, or a type with neither, is a fault at the box', () => {
  const WITH = { type: 'story', entry: 'run', until: 'done', parallel: 1, pick: 'id' };
  const faultsOf = (/** @type {Record<string, unknown>} */ args) => {
    const { config, backlogDir, flowSet } = buildLoaded(
      {
        'flow-set.yaml': { max_box_visits: 20, gate_recheck_minutes: 15 },
        'story.yaml': {
          flows: {
            story: {
              entries: { run: { from: ['draft'], start: 'children' } },
              steps: {
                children: {
                  use: 'run_children',
                  with: args,
                  success: { status: 'done', next: 'stop' },
                  failure: 'stop',
                },
              },
            },
          },
        },
      },
      { run_children: STEPS.run_children },
    );
    return runChildrenFaults({ backlogDir, config, taskLists: {} }, flowSet).map(({ path, rule, message }) => ({
      path,
      rule,
      message,
    }));
  };
  assert.deepEqual(faultsOf(WITH), []);
  const path = '/flows/story/steps/children';
  const rule = 'run_children';
  assert.deepEqual(faultsOf({ ...WITH, entry: 'close', until: 'nowhere' }), [
    { path, rule, message: "'close' is not an entry of the flow 'story'" },
    { path, rule, message: "until 'nowhere' is not a status of the type 'story'" },
  ]);
  // A name of an inherited property of a JavaScript object (toString, __proto__) is no flow either.
  for (const type of ['ghost', 'toString', '__proto__']) {
    assert.deepEqual(faultsOf({ ...WITH, type }), [
      { path, rule, message: `the type '${type}' has no flow, so no entry 'run'` },
      { path, rule, message: `the type '${type}' has no item definition, so no status 'done'` },
    ]);
  }
});

test('a run_children box without pick, or with parallel: 0, fails the load of the flow set', () => {
  const WITH = { type: 'task', entry: 'close', until: 'done', parallel: 2, pick: 'id' };
  const flows = (/** @type {Record<string, unknown>} */ args) => ({
    'flow-set.yaml': { max_box_visits: 20, gate_recheck_minutes: 15 },
    'story.yaml': {
      flows: {
        story: {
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

// ---- the child records in the command history ----

/**
 * The parent's records of its child runs, and the start records of the `bl-child` commands, from
 * the history records `records`.
 * @param {any[]} records
 */
function childRecords(records) {
  return {
    children: records.filter(({ kind }) => kind === 'child_start' || kind === 'child_end'),
    blChild: records.filter(({ kind, argv }) => kind === 'command_start' && argv.includes('F-1')),
  };
}

/** The box of the parent's run, as its child records name it. */
const inBox = (/** @type {any[]} */ records, /** @type {string} */ box) => {
  const run = records.find(({ kind }) => kind === 'run_start')?.run;
  return { run, item: 'F-1', box };
};

test('each child that run_children starts gives a child_start before its process and a child_end with its status, run state and exit; the bl-child command names no box', async () => {
  const story = { type: 'story', state: { status: 'implemented', run: 'idle' } };
  const { ctx, ids } = await backlog([story, story]);
  const { result, records } = await recording(() => runParent(ctx, 'close_three'));
  assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' });
  const { children, blChild } = childRecords(records);
  const box = inBox(records, 'close_three');
  for (const id of ids) {
    const own = children.filter(({ child }) => child === id).map(({ at: _, ...rest }) => rest);
    assert.deepEqual(
      own,
      [
        { kind: 'child_start', ...box, child: id },
        { kind: 'child_end', ...box, child: id, status: 'done', run_state: 'idle', exit: 0, signal: null },
      ],
      id,
    );
    // The child_start comes before the start record of its process.
    const start = records.findIndex(({ kind, child }) => kind === 'child_start' && child === id);
    const command = records.findIndex(({ kind, argv }) => kind === 'command_start' && argv.includes(id));
    assert.ok(start >= 0 && start < command, `${id}: child_start before the bl-child command`);
  }
  assert.equal(blChild.length, ids.length);
  for (const command of blChild) assert.equal(command.box, undefined, 'the bl-child command names no box');
});

test('a child whose process could not start has a child_end', async () => {
  const { ctx, ids } = await backlog([{ type: 'task', state: { status: 'draft', run: 'idle' } }]);
  const execPath = process.execPath;
  // run_children starts each child with process.execPath: a missing program cannot start.
  process.execPath = join(mkTempDir('bl-run-children-'), 'no-node');
  /** @type {any} */
  let got;
  try {
    got = await recording(() => runParent(ctx, 'crash_tasks'));
  } finally {
    process.execPath = execPath;
  }
  assert.deepEqual(got.result, { ended: 'stop', status: 'in_progress', outcome: 'failure' });
  const { children } = childRecords(got.records);
  assert.deepEqual(
    children.map(({ kind, child, status, run_state }) => ({ kind, child, status, run_state })),
    [
      { kind: 'child_start', child: ids[0], status: undefined, run_state: undefined },
      { kind: 'child_end', child: ids[0], status: 'draft', run_state: 'idle' },
    ],
  );
  const end = children[1];
  assert.ok(end.exit !== 0, `a process that could not start does not exit 0: ${JSON.stringify(end)}`);
});

test('a child whose process the step stops, because the step throws, has a child_end', async () => {
  const { ctx, ids } = await backlog([{ type: 'task', state: { status: 'draft', run: 'idle' } }]);
  const [id] = ids;
  let fail = false;
  const file = ctx.config.file.bind(ctx.config);
  // Once the child waits, the next read of the step's childStates throws.
  const config = {
    ...ctx.config,
    file: (/** @type {any[]} */ ...args) => {
      if (fail && new Error().stack?.includes('childStates')) throw new Error('the backlog cannot be read');
      return file(...args);
    },
  };
  const got = recording(() => runParent({ ...ctx, config }, 'hold_one').catch((/** @type {Error} */ e) => e));
  await waiting(ctx, id, 'hold');
  fail = true;
  // A backlog commit, under the backlog lock that every writer takes, wakes the waiting step.
  const backlogLock = await waitUntil(() => {
    try {
      return holdLock(join(ctx.backlogDir, LOCK_FILE));
    } catch {
      return undefined;
    }
  }, 'the backlog lock');
  try {
    git(ctx.backlogDir, 'commit', '--allow-empty', '-q', '-m', 'chore: wake');
  } finally {
    backlogLock.release();
  }
  const { result, records } = await got;
  assert.match(String(result), /the backlog cannot be read/);
  const { children } = childRecords(records);
  assert.deepEqual(
    children.map(({ kind, child }) => ({ kind, child })),
    [
      { kind: 'child_start', child: id },
      { kind: 'child_end', child: id },
    ],
  );
  // The child was stopped at its wait box, which a stopped process keeps.
  const { status, run_state, exit, signal } = children[1];
  assert.deepEqual({ status, run_state }, { status: 'draft', run_state: 'waiting: hold' });
  assert.ok(exit !== 0 || signal !== null, `the stopped process did not exit 0: ${exit} ${signal}`);
  assert.equal(itemHolder(ctx.backlogDir, id), null);
});

test('bl watch <child> gives the child its own boxes while the parent runs it through the real bl-child', async () => {
  const { ctx, ids } = await backlog([{ type: 'task', state: { status: 'draft', run: 'idle' } }]);
  const [id] = ids;
  const got = recording(() => runParent(ctx, 'linger_tasks'));
  await waiting(ctx, id, 'linger');
  /** @type {any[]} */
  const seen = [];
  const watch = (async () => {
    for await (const r of watchItem(/** @type {any} */ (ctx), id, { fromStart: true, pollMs: 20 })) {
      const { at: _, ...rest } = /** @type {any} */ (r);
      seen.push(rest);
    }
  })();
  await waitUntil(() => (seen.length >= 3 ? true : undefined), 'the child records');
  await outcome(ctx, id, 'linger');
  const { records } = await got;
  await watch;
  assert.deepEqual(seen.slice(0, 3), [
    { kind: 'box_start', level: 1, entered: 'mark' },
    { kind: 'box_end', level: 1, left: 'mark', outcome: 'success', ms: seen[1].ms, took: seen[1].took },
    { kind: 'held', level: 1, held: 'waiting: linger' },
  ]);
  assert.equal(seen.at(-1).kind, 'end');
  assert.deepEqual(
    childRecords(records).children.map(({ kind, child }) => ({ kind, child })),
    [
      { kind: 'child_start', child: id },
      { kind: 'child_end', child: id },
    ],
  );
});

test('a child that another process started gives no child record', async () => {
  const { ctx, ids } = await backlog([
    { type: 'task', state: { status: 'draft', run: 'active: crash', host: hostname() } },
  ]);
  const holder = await holdLockInChild(itemLockPath(ctx.backlogDir, ids[0]));
  const got = recording(() => runParent(ctx, 'crash_tasks'));
  await waitUntil(() => (record(ctx, 'F-1').run === 'active: crash_tasks' ? true : undefined), 'F-1 active');
  await holder.kill();
  const { result, records } = await got;
  assert.deepEqual(result, { ended: 'stop', status: 'in_progress', outcome: 'failure' });
  assert.deepEqual(childRecords(records), { children: [], blChild: [] });
});
