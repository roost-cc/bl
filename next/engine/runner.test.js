// The flow runner: a story of the uTop flow set from a node to stop or to a failing
// gate, with fake steps, on a committed backlog repo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { hostname } from 'os';
import { join } from 'path';
import { parse, stringify } from 'yaml';
import { ConfigurationFaults } from '../config/check.js';
import { runChild } from '../lib/child.js';
import { holderOf } from '../lib/kernel-lock.js';
import { itemLockPath } from '../lib/lock.js';
import { ALLOWED_SIGNERS } from '../lib/ssh-signature.js';
import { JOURNAL, writeJournal } from '../store/follow.js';
import { itemDir } from '../store/items.js';
import { digest } from '../store/signatures.js';
import { STEPS } from '../steps/index.js';
import { StoreCheckError, storeWrite } from '../store/write.js';
import {
  WITH_RANK,
  copyBacklog,
  createItems,
  definedSteps,
  engineBacklog,
  setGraph,
} from '../test/helpers/engine-backlog.js';
import { startFlowChild } from '../test/helpers/flow-child-run.js';
import { commitStoryDefinition, startedBacklog as started, utopBacklog } from '../test/helpers/utop-backlog.js';
import { UTOP, UTOP_STEPS } from '../test/helpers/flow-fixture.js';
import {
  commitFile as commitText,
  git,
  pushedToOrigin,
  tempRepo,
  withOrigin as originOf,
} from '../test/helpers/git.js';
import { holdLockInChild } from '../test/helpers/hold-lock.js';
import { recording } from '../test/helpers/recording.js';
import { BELL_ROUTES, channel, delivered, notifyBacklog } from '../test/helpers/notify-backlog.js';
import { sendUsr2 } from '../test/helpers/sigusr2.js';
import { stderrOfAsync } from '../test/helpers/streams.js';
import { blSign, editDocument, keyPair, signingBacklog } from '../test/helpers/signing.js';
import { recordingWake, suspending } from '../test/helpers/suspending.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { waitUntil } from '../test/helpers/wait-until.js';
import { assertWoke } from '../test/helpers/woke.js';
import { readRunState } from './run-state.js';
import { recordOutcome } from './outcome.js';
import { FlowCrash, flowWrite, runFlow } from './runner.js';
import { BURST_MS, waitForWake } from './wake.js';

/** uTop's `story.yaml` after `edit` changes the story flow. */
function storyFlow(edit) {
  const value = parse(UTOP['story.yaml']);
  edit(value.flows.story);
  return stringify(value);
}

/** A backlog with the uTop flow set, `defined-steps.yaml` as `definedSteps()` gives it, and `flows`. */
const backlog = (flows = {}) => engineBacklog({ 'defined-steps.yaml': definedSteps(), ...flows });

/** Make one story with `state`, and give its id. */
const story = async (ctx, state) => (await createItems(ctx, [{ type: 'story', state }]))[0];

/**
 * The uTop test catalogue with fake steps: each records its box in `ran`, and gives the outcome
 * that `plan` names for its box (`success` when none). A plan value is an outcome, a function of
 * the step's context that gives one, or a list of those, used one per run.
 * @param {Record<string, any>} [plan]
 */
function fakeSteps(plan = {}) {
  /** @type {string[]} */
  const ran = [];
  const catalogue = Object.fromEntries(
    Object.entries(UTOP_STEPS).map(([name, step]) => [
      name,
      {
        ...step,
        run: async (/** @type {any} */ ctx) => {
          ran.push(ctx.box);
          const planned = Array.isArray(plan[ctx.box]) ? plan[ctx.box].shift() : plan[ctx.box];
          return typeof planned === 'function' ? planned(ctx) : (planned ?? 'success');
        },
      },
    ]),
  );
  return { catalogue, ran };
}

const itemPath = (ctx, id) => join(ctx.backlogDir, itemDir(ctx, id).path);
const stateOf = (ctx, id) => JSON.parse(readFileSync(join(itemPath(ctx, id), 'state.json'), 'utf8'));
const logOf = (ctx, id) =>
  readFileSync(join(itemPath(ctx, id), 'log.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
const head = (ctx) => git(ctx.backlogDir, 'rev-parse', 'HEAD');

/** Each commit after `base`, oldest first: its sha, subject, whole message and `Bl-` trailers. */
function commitsSince(ctx, base) {
  return git(ctx.backlogDir, 'log', '--reverse', '--format=%H%x1f%B%x1e', `${base}..HEAD`)
    .split('\x1e')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
    .map((entry) => {
      const [sha, message] = entry.split('\x1f');
      const lines = message.trim().split('\n');
      return { sha, subject: lines[0], message, trailers: lines.filter((line) => /^Bl-[\w-]+: /.test(line)) };
    });
}

/** The run state each commit after `base` stores for the item at `path` (relative to the backlog). */
const storedRuns = (ctx, base, path) =>
  commitsSince(ctx, base).map(({ sha }) => JSON.parse(git(ctx.backlogDir, 'show', `${sha}:${path}/state.json`)).run);

/** The boxes of the run entry, from prepare to stop, for a story in a unit (all steps succeed). */
const RUN_BOXES = [
  'prepare',
  'implement',
  'in_unit',
  'deliver_child/self_check/test_unit',
  'deliver_child/self_check/self_review/self_round',
  'deliver_child/self_check/self_review/self_closing_round',
  'deliver_child/self_check/self_review/self_verify',
  'deliver_child/self_check/self_review/findings_closed',
  'deliver_child/join_child/join',
  'deliver_child/join_child/test_unit',
  'deliver_child/join_child/fast_forward',
  'deliver_child/cleanup', // after join_child sets implemented
];

test("runFlow takes a story from the run entry's start box to stop: one commit for the start and one per box, with trailers, and one flow_start and one flow_end", async () => {
  const ctx = backlog();
  const id = await story(ctx, { status: 'refined', run: 'idle' });
  const base = head(ctx);
  const { catalogue, ran } = fakeSteps();
  const start = ctx.flowSet.flows.story.entries.run.start;
  assert.equal(start, 'prepare');

  const result = await runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue });
  assert.deepEqual(result, { ended: 'stop', status: 'implemented', outcome: 'success' });
  assert.deepEqual(ran, RUN_BOXES);

  const commits = commitsSince(ctx, base);
  assert.deepEqual(
    commits.map(({ subject }) => subject),
    [`${id}: run started`, ...RUN_BOXES.map((box) => `${id}: ${box} success`)],
  );
  assert.deepEqual(
    commits.map(({ trailers }) => trailers),
    ['prepare', ...RUN_BOXES].map((box) => ['Bl-Flow: story', `Bl-Step: ${box}`, `Bl-Item: ${id}`]),
  );

  const log = logOf(ctx, id);
  assert.deepEqual(
    log.map(({ event }) => event),
    ['created', 'flow_start', 'flow_end'],
  );
  const { at: startAt, ...flowStart } = log[1];
  const { at: endAt, ...flowEnd } = log[2];
  assert.match(startAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.match(endAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
  assert.deepEqual(flowStart, { event: 'flow_start', entry: 'run', status: 'refined', by: 'operator' });
  assert.deepEqual(flowEnd, {
    event: 'flow_end',
    ended: 'stop',
    outcome: 'success',
    status: 'implemented',
    commits: [],
  });
  assert.deepEqual(stateOf(ctx, id), { status: 'implemented', run: 'idle' });
});

test('an invocation finishes the journal that a killed bl left before it checks its item', async () => {
  const ctx = backlog();
  const id = await story(ctx, { status: 'refined', run: 'idle' });
  const path = join(itemDir(ctx, id).path, 'state.json');
  // `main` holds the story's state, and the checkout a text that fails the item check: a bl
  // killed after it moved `main` and before it wrote the file leaves this.
  writeFileSync(join(ctx.backlogDir, path), 'not json\n');
  writeJournal(ctx.backlogDir, { entries: [{ commit: head(ctx), files: { [path]: digest('not json\n') } }], held: {} });
  const result = await runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue: fakeSteps().catalogue });
  assert.equal(result.ended, 'stop');
  assert.equal(existsSync(join(ctx.backlogDir, JOURNAL)), false);
});

test('the stored run state names each step before it runs: active at its box, on this host', async () => {
  const ctx = backlog();
  const id = await story(ctx, { status: 'refined', run: 'idle' });
  /** @type {Record<string, unknown>} */
  const seen = {};
  const look = (/** @type {any} */ step) => {
    seen[step.box] = stateOf(ctx, step.id);
    return 'success';
  };
  const { catalogue } = fakeSteps({ prepare: look, implement: look, 'deliver_child/join_child/join': look });
  await runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue });
  assert.deepEqual(seen, {
    prepare: { status: 'refined', run: 'active: prepare', host: hostname() },
    implement: { status: 'in_progress', run: 'active: implement', host: hostname() },
    'deliver_child/join_child/join': {
      status: 'in_progress',
      run: 'active: deliver_child/join_child/join',
      host: hostname(),
    },
  });
});

test('ctx.from is the path of the previous node, and absent at the first node', async () => {
  const ctx = backlog();
  const id = await story(ctx, { status: 'refined', run: 'idle' });
  /** @type {Record<string, unknown>} */
  const from = {};
  const look = (/** @type {any} */ step) => {
    from[step.box] = 'from' in step ? step.from : '(absent)';
    return 'success';
  };
  const boxes = ['prepare', 'implement', 'in_unit', 'deliver_child/self_check/test_unit'];
  const { catalogue } = fakeSteps(Object.fromEntries(boxes.map((box) => [box, look])));
  await runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue });
  assert.deepEqual(from, {
    prepare: '(absent)',
    implement: 'prepare',
    in_unit: 'implement',
    'deliver_child/self_check/test_unit': 'in_unit',
  });
});

test("ctx.flowSet is the runner's flow set, so a step reads a type's flow", async () => {
  const ctx = backlog();
  const id = await story(ctx, { status: 'refined', run: 'idle' });
  /** @type {unknown[]} */
  const seen = [];
  const { catalogue } = fakeSteps({
    prepare: (/** @type {any} */ step) => {
      seen.push(step.flowSet === ctx.flowSet, step.flowSet.flows.story.initial);
      return 'success';
    },
  });
  await runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue });
  assert.deepEqual(seen, [true, ctx.flowSet.flows.story.initial]);
});

test("a step's staged write lands in its box's commit, and its recorded commit in the flow_end's commits", async () => {
  const ctx = backlog();
  const id = await story(ctx, { status: 'refined', run: 'idle' });
  const base = head(ctx);
  const usage = { step: 'implement', agent: 'headless', input: 1, output: 2, cache_creation: 3, cache_read: 4 };
  const { catalogue } = fakeSteps({
    implement: (/** @type {any} */ step) => {
      step.stage((/** @type {any} */ w) => w.usage(step.id, { at: '2026-11-27T10:00:00Z', ...usage }));
      step.recordCommit({ repo: 'bl', sha: 'abc123' });
      return 'success';
    },
  });
  await runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue });

  const path = itemDir(ctx, id).path;
  const implement = commitsSince(ctx, base).find(({ subject }) => subject === `${id}: implement success`);
  assert.deepEqual(git(ctx.backlogDir, 'show', '--name-only', '--format=', implement.sha).split('\n').sort(), [
    `${path}/state.json`,
    `${path}/usage.jsonl`,
  ]);
  assert.deepEqual(JSON.parse(git(ctx.backlogDir, 'show', `${implement.sha}:${path}/usage.jsonl`)), {
    at: '2026-11-27T10:00:00Z',
    ...usage,
  });
  assert.deepEqual(logOf(ctx, id).at(-1).commits, [{ repo: 'bl', sha: 'abc123' }]);
});

test('each recorded child of a flow invocation names its item, a store write adds its own, and a child after runFlow names neither', async () => {
  const ctx = backlog();
  const [id, other] = await createItems(ctx, [
    { type: 'story', state: { status: 'refined', run: 'idle' } },
    { type: 'story', state: { status: 'draft', run: 'idle' } },
  ]);
  const { catalogue } = fakeSteps({
    implement: async () => {
      runChild('true', [], { cwd: ctx.backlogDir });
      const usage = { step: 'implement', agent: 'headless', input: 1, output: 2, cache_creation: 3, cache_read: 4 };
      await storeWrite(ctx, { message: 'other' }, (w) => w.usage(other, { at: '2026-11-27T10:00:00Z', ...usage }));
      return 'success';
    },
  });
  const { lines } = await recording(async () => {
    await runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue });
    runChild('true', [], { cwd: ctx.backlogDir });
  });
  const forms = lines.map(({ argv, items }) => ({ command: argv.slice(0, 2).join(' '), items }));
  // The step's child, then the step's store write of the other item; the flow's own commits name only its item.
  const step = forms.findIndex(({ command }) => command === 'true');
  assert.deepEqual(forms.slice(step, step + 5), [
    { command: 'true', items: [id] },
    { command: 'git read-tree', items: [id, other] },
    { command: 'git update-index', items: [id, other] },
    { command: 'git update-ref', items: [id, other] },
    { command: 'git reset', items: [id, other] },
  ]);
  assert.ok(forms.slice(0, step).every(({ items }) => items.length === 1 && items[0] === id));
  assert.ok(forms.slice(step + 5, -1).every(({ items }) => items.length === 1 && items[0] === id));
  assert.ok(forms.slice(0, -1).some(({ command }) => command === 'git update-ref'));
  assert.deepEqual(forms.at(-1), { command: 'true', items: undefined });
});

/** A fake step that stages a state.json of its own: a counter, and a status and run state that are wrong. */
const stageState = (/** @type {any} */ step) => {
  step.stage((/** @type {any} */ w) =>
    w.state(step.id, { status: 'draft', run: 'active: prepare', counters: { attempts: { value: 1 } } }),
  );
  return 'success';
};
const ATTEMPTS = { attempts: { value: 1 } };

test('runFlow_preserves_next_box_when_step_stages_state', async () => {
  const cases = [
    // [what, flows, status, start, the boxes that stage state, the state at the end, the last log event]
    [
      'a box the flow goes on from (prepare), then a step that crashes',
      {},
      'refined',
      'prepare',
      { prepare: stageState, implement: () => Promise.reject(new Error('the agent crashed')) },
      { status: 'in_progress', run: 'active: implement', host: hostname(), counters: ATTEMPTS },
      'flow_start',
    ],
    [
      'a box that ends the flow at stop (close)',
      {},
      'implemented',
      'close',
      { close: stageState },
      { status: 'done', run: 'idle', counters: ATTEMPTS },
      'flow_end',
    ],
    [
      'a box whose outcome has no arrow (close, failing its post-condition)',
      { 'defined-steps.yaml': definedSteps((steps) => (steps.close.after = ['false'])) },
      'implemented',
      'close',
      { close: stageState },
      { status: 'implemented', run: 'active: close', host: hostname(), counters: ATTEMPTS },
      'outcome',
    ],
  ];
  for (const [what, flows, status, start, plan, state, event] of cases) {
    const ctx = backlog(flows);
    const id = await story(ctx, { status, run: 'idle', next: start });
    const { catalogue } = fakeSteps(plan);
    await runFlow(ctx, { id, by: 'operator', resume: true, catalogue }).catch((e) => e);
    assert.deepEqual(stateOf(ctx, id), state, what);
    assert.equal(logOf(ctx, id).at(-1).event, event, what);
  }
});

test('runFlow_keeps_counters_when_staged_state_omits_them', async () => {
  const COMMITTED = { attempts: { value: 3 } };
  const STAGED = { attempts: { value: 4 } };
  const OTHER = { status: 'draft', run: 'idle' };
  const paths = [
    // [the commit path, flows, status, start, the step plan for the staging step, the state at the end]
    [
      'a box the flow goes on from',
      {},
      'refined',
      'prepare',
      (stage) => ({ prepare: stage, implement: () => Promise.reject(new Error('the agent crashed')) }),
      { status: 'in_progress', run: 'active: implement', host: hostname() },
    ],
    [
      'a box that ends at stop',
      {},
      'implemented',
      'close',
      (stage) => ({ close: stage }),
      { status: 'done', run: 'idle' },
    ],
    [
      'a box whose outcome has no arrow',
      { 'defined-steps.yaml': definedSteps((steps) => (steps.close.after = ['false'])) },
      'implemented',
      'close',
      (stage) => ({ close: stage }),
      { status: 'implemented', run: 'active: close', host: hostname() },
    ],
  ];
  const writes = [
    // [what, the item's staged states in order, the counters at the end]
    ['one write without counters', [{}], COMMITTED],
    ['a write with counters, then one without', [{ counters: STAGED }, {}], STAGED],
    ['a write without counters, then one with', [{}, { counters: STAGED }], STAGED],
    ['only a write to another item', [], COMMITTED],
  ];
  for (const [path, flows, status, start, plan, state] of paths) {
    for (const [what, staged, counters] of writes) {
      const ctx = backlog(flows);
      const [id, other] = await createItems(ctx, [
        { type: 'story', state: { status, run: 'idle', next: start, counters: COMMITTED } },
        { type: 'story', state: { status: 'refined', run: 'idle' } },
      ]);
      const stage = (/** @type {any} */ step) => {
        for (const extra of staged) {
          step.stage((/** @type {any} */ w) => w.state(id, { status: 'draft', run: 'idle', ...extra }));
        }
        step.stage((/** @type {any} */ w) => w.state(other, OTHER));
        return 'success';
      };
      const { catalogue } = fakeSteps(plan(stage));
      await runFlow(ctx, { id, by: 'operator', resume: true, catalogue }).catch((e) => e);
      assert.deepEqual(stateOf(ctx, id), { ...state, counters }, `${path}: ${what}`);
      assert.deepEqual(stateOf(ctx, other), OTHER, `${path}: ${what}: the other item`);
    }
  }
});

test('runFlow_commits_staged_counter_with_box', async () => {
  const ctx = backlog();
  const id = await story(ctx, { status: 'refined', run: 'idle' });
  const base = head(ctx);
  const { catalogue } = fakeSteps({ prepare: stageState });
  await runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue });
  const path = itemDir(ctx, id).path;
  const prepare = commitsSince(ctx, base).find(({ subject }) => subject === `${id}: prepare success`);
  assert.deepEqual(JSON.parse(git(ctx.backlogDir, 'show', `${prepare.sha}:${path}/state.json`)), {
    status: 'in_progress',
    run: 'active: implement',
    host: hostname(),
    counters: ATTEMPTS,
  });
  // The counter stays in each later commit.
  assert.deepEqual(stateOf(ctx, id), { status: 'implemented', run: 'idle', counters: ATTEMPTS });
});

test("a box's post-conditions and the status gate of its arrow read the box's staged writes; the staged view leaves the status and the run state as stored", async () => {
  const seen = 'counters.attempts.value == 1';
  // stageState stages `draft` and `active: prepare`; the view keeps what the runner stored.
  const stored = 'status == "implemented" && run == "active: close"';
  /**
   * Resume a story at `implemented` before close (an entry would check the gate of done before the
   * step), with close staging the counter, and give the result and the stored state.
   * @param {string} gate  the status gate of done
   */
  const closing = async (gate) => {
    const ctx = engineBacklog({
      'defined-steps.yaml': definedSteps((steps) => (steps.close.after = [seen, stored])),
      'story.yaml': storyFlow((flow) => (flow.statuses.done = { gate: [gate] })),
    });
    const id = await story(ctx, { status: 'implemented', run: 'idle', next: 'close' });
    const { catalogue } = fakeSteps({ close: stageState });
    const result = await runFlow(ctx, { id, by: 'operator', resume: true, catalogue });
    return { result, state: stateOf(ctx, id) };
  };
  const passed = await closing(seen);
  assert.deepEqual(passed.result, { ended: 'stop', status: 'done', outcome: 'success' });
  assert.deepEqual(passed.state, { status: 'done', run: 'idle', counters: ATTEMPTS });
  // A failing gate commits the staged counter, so the wake reads what the first check read.
  const gated = await closing('counters.attempts.value == 2');
  assert.equal(gated.result.ended, 'gated: done');
  assert.deepEqual(gated.state, {
    status: 'implemented',
    run: 'gated: done',
    held: { box: 'close', outcome: 'success' },
    counters: ATTEMPTS,
  });
});

test('runner_staged_gate_wake_same_value: a status gate that fails on a staged value fails again at the wake, with the same entry and no new commit, at a box and through a return node', async () => {
  const gate = 'counters.attempts.value == 2';
  /** The uTop catalogue where every step stages the counter (`stageState`); in_unit fails. */
  const staging = Object.fromEntries(
    Object.entries(UTOP_STEPS).map(([name, step]) => [
      name,
      { ...step, run: async (/** @type {any} */ s) => (stageState(s), s.box === 'in_unit' ? 'failure' : 'success') },
    ]),
  );
  /** The uTop catalogue where every step throws: a wake runs no step. */
  const noStep = Object.fromEntries(
    Object.entries(UTOP_STEPS).map(([name, step]) => [
      name,
      { ...step, run: async () => Promise.reject(new Error('a wake runs no step')) },
    ]),
  );
  const cases = [
    // [what, the status the gate holds, the flow change, the story's state, the run's start, the held box]
    ['at a box', 'done', () => {}, { status: 'implemented', run: 'idle', next: 'close' }, { resume: true }, 'close'],
    [
      'through a return node',
      'merged',
      (/** @type {any} */ flow) => (flow.steps.deliver.success = { status: 'merged', next: 'stop' }),
      { status: 'in_progress', run: 'idle' },
      { entry: 'deliver' },
      'deliver/_return_success',
    ],
  ];
  for (const [what, to, edit, state, start, box] of cases) {
    const ctx = backlog({
      'story.yaml': storyFlow((flow) => {
        edit(flow);
        flow.statuses[to] = { gate: [gate] };
      }),
    });
    const id = await story(ctx, state);
    const first = await runFlow(ctx, { id, by: 'operator', ...start, catalogue: staging });
    assert.equal(first.ended, `gated: ${to}`, what);
    const gated = stateOf(ctx, id);
    assert.deepEqual(gated.held, { box, outcome: 'success' }, what);
    assert.deepEqual(gated.counters, ATTEMPTS, what);
    const before = head(ctx);
    const wake = await runFlow(ctx, { id, by: 'operator', resume: true, catalogue: noStep });
    assert.deepEqual(wake, { held: [{ entry: gate, text: gate }] }, what);
    assert.equal(head(ctx), before, what);
    assert.deepEqual(stateOf(ctx, id), gated, what);
  }
});

test('runFlow_invalid_staged_files_reach_store_check: a staged file that breaks a rule crashes the box with the StoreCheckError of its commit, before the staged view is read', async () => {
  /** @type {Array<[string, (w: any, id: string) => void]>} */
  const cases = [
    ['state.json', (w, id) => w.state(id, { counters: { attempts: { value: 'bad' } } })],
    ['attributes.json', (w, id) => w.attributes(id, { unexpected: true })],
    ['log.jsonl', (w, id) => w.log(id, { event: 'unknown' })],
    ['usage.jsonl', (w, id) => w.usage(id, { event: 'usage' })],
    ['findings.json', (w, id) => w.findings(id, () => [{ invalid: true }])],
    ['a graph', (w) => w.graph('rank', () => ({ invalid: true }))],
  ];
  for (const [what, stage] of cases) {
    const ctx = engineBacklog({ 'defined-steps.yaml': definedSteps() }, WITH_RANK);
    const id = await story(ctx, { status: 'implemented', run: 'idle', next: 'close' });
    const { catalogue } = fakeSteps({
      close: (/** @type {any} */ step) => {
        step.stage((/** @type {any} */ w) => stage(w, id));
        return 'success';
      },
    });
    const crash = await runFlow(ctx, { id, by: 'operator', resume: true, catalogue }).catch((e) => e);
    assert.ok(crash instanceof FlowCrash, what);
    assert.ok(crash.cause instanceof StoreCheckError, `${what}: ${crash.cause?.message}`);
    assert.equal(stateOf(ctx, id).status, 'implemented', what);
  }
});

test('staged_view_gate_rechecked_after_concurrent_graph_write: when another writer changes a staged graph after the status gate read the staged view, the box decides again, and commits the rank that its gate checked on the new view', async () => {
  const ctx = engineBacklog(
    {
      'defined-steps.yaml': definedSteps(),
      'story.yaml': storyFlow((flow) => (flow.statuses.done = { gate: ['rank == 2'] })),
    },
    WITH_RANK,
  );
  const [first, id, third] = await createItems(ctx, [
    { type: 'story', state: { status: 'implemented', run: 'idle' } },
    { type: 'story', state: { status: 'implemented', run: 'idle', next: 'close' } },
    { type: 'story', state: { status: 'implemented', run: 'idle' } },
  ]);
  const rank = join(ctx.backlogDir, 'graphs/rank.json');
  await setGraph(ctx, 'rank', [first, third]);
  const others = readFileSync(rank, 'utf8');
  await setGraph(ctx, 'rank', [first]);
  let calls = 0;
  const { catalogue } = fakeSteps({
    close: (/** @type {any} */ step) => {
      step.stage((/** @type {any} */ w) => {
        w.graph('rank', (/** @type {string[]} */ chain) => [...chain, id]);
        // The other writer acts after the staged view is made (the first call), before the commit.
        if (++calls === 1) writeFileSync(rank, others);
      });
      return 'success';
    },
  });
  // On the new view the story ranks third, so the gate `rank == 2` fails.
  const result = await runFlow(ctx, { id, by: 'operator', resume: true, catalogue });
  assert.deepEqual(result, { ended: 'gated: done', status: 'implemented', outcome: 'success' });
  assert.deepEqual(JSON.parse(readFileSync(rank, 'utf8')), [first, third, id]);
  assert.equal(stateOf(ctx, id).run, 'gated: done');
});

test('box_commits_when_another_writer_ranks_another_item: when another writer changes a staged file after the staged view read it, and no condition gives another result on a new view, the box commits from the new view', async () => {
  const noGate = (/** @type {any} */ flow) => delete flow.statuses.done.gate;
  const ranked = (/** @type {string} */ id) => (/** @type {any} */ w) =>
    w.graph('rank', (/** @type {string[]} */ chain) => (chain.includes(id) ? chain : [...chain, id]));
  /** @type {Array<[string, (flow: any) => void, boolean, (id: string) => (w: any) => void]>} */
  const cases = [
    // [what, the flow change, the story already holds a place, the box's staged write]
    ['no condition', noGate, false, ranked],
    ["a condition that does not read the changed file (uTop's done gate)", () => {}, false, ranked],
    [
      'a condition that reads the changed file and gives the same result',
      (flow) => (flow.statuses.done = { gate: ['rank > 0'] }),
      false,
      ranked,
    ],
    ['a step that changes no text in the graph', noGate, true, ranked],
    ['a change.md', noGate, false, (id) => (w) => w.change(id, 'Staged block.')],
  ];
  for (const [what, edit, placed, stage] of cases) {
    const ctx = engineBacklog({ 'defined-steps.yaml': definedSteps(), 'story.yaml': storyFlow(edit) }, WITH_RANK);
    const [id, other] = await createItems(ctx, [
      { type: 'story', state: { status: 'implemented', run: 'idle', next: 'close' } },
      { type: 'story', state: { status: 'implemented', run: 'idle' } },
    ]);
    await storeWrite(ctx, { message: 'a first block' }, (w) => w.change(id, 'First block.'));
    const start = placed ? [id] : [];
    const rank = join(ctx.backlogDir, 'graphs/rank.json');
    await setGraph(ctx, 'rank', [...start, other]);
    const others = readFileSync(rank, 'utf8');
    await setGraph(ctx, 'rank', start);
    const change = join(itemPath(ctx, id), 'change.md');
    let calls = 0;
    const { catalogue } = fakeSteps({
      close: (/** @type {any} */ step) => {
        step.stage((/** @type {any} */ w) => {
          stage(id)(w);
          // The other writer ranks another item, and adds to change.md, after the staged view is made.
          if (++calls === 1) {
            writeFileSync(rank, others);
            appendFileSync(change, '\nOther block.\n');
          }
        });
        return 'success';
      },
    });
    const result = await runFlow(ctx, { id, by: 'operator', resume: true, catalogue });
    assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' }, what);
    assert.equal(stateOf(ctx, id).run, 'idle', what);
    const chain = JSON.parse(readFileSync(rank, 'utf8'));
    assert.ok(JSON.stringify(chain).includes(other), what);
    assert.ok(readFileSync(change, 'utf8').includes('Other block.'), what);
    if (stage === ranked) assert.ok(JSON.stringify(chain).includes(id), what);
    else assert.ok(readFileSync(change, 'utf8').includes('Staged block.'), what);
  }
});

test('box_commits_when_another_writer_closes_one_failing_child: when another writer changes a staged file and closes one of two open tasks after the gate check, the same entry still fails, and the box commits gated: done', async () => {
  const ctx = backlog();
  const [id] = await createItems(ctx, [
    { type: 'story', state: { status: 'implemented', run: 'idle', next: 'close' } },
    { type: 'task', state: { status: 'draft', run: 'idle' } },
    { type: 'task', state: { status: 'draft', run: 'idle' } },
  ]);
  await setGraph(ctx, 'containment', { 'T-1': { parent: id }, 'T-2': { parent: id } });
  await storeWrite(ctx, { message: 'a first block' }, (w) => w.change(id, 'First block.'));
  const change = join(itemPath(ctx, id), 'change.md');
  let calls = 0;
  const { catalogue } = fakeSteps({
    close: (/** @type {any} */ step) => {
      step.stage((/** @type {any} */ w) => {
        w.change(id, 'Staged block.');
        // The other writer changes change.md after the staged view read it (the first call), so the
        // commit makes a new view (the second call), and closes T-1 before the gate check runs again.
        if (++calls === 1) appendFileSync(change, '\nOther block.\n');
        if (calls === 2) {
          writeFileSync(
            join(itemPath(ctx, 'T-1'), 'state.json'),
            `${JSON.stringify({ status: 'done', run: 'idle' })}\n`,
          );
        }
      });
      return 'success';
    },
  });
  const result = await runFlow(ctx, { id, by: 'operator', resume: true, catalogue });
  assert.deepEqual(result, { ended: 'gated: done', status: 'implemented', outcome: 'success' });
  assert.equal(stateOf(ctx, id).run, 'gated: done');
  assert.ok(readFileSync(change, 'utf8').includes('Staged block.'));
});

test("box_rechecks_when_a_read_file_changed: when another item's state.json changed after a box's post-condition read it, the box decides again on a new view, and a post-condition that now fails gives failure, with one run of the step", async () => {
  // The second post-condition runs a command, which reads outside the view: it closes T-1 after the
  // first one read T-1 open, and gives the same text when it runs again. It adds a line to `runs` at
  // each run, so the test sees that the box checked its conditions again.
  const predicates =
    "repos: {}\nplugin_registry:\n  predicates:\n    close_task: 'echo run >> ../runs && cp ../done.json */T1-*/state.json'\n";
  const ctx = engineBacklog(
    {
      'defined-steps.yaml': definedSteps(
        (steps) => (steps.close.after = ['children("task").all(c, !c.closed)', 'predicates.close_task()']),
      ),
      'story.yaml': storyFlow((flow) => {
        delete flow.statuses.done.gate;
        flow.steps.close.failure = { next: 'stop' };
      }),
    },
    predicates,
  );
  writeFileSync(join(ctx.backlogDir, '..', 'done.json'), `${JSON.stringify({ status: 'done', run: 'idle' })}\n`);
  const { id } = await storyWithTask(ctx);
  const { catalogue, ran } = fakeSteps();
  const base = head(ctx);
  const result = await runFlow(ctx, { id, by: 'operator', resume: true, catalogue });
  // The first post-condition fails on the new view, so the box follows its failure arrow.
  assert.deepEqual(result, { ended: 'stop', status: 'implemented', outcome: 'failure' });
  assert.equal(ran.filter((box) => box === 'close').length, 1);
  const commit = commitsSince(ctx, base).find(({ subject }) => subject === `${id}: close failure`);
  assert.ok(commit !== undefined, 'the commit of close names the failure');
  // The predicate ran on the first view and again on the new view.
  assert.equal(readFileSync(join(ctx.backlogDir, '..', 'runs'), 'utf8'), 'run\nrun\n');
});

test("resumed_start_decides_again_on_a_changed_read: when another item's state.json changes after a resumed start's gates read it, the start decides again on a new view, commits, and runs the box", async () => {
  // The second gate entry runs a command, which reads outside the view: the first time, it writes
  // T-1's state.json again with the same value in other bytes, as another writer's commit would.
  const predicates = [
    'repos: {}',
    'plugin_registry:',
    '  predicates:',
    "    touch_task: 'test -e ../touched || (touch ../touched && cp ../same.json */T1-*/state.json)'",
    '',
  ].join('\n');
  const ctx = engineBacklog(
    {
      'defined-steps.yaml': definedSteps(),
      'gates.yaml': `step_gates:\n  close: ['${DONE_GATE}', 'predicates.touch_task()']\n`,
    },
    predicates,
  );
  writeFileSync(
    join(ctx.backlogDir, '..', 'same.json'),
    `${JSON.stringify({ status: 'done', run: 'idle' }, null, 4)}\n`,
  );
  const [id, task] = await createItems(ctx, [
    { type: 'story', state: { status: 'implemented', run: 'gated before: close' } },
    { type: 'task', state: { status: 'done', run: 'idle' } },
  ]);
  await setGraph(ctx, 'containment', { [task]: { parent: id } });
  const base = head(ctx);
  const { catalogue, ran } = fakeSteps();

  await runFlow(ctx, { id, by: 'operator', resume: true, catalogue });
  assert.ok(existsSync(join(ctx.backlogDir, '..', 'touched')), 'the predicate changed the task while the start ran');
  assert.ok(ran.includes('close'));
  assert.ok(commitsSince(ctx, base).some(({ subject }) => subject === `${id}: resumed at close`));
});

test('changes, bases and counters survive every later box commit, and a staged state replaces only the fields it gives', async () => {
  const ctx = backlog();
  const id = await story(ctx, { status: 'refined', run: 'idle' });
  const base = head(ctx);
  const BASES = { web: 'main' };
  const FOUND = { web: { number: 7, url: 'https://forge.example/web/7' } };
  const OPENED = { web: { number: 8, url: 'https://forge.example/web/8' } };
  /** A fake step that stages the item's state.json with `fields`, and a status and run state that are wrong. */
  const stage = (/** @type {Record<string, unknown>} */ fields) => (/** @type {any} */ step) => {
    step.stage((/** @type {any} */ w) => w.state(step.id, { status: 'draft', run: 'idle', ...fields }));
    return 'success';
  };
  const { catalogue } = fakeSteps({
    prepare: stage({ bases: BASES, changes: FOUND }),
    implement: stage({ counters: ATTEMPTS, changes: OPENED }),
  });
  // The fake prepare makes no worktree, so the item has no repo contexts.
  await runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue, repoContexts: () => [] });
  const path = itemDir(ctx, id).path;
  const stored = commitsSince(ctx, base).map(({ sha, subject }) => ({
    subject,
    ...JSON.parse(git(ctx.backlogDir, 'show', `${sha}:${path}/state.json`)),
  }));
  const prepared = stored.findIndex(({ subject }) => subject === `${id}: prepare success`);
  const implemented = stored.findIndex(({ subject }) => subject === `${id}: implement success`);
  assert.ok(prepared !== -1 && implemented > prepared, 'prepare commits before implement');
  assert.ok(implemented < stored.length - 1, 'more boxes follow implement');
  for (const [i, { subject, bases, changes, counters }] of stored.entries()) {
    if (i < prepared) continue;
    assert.deepEqual(bases, BASES, subject);
    assert.deepEqual(changes, i < implemented ? FOUND : OPENED, subject);
    assert.deepEqual(counters, i < implemented ? undefined : ATTEMPTS, subject);
  }
  assert.deepEqual(stateOf(ctx, id), {
    status: 'implemented',
    run: 'idle',
    bases: BASES,
    changes: OPENED,
    counters: ATTEMPTS,
  });
});

test('a failing status gate keeps the status and ends at gated: <to> with held; the failing entries are only in the note', async () => {
  const ctx = backlog();
  const [id] = await createItems(ctx, [
    { type: 'story', state: { status: 'implemented', run: 'idle', next: 'close' } },
    { type: 'task', state: { status: 'draft', run: 'idle' } },
  ]);
  await setGraph(ctx, 'containment', { 'T-1': { parent: id } });
  const base = head(ctx);
  const { catalogue, ran } = fakeSteps();

  const result = await runFlow(ctx, { id, by: 'operator', resume: true, catalogue });
  assert.deepEqual(result, { ended: 'gated: done', status: 'implemented', outcome: 'success' });
  assert.deepEqual(ran, ['close']);
  assert.deepEqual(stateOf(ctx, id), {
    status: 'implemented',
    run: 'gated: done',
    held: { box: 'close', outcome: 'success' },
  });
  const { at, ...flowEnd } = logOf(ctx, id).at(-1);
  assert.deepEqual(flowEnd, {
    event: 'flow_end',
    ended: 'gated: done',
    outcome: 'success',
    status: 'implemented',
    commits: [],
    note: 'the status gate of done failed: children("task").all(c, c.closed) (T-1)',
  });
  assert.deepEqual(
    commitsSince(ctx, base).map(({ subject }) => subject),
    [`${id}: resumed at close`, `${id}: close success`],
  );
});

test('a failing step gate ends at gated before: <box> without running the step; the failing entries are only in the note', async () => {
  const ctx = backlog({ 'gates.yaml': 'step_gates:\n  close: [\'status == "merged"\']\n' });
  const id = await story(ctx, { status: 'implemented', run: 'idle', next: 'close' });
  const base = head(ctx);
  const { catalogue, ran } = fakeSteps();

  const result = await runFlow(ctx, { id, by: 'operator', resume: true, catalogue });
  assert.deepEqual(result, { ended: 'gated before: close', status: 'implemented' });
  assert.deepEqual(ran, []);
  assert.deepEqual(stateOf(ctx, id), { status: 'implemented', run: 'gated before: close' });
  const { at, ...flowEnd } = logOf(ctx, id).at(-1);
  assert.deepEqual(flowEnd, {
    event: 'flow_end',
    ended: 'gated before: close',
    status: 'implemented',
    commits: [],
    note: 'the step gate of close failed: status == "merged"',
  });
  assert.deepEqual(
    commitsSince(ctx, base).map(({ subject, trailers }) => [subject, trailers[1]]),
    [
      [`${id}: resumed at close`, 'Bl-Step: close'],
      [`${id}: close gated before`, 'Bl-Step: close'],
    ],
  );
});

/** A gate on the subflow self_check: true while the story has no task child. */
const SELF_CHECK_GATE = { 'gates.yaml': 'step_gates:\n  self_check: [\'children("task").size() == 0\']\n' };

/** A fake step that makes a task child of the story in its box's commit, and succeeds. */
const addTask = (/** @type {any} */ step) => {
  step.stage((/** @type {any} */ w) => {
    const task = w.create('task', 'a task', { state: { status: 'draft', run: 'idle' }, by: 'operator' });
    w.graph('containment', (value) => ({ ...value, [task]: { parent: step.id } }));
  });
  return 'success';
};

test("a subflow's gate is checked when a resume starts at the subflow's first node", async () => {
  const ctx = backlog(SELF_CHECK_GATE);
  const [id] = await createItems(ctx, [
    { type: 'story', state: { status: 'in_review', run: 'gated before: deliver/self_check/test_unit' } },
    { type: 'task', state: { status: 'draft', run: 'idle' } },
  ]);
  await setGraph(ctx, 'containment', { 'T-1': { parent: id } });
  const base = head(ctx);
  const { catalogue, ran } = fakeSteps();
  const result = await runFlow(ctx, { id, by: 'operator', resume: true, catalogue });
  const gate = 'children("task").size() == 0';
  assert.deepEqual(result, { held: [{ entry: gate, text: gate }] });
  assert.deepEqual(ran, []);
  assert.equal(head(ctx), base, 'no commit');
});

test("a subflow's gate is checked when deliver's fix arrow enters self_check from outside", async () => {
  const ctx = backlog(SELF_CHECK_GATE);
  const id = await story(ctx, { status: 'in_progress', run: 'idle' });
  const { catalogue, ran } = fakeSteps({
    in_unit: 'failure', // a loose story: deliver
    'deliver/peer_review/findings_closed': 'failure',
    'deliver/fix': addTask,
  });
  const result = await runFlow(ctx, { id, by: 'operator', entry: 'deliver', catalogue });
  assert.deepEqual(result, {
    ended: 'gated before: deliver/self_check/test_unit',
    status: 'in_review',
    outcome: 'success',
  });
  assert.equal(ran.filter((box) => box === 'deliver/self_check/test_unit').length, 1, 'entered once, then gated');
  assert.deepEqual(ran.slice(-3), ['deliver/peer_review/findings_closed', 'deliver/peer_round_cap', 'deliver/fix']);
});

test("a loop inside self_check back to test_unit does not check self_check's gate", async () => {
  const ctx = backlog(SELF_CHECK_GATE);
  const id = await story(ctx, { status: 'in_progress', run: 'idle' });
  const { catalogue, ran } = fakeSteps({
    in_unit: 'failure',
    'deliver/self_check/test_unit': ['failure', 'success'],
    'deliver/self_check/count_test_fix': addTask, // the gate is false from here on
  });
  const result = await runFlow(ctx, { id, by: 'operator', entry: 'deliver', catalogue });
  assert.deepEqual(result, { ended: 'stop', status: 'ready_for_merge', outcome: 'success' });
  assert.deepEqual(ran.slice(0, 6), [
    'in_unit',
    'deliver/self_check/test_unit',
    'deliver/self_check/count_test_fix',
    'deliver/self_check/test_cap',
    'deliver/self_check/fix_test_failure',
    'deliver/self_check/test_unit',
  ]);
});

test('a failing post-condition turns success into failure, and the commit message names the failed entries', async () => {
  const ctx = engineBacklog({
    'defined-steps.yaml': definedSteps((steps) => {
      steps.implement.after = ['status == "implemented"', 'status == "in_progress"'];
    }),
  });
  const id = await story(ctx, { status: 'refined', run: 'idle' });
  const base = head(ctx);
  const { catalogue, ran } = fakeSteps({ wait_implement: 'failure' });
  const result = await runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue });
  assert.deepEqual(result, { ended: 'stop', status: 'in_progress', outcome: 'failure' });
  assert.deepEqual(ran, ['prepare', 'implement', 'notify_implement', 'wait_implement']);
  const implement = commitsSince(ctx, base)[2];
  assert.equal(implement.subject, `${id}: implement failure`);
  assert.match(implement.message, /the post-conditions of implement failed: status == "implemented"\n/);
});

test("ctx.commit commits at once, before the box's commit, so the box's post-condition reads what it wrote", async () => {
  const finding = { id: 'R1-1', round: 1, category: 'Nit', text: 'name the constant', file: '', state: 'open' };
  /**
   * Run a story in the feature F-1 from prepare, with an implement step that writes F-1's findings
   * through `write`, and give the implement box's outcome and the subjects of the commits after it.
   * @param {(step: any, fn: (w: any) => void) => Promise<void>|void} write
   */
  const implementWriting = async (write) => {
    const ctx = withAfter(['findings.size() == 1']);
    const [feature, id] = await createItems(ctx, [
      { type: 'feature', state: { status: 'draft', run: 'idle' } },
      { type: 'story', state: { status: 'refined', run: 'idle' } },
    ]);
    await setGraph(ctx, 'containment', { [id]: { unit: feature } });
    const base = head(ctx);
    const { catalogue } = fakeSteps({
      implement: async (/** @type {any} */ step) => {
        await write(step, (w) => w.findings(feature, () => [finding]));
        return 'success';
      },
      wait_implement: 'failure',
    });
    await runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue });
    return { id, commits: commitsSince(ctx, base) };
  };
  const written = await implementWriting((step, fn) => step.commit('wrote', fn));
  // The commits: run started, prepare, the write, implement.
  const [, , wrote, box] = written.commits;
  assert.equal(wrote.subject, `${written.id}: implement wrote`);
  assert.deepEqual(wrote.trailers, ['Bl-Flow: story', 'Bl-Step: implement', 'Bl-Item: F-1']);
  assert.equal(box.subject, `${written.id}: implement success`);
  // The same write staged into the box's commit is seen by the post-condition too.
  const staged = await implementWriting((step, fn) => step.stage(fn));
  assert.equal(staged.commits[2].subject, `${staged.id}: implement success`);
});

// ---- repo contexts and the worktree snapshot ----

/** Two repo contexts of fresh repos, and a `repoContexts` that gives them. */
function twoRepos() {
  const repos = [tempRepo('a'), tempRepo('b')];
  return { repos, repoContexts: () => repos };
}

/** A backlog whose implement box has the post-conditions `after`. */
const withAfter = (/** @type {string[]} */ after) =>
  engineBacklog({
    'defined-steps.yaml': definedSteps((steps) => {
      steps.implement.after = after;
    }),
  });

/** The outcome of the implement box of a run from prepare, from its commit's subject. */
const implementOutcome = (ctx, base) => commitsSince(ctx, base)[2].subject.split(' ').at(-1);

/** Write the file `new` in `dir`. */
const addFile = (/** @type {string} */ dir) => writeFileSync(join(dir, 'new'), '');

/** Write the file `new` in `dir` and commit it. */
function commitFile(/** @type {string} */ dir) {
  addFile(dir);
  git(dir, 'add', 'new');
  git(dir, 'commit', '-q', '-m', 'new');
}

/**
 * Run a story from prepare to wait_implement, with `implement` as the implement step and the repo
 * contexts of `twoRepos`, and give the implement box's outcome.
 * @param {string[]} after  the post-conditions of implement
 * @param {(dir: string) => void} implement  changes the worktree of the second repo
 */
async function implementWith(after, implement) {
  const ctx = withAfter(after);
  const id = await story(ctx, { status: 'refined', run: 'idle' });
  const base = head(ctx);
  const { repos, repoContexts } = twoRepos();
  const { catalogue } = fakeSteps({
    implement: () => {
      implement(repos[1].worktree_path);
      return 'success';
    },
    wait_implement: 'failure',
  });
  await runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue, repoContexts });
  return implementOutcome(ctx, base);
}

test("each step gets the repo contexts as ctx.repos, and each repo's HEAD and status before the step as ctx.snapshot", async () => {
  const ctx = backlog();
  const id = await story(ctx, { status: 'refined', run: 'idle' });
  const { repos, repoContexts } = twoRepos();
  /** @type {unknown[]} */
  const seen = [];
  // The content hash is tested in steps/worktrees.test.js.
  const record = (/** @type {any} */ step) =>
    seen.push({ repos: step.repos, snapshot: step.snapshot.map(({ content, ...rest }) => rest) });
  const { catalogue } = fakeSteps({
    prepare: (/** @type {any} */ step) => {
      record(step);
      addFile(repos[1].worktree_path);
      return 'success';
    },
    implement: (/** @type {any} */ step) => {
      record(step);
      return 'success';
    },
    wait_implement: 'failure',
  });
  await runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue, repoContexts });
  const [a, b] = repos.map((repo) => git(repo.worktree_path, 'rev-parse', 'HEAD'));
  assert.deepEqual(seen.slice(0, 2), [
    {
      repos,
      snapshot: [
        { repo: 'a', head: a, status: '' },
        { repo: 'b', head: b, status: '' },
      ],
    },
    {
      repos,
      snapshot: [
        { repo: 'a', head: a, status: '' },
        { repo: 'b', head: b, status: '?? new' },
      ],
    },
  ]);
});

test('worktree_unchanged() as a post-condition is false after a step commits in one repo or leaves an uncommitted file, and true after a step that changes nothing', async () => {
  assert.equal(await implementWith(['worktree_unchanged()'], commitFile), 'failure', 'a commit');
  assert.equal(await implementWith(['worktree_unchanged()'], addFile), 'failure', 'an uncommitted file');
  assert.equal(await implementWith(['worktree_unchanged()'], () => {}), 'success', 'no change');
});

test('worktree_clean() as a post-condition is false while one repo has an uncommitted change, and true after the change is committed', async () => {
  assert.equal(await implementWith(['worktree_clean()'], addFile), 'failure', 'an uncommitted change');
  assert.equal(await implementWith(['worktree_clean()'], commitFile), 'success', 'the change committed');
});

test('worktree_unchanged() in a step gate is a FlowCrash: it is a post-condition', async () => {
  const ctx = backlog({ 'gates.yaml': "step_gates:\n  close: ['worktree_unchanged()']\n" });
  const id = await story(ctx, { status: 'implemented', run: 'idle', next: 'close' });
  const { catalogue, ran } = fakeSteps();
  const crash = await runFlow(ctx, { id, by: 'operator', resume: true, catalogue }).catch((e) => e);
  assert.ok(crash instanceof FlowCrash);
  assert.equal(crash.message, 'close: worktree_unchanged(): worktree_unchanged() is a post-condition');
  assert.deepEqual(ran, []);
});

test("each step gets the op context's {{#bl}} runner as ctx.bl", async () => {
  const lines = [];
  const ctx = { ...backlog(), bl: async (/** @type {string} */ line) => (lines.push(line), `ran ${line}`) };
  const id = await story(ctx, { status: 'implemented', run: 'idle' });
  /** @type {string[]} */
  const texts = [];
  const { catalogue } = fakeSteps({
    close: async (/** @type {any} */ step) => (texts.push(await step.bl(`show ${step.id}`)), 'success'),
  });
  await runFlow(ctx, { id, by: 'operator', entry: 'close', catalogue });
  assert.deepEqual(lines, [`show ${id}`]);
  assert.deepEqual(texts, [`ran show ${id}`]);
});

test('with the default repoContexts, ctx.repos is empty, and worktree_clean() and worktree_unchanged() are true', async () => {
  const ctx = withAfter(['worktree_clean()', 'worktree_unchanged()']);
  const id = await story(ctx, { status: 'refined', run: 'idle' });
  const base = head(ctx);
  /** @type {unknown[]} */
  const seen = [];
  const { catalogue } = fakeSteps({
    implement: (/** @type {any} */ step) => {
      seen.push(step.repos, step.snapshot);
      return 'success';
    },
    wait_implement: 'failure',
  });
  await runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue });
  assert.deepEqual(seen, [[], []]);
  assert.equal(implementOutcome(ctx, base), 'success');
});

test("runFlow_prints_and_logs_step_note: a step's note is printed with its box path, and is the flow_end note when its arrow is stop", async (t) => {
  const printed = [];
  t.mock.method(process.stderr, 'write', (/** @type {string} */ text) => printed.push(text));
  const ctx = backlog();
  const id = await story(ctx, { status: 'in_progress', run: 'idle', next: 'wait_implement' });
  const { catalogue } = fakeSteps({ wait_implement: () => ({ outcome: 'failure', note: 'why' }) });
  const result = await runFlow(ctx, { id, by: 'operator', resume: true, catalogue });
  t.mock.restoreAll();
  assert.deepEqual(result, { ended: 'stop', status: 'in_progress', outcome: 'failure' });
  assert.deepEqual(printed, ['wait_implement: why\n']);
  const { at, ...flowEnd } = logOf(ctx, id).at(-1);
  assert.deepEqual(flowEnd, {
    event: 'flow_end',
    ended: 'stop',
    outcome: 'failure',
    status: 'in_progress',
    commits: [],
    note: 'why',
  });
});

test('runFlow_step_note_comes_before_post_condition_notes, and a note of a box the flow goes on from is printed only', async (t) => {
  const printed = [];
  t.mock.method(process.stderr, 'write', (/** @type {string} */ text) => printed.push(text));
  const ctx = engineBacklog({
    'defined-steps.yaml': definedSteps((steps) => {
      steps.implement.after = ['status == "implemented"'];
    }),
  });
  const id = await story(ctx, { status: 'refined', run: 'idle' });
  const { catalogue } = fakeSteps({
    prepare: () => ({ outcome: 'success', note: 'prepared' }),
    implement: () => ({ outcome: 'success', note: 'one' }),
    wait_implement: () => ({ outcome: 'failure', note: 'gave up' }),
  });
  await runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue });
  t.mock.restoreAll();
  assert.deepEqual(printed, ['prepare: prepared\n', 'implement: one\n', 'wait_implement: gave up\n']);
  // implement's note is in its own commit message, beside its post-condition note.
  const implement = git(ctx.backlogDir, 'log', '--format=%B', '--grep', `${id}: implement failure`);
  assert.match(implement, /one; the post-conditions of implement failed: status == "implemented"/);
  assert.equal(logOf(ctx, id).at(-1).note, 'gave up');
});

test('runFlow_waiting_flow_end_keeps_the_newest_note: a flow_end at a wait box holds the notes of the newest box that had any', async () => {
  const rows = [
    // [what, the plan of the boxes before the wait, the flow_end note]
    [
      'a noted failure, then a box with no note',
      { implement: () => ({ outcome: 'failure', note: 'blocked' }) },
      'blocked',
    ],
    ['no note', { implement: 'failure' }, undefined],
    [
      'a noted box after the noted failure',
      {
        implement: () => ({ outcome: 'failure', note: 'blocked' }),
        notify_implement: () => ({ outcome: 'failure', note: 'not sent' }),
      },
      'not sent',
    ],
  ];
  for (const [what, plan, note] of rows) {
    const ctx = backlog();
    const id = await story(ctx, { status: 'refined', run: 'idle' });
    const { catalogue } = waitingSteps(/** @type {Record<string, any>} */ (plan));
    const result = await runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue });
    assert.equal(result.ended, 'waiting: wait_implement', what);
    assert.equal(logOf(ctx, id).at(-1).note, note, what);
  }
});

test("runFlow_gives_step_evaluate: ctx.evaluate evaluates over the box's record as the gates do, and names the expression when it throws", async () => {
  const ctx = backlog();
  const id = await story(ctx, { status: 'refined', run: 'idle', counters: { r: { value: 2, threshold: 3 } } });
  /** @type {unknown[]} */
  const seen = [];
  const { catalogue } = fakeSteps({
    prepare: async (/** @type {any} */ step) => {
      seen.push(await step.evaluate('status == "refined" && counters.r.value < counters.r.threshold'));
      seen.push(await step.evaluate(`item("${id}").status`));
      return 'success';
    },
    implement: (/** @type {any} */ step) => step.evaluate('worktree_unchanged()'),
  });
  const crash = await runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue }).catch((e) => e);
  // item() of the running item reads the status the invocation reached, as a gate's does.
  assert.deepEqual(seen, [true, 'refined']);
  assert.ok(crash instanceof FlowCrash);
  assert.equal(crash.message, 'implement: worktree_unchanged(): worktree_unchanged() is a post-condition');
});

test('a shop predicate in a status gate passes or fails the gate by its exit status, and exit 127 is a FlowCrash that names the expression', async () => {
  const shop = [
    'repos: {}',
    'plugin_registry:',
    '  predicates:',
    `    readme_mentions: 'grep -q {{args.0}} README.md'`,
    `    missing: 'exit 127'`,
    '',
  ].join('\n');
  /** The result of closing an implemented story whose gate of done is `gate`. */
  const close = async (gate) => {
    const flows = { 'story.yaml': storyFlow((flow) => (flow.statuses.done = { gate: [gate] })) };
    const ctx = engineBacklog({ 'defined-steps.yaml': definedSteps(), ...flows }, shop);
    writeFileSync(join(ctx.backlogDir, 'README.md'), 'a widget\n');
    const id = await story(ctx, { status: 'implemented', run: 'idle', next: 'close' });
    const { catalogue } = fakeSteps();
    return runFlow(ctx, { id, by: 'operator', resume: true, catalogue }).catch((e) => e);
  };
  assert.deepEqual(await close('predicates.readme_mentions("widget")'), {
    ended: 'stop',
    status: 'done',
    outcome: 'success',
  });
  assert.deepEqual(await close('predicates.readme_mentions("gadget")'), {
    ended: 'gated: done',
    status: 'implemented',
    outcome: 'success',
  });
  const crash = await close('predicates.missing()');
  assert.ok(crash instanceof FlowCrash);
  assert.match(crash.message, /predicates\.missing\(\): plugin `exit 127` exited 127 \(exit 127\)/);
});

test('an outcome with no arrow commits an outcome entry and throws FlowCrash; the item then reads interrupted', async () => {
  // close runs succeed, which has only a success arrow; a failing post-condition makes it fail.
  const ctx = engineBacklog({
    'defined-steps.yaml': definedSteps((steps) => {
      steps.close.after = ['status == "merged"'];
    }),
  });
  const id = await story(ctx, { status: 'implemented', run: 'idle' });
  const { catalogue } = fakeSteps();
  await assert.rejects(runFlow(ctx, { id, by: 'operator', entry: 'close', catalogue }), {
    name: 'FlowCrash',
    message: 'close: no arrow for the outcome failure in config/flows/story.yaml',
  });
  const { at, ...outcome } = logOf(ctx, id).at(-1);
  assert.deepEqual(outcome, {
    event: 'outcome',
    box: 'close',
    outcome: 'failure',
    note: 'the post-conditions of close failed: status == "merged"',
    by: 'operator',
  });
  const state = stateOf(ctx, id);
  assert.equal(state.run, 'active: close');
  assert.equal(readRunState(ctx, id, state), 'interrupted: close');
});

test('a step that throws is a FlowCrash with no flow_end, and the item then reads interrupted at its box', async () => {
  const ctx = backlog();
  const id = await story(ctx, { status: 'refined', run: 'idle' });
  const { catalogue } = fakeSteps({
    implement: () => {
      throw new Error('the agent crashed');
    },
  });
  const crash = await runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue }).catch((e) => e);
  assert.ok(crash instanceof FlowCrash);
  assert.equal(crash.message, 'implement: the agent crashed');
  assert.deepEqual(
    logOf(ctx, id).map(({ event }) => event),
    ['created', 'flow_start'],
  );
  const state = stateOf(ctx, id);
  assert.deepEqual(state, { status: 'in_progress', run: 'active: implement', host: hostname() });
  assert.equal(readRunState(ctx, id, state), 'interrupted: implement');
  assert.equal(readRunState(ctx, id, { ...state, host: `not-${hostname()}` }), 'active: implement', 'another host');
});

test('the visit limit is a FlowCrash that names the box and the limit, with no flow_end', async () => {
  const ctx = backlog({ 'flow-set.yaml': 'max_box_visits: 2\ngate_recheck_minutes: 15\n' });
  const id = await story(ctx, { status: 'in_progress', run: 'idle', next: 'self_check/test_unit' });
  const { catalogue, ran } = fakeSteps({ 'self_check/test_unit': () => 'failure' });
  await assert.rejects(
    runFlow(ctx, { id, by: 'operator', resume: true, catalogue }),
    (error) => error instanceof FlowCrash && error.message === 'self_check/test_unit started 3 times (max_box_visits)',
  );
  assert.equal(ran.filter((box) => box === 'self_check/test_unit').length, 2);
  assert.equal(logOf(ctx, id).at(-1).event, 'flow_start');
  assert.equal(readRunState(ctx, id, stateOf(ctx, id)), 'interrupted: self_check/test_unit');
});

// ---- alerts ----

/** Routes where a class has a channel of its own, and the ended alerts reach `terminal`. */
const ROUTES = 'gated: [terminal]\ngated.needs_operator_action: [bell]\nended: [terminal]\nnotify: []\n';

/**
 * A backlog as `backlog(flows)` gives it, with the channels `terminal` and
 * `bell` (exit `codes`), `alerts` as config/alerts.yaml (by default uTop's)
 * and the uTop English texts.
 * @param {Record<string, string>} [flows]
 * @param {string} [alerts]
 * @param {Record<string, number>} [codes]
 */
function alerting(flows = {}, alerts = undefined, codes = { terminal: 0, bell: 0 }) {
  const channels = Object.fromEntries(Object.entries(codes).map(([name, code]) => [name, channel(name, code)]));
  return notifyBacklog({ flows: { 'defined-steps.yaml': definedSteps(), ...flows }, channels, alerts });
}

test('a failing step gate sends one gated alert to the channels of its classes and of gated, joined, and no ended alert', async () => {
  const gate = `step_gates:\n  close: [{ condition: 'false', class: needs_operator_action }, 'status == "merged"']\n`;
  const ctx = alerting({ 'gates.yaml': gate }, ROUTES);
  const id = await story(ctx, { status: 'implemented', run: 'idle', next: 'close' });
  const { catalogue } = fakeSteps();
  const result = await runFlow(ctx, { id, by: 'operator', resume: true, catalogue });
  assert.deepEqual(result, { ended: 'gated before: close', status: 'implemented' });
  const text = `${id} is held before close: false [needs_operator_action]\n`;
  assert.equal(delivered(ctx, 'bell'), text);
  assert.equal(delivered(ctx, 'terminal'), text, 'one alert, and no ended alert after it');
});

test('a failing status gate sends one gated alert with no box, and a dependency entry routes by gated with its item first', async () => {
  const ctx = alerting({}, ROUTES);
  const [id] = await createItems(ctx, [
    { type: 'story', state: { status: 'implemented', run: 'idle', next: 'close' } },
    { type: 'task', state: { status: 'draft', run: 'idle' } },
  ]);
  await setGraph(ctx, 'containment', { 'T-1': { parent: id } });
  const { catalogue } = fakeSteps();
  const result = await runFlow(ctx, { id, by: 'operator', resume: true, catalogue });
  assert.deepEqual(result, { ended: 'gated: done', status: 'implemented', outcome: 'success' });
  // uTop's gate of done gives this entry the class expected, which ROUTES sends by gated.
  assert.equal(delivered(ctx, 'terminal'), `${id} is held: children("task").all(c, c.closed) (T-1) [expected]\n`);
  assert.equal(delivered(ctx, 'bell'), null);

  const other = alerting({}, ROUTES);
  const [s1, s2] = await createItems(other, [
    { type: 'story', state: { status: 'implemented', run: 'idle', next: 'close' } },
    { type: 'story', state: { status: 'refined', run: 'idle' } },
  ]);
  await setGraph(other, 'dependency', { [s1]: { done: [{ [s2]: 'status == "done"' }] } });
  await runFlow(other, { id: s1, by: 'operator', resume: true, catalogue });
  assert.equal(delivered(other, 'terminal'), `${s1} is held: ${s2}: status == "done"\n`);
  assert.equal(delivered(other, 'bell'), null);
});

test("a gated alert's condition longer than 120 characters is cut at 120 with …", async () => {
  const condition = `status == "${'x'.repeat(130)}"`;
  const ctx = alerting({ 'gates.yaml': `step_gates:\n  close: ['${condition}']\n` }, ROUTES);
  const id = await story(ctx, { status: 'implemented', run: 'idle', next: 'close' });
  const { catalogue } = fakeSteps();
  await runFlow(ctx, { id, by: 'operator', resume: true, catalogue });
  assert.equal(delivered(ctx, 'terminal'), `${id} is held before close: ${condition.slice(0, 120)}…\n`);
});

test('a flow_end at stop sends one ended.normal alert, which uTop routes to [], so no channel runs', async () => {
  const utop = alerting();
  const id = await story(utop, { status: 'implemented', run: 'idle' });
  const { catalogue } = fakeSteps();
  const result = await runFlow(utop, { id, by: 'operator', entry: 'close', catalogue });
  assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' });
  assert.equal(delivered(utop, 'terminal'), null);
  assert.equal(delivered(utop, 'bell'), null);

  const routed = alerting({}, ROUTES);
  const other = await story(routed, { status: 'implemented', run: 'idle' });
  await runFlow(routed, { id: other, by: 'operator', entry: 'close', catalogue });
  assert.equal(delivered(routed, 'terminal'), `${other}: bl ended (normal)\n`);
});

test("a step that throws sends one ended.crash alert with the box's path and the error, and runFlow still throws FlowCrash", async () => {
  const ctx = alerting({}, BELL_ROUTES);
  const id = await story(ctx, { status: 'refined', run: 'idle' });
  const { catalogue } = fakeSteps({
    implement: () => {
      throw new Error('the agent crashed');
    },
  });
  const crash = await runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue }).catch((e) => e);
  assert.ok(crash instanceof FlowCrash);
  assert.equal(crash.message, 'implement: the agent crashed');
  const text = `${id} crashed at implement: implement: the agent crashed\n`;
  assert.equal(delivered(ctx, 'terminal'), text);
  assert.equal(delivered(ctx, 'bell'), text);
});

test('an ended.crash alert that throws prints one line, and runFlow throws the FlowCrash it is about', async (t) => {
  // With no language file, the alert's text read throws.
  const flows = { 'defined-steps.yaml': definedSteps() };
  const ctx = notifyBacklog({ flows, channels: { terminal: channel('terminal'), bell: channel('bell') }, texts: null });
  const id = await story(ctx, { status: 'refined', run: 'idle' });
  const { catalogue } = fakeSteps({
    implement: () => {
      throw new Error('the agent crashed');
    },
  });
  const printed = [];
  t.mock.method(process.stderr, 'write', (/** @type {string} */ text) => printed.push(text));
  const crash = await runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue }).catch((e) => e);
  t.mock.restoreAll();
  assert.ok(crash instanceof FlowCrash);
  assert.equal(crash.message, 'implement: the agent crashed');
  assert.deepEqual(printed, [
    `${id}: the ended.crash alert failed: the language 'en' has no template file templates/en.yaml\n`,
  ]);
});

test('runFlow_alert_failure_keeps_committed_result', async (t) => {
  // Each end commits first; then its alert's text is missing, and the result stands with no ended.crash alert.
  const texts = 'ended.crash: "{{item_id}} crash: {{error}}"\n';
  const alerts = 'gated: [terminal]\nended: [terminal]\nended.crash: [bell]\nnotify: []\n';
  const cases = [
    // [what, gates.yaml, the result, the alert, the missing names, the run state]
    [
      'step gate',
      "step_gates:\n  close: ['false']\n",
      { ended: 'gated before: close', status: 'implemented' },
      'gated',
      "'gated'",
      'gated before: close',
    ],
    [
      'status gate',
      undefined,
      { ended: 'gated: done', status: 'implemented', outcome: 'success' },
      'gated',
      "'gated.expected' or 'gated'",
      'gated: done',
    ],
    [
      'normal end',
      undefined,
      { ended: 'stop', status: 'done', outcome: 'success' },
      'ended.normal',
      "'ended.normal' or 'ended'",
      'idle',
    ],
  ];
  for (const [what, gates, want, alert, names, run] of cases) {
    const flows = { 'defined-steps.yaml': definedSteps(), ...(gates === undefined ? {} : { 'gates.yaml': gates }) };
    const ctx = notifyBacklog({
      flows,
      channels: { terminal: channel('terminal'), bell: channel('bell') },
      alerts,
      texts,
    });
    const state = { status: 'implemented', run: 'idle', next: 'close' };
    const [id] = await createItems(ctx, [{ type: 'story', state }]);
    // The status gate of done needs the story's task closed.
    if (what === 'status gate') {
      await createItems(ctx, [{ type: 'task', state: { status: 'draft', run: 'idle' } }]);
      await setGraph(ctx, 'containment', { 'T-1': { parent: id } });
    }
    const { catalogue } = fakeSteps();
    const printed = [];
    t.mock.method(process.stderr, 'write', (/** @type {string} */ text) => printed.push(text));
    const result = await runFlow(ctx, { id, by: 'operator', resume: true, catalogue }).catch((e) => e);
    t.mock.restoreAll();
    assert.deepEqual(result, want, what);
    assert.equal(stateOf(ctx, id).run, run, what);
    assert.equal(logOf(ctx, id).filter(({ event }) => event === 'flow_end').length, 1, what);
    assert.equal(delivered(ctx, 'bell'), null, `${what}: no ended.crash alert`);
    assert.deepEqual(
      printed.filter((line) => line.includes('alert failed')),
      [`${id}: the ${alert} alert failed: templates/en.yaml has no template named ${names}\n`],
      what,
    );
  }
});

test("the visit limit's ended.crash text holds started 21 times (max_box_visits) when the limit is 20", async () => {
  const ctx = alerting({ 'flow-set.yaml': 'max_box_visits: 20\ngate_recheck_minutes: 15\n' });
  const start = 'self_check/test_unit';
  const id = await story(ctx, { status: 'in_progress', run: 'idle', next: start });
  const { catalogue } = fakeSteps({ 'self_check/test_unit': () => 'failure' });
  const crash = await runFlow(ctx, { id, by: 'operator', resume: true, catalogue }).catch((e) => e);
  assert.ok(crash instanceof FlowCrash);
  assert.equal(delivered(ctx, 'terminal'), `${id} crashed at ${start}: ${start} started 21 times (max_box_visits)\n`);
});

test('an alert whose channels all fail prints one line that names it, after the lines of send, and the invocation ends as it would', async (t) => {
  const gate = `step_gates:\n  close: [{ condition: 'false', class: needs_operator_action }]\n`;
  // bell exits 127, a crash code of a plugin, which send prints as a line of its own.
  const ctx = alerting({ 'gates.yaml': gate }, BELL_ROUTES, { terminal: 1, bell: 127 });
  const id = await story(ctx, { status: 'implemented', run: 'idle', next: 'close' });
  const { catalogue } = fakeSteps();
  const printed = [];
  t.mock.method(process.stderr, 'write', (/** @type {string} */ text) => printed.push(text));
  const result = await runFlow(ctx, { id, by: 'operator', resume: true, catalogue });
  t.mock.restoreAll();
  assert.deepEqual(result, { ended: 'gated before: close', status: 'implemented' });
  assert.deepEqual(stateOf(ctx, id), { status: 'implemented', run: 'gated before: close' });
  const lines = printed.join('').split('\n').filter(Boolean);
  assert.match(lines[0], /^notify\.bell: .*exited 127/);
  assert.deepEqual(lines.slice(1), [`${id}: the gated.needs_operator_action alert reached no channel`]);
});

/** The story flow with a status on both sides of deliver's return. */
const BOTH_SIDES = {
  'story.yaml': storyFlow((flow) => {
    flow.steps.deliver.success = { status: 'merged', next: 'stop' };
  }),
};

test('a return node is never active, and a status on the arrow into it and one on the caller arrow are both made (case 4)', async () => {
  const ctx = backlog(BOTH_SIDES);
  const id = await story(ctx, { status: 'in_progress', run: 'idle' });
  const base = head(ctx);
  const { catalogue } = fakeSteps({ in_unit: 'failure' });
  const result = await runFlow(ctx, { id, by: 'operator', entry: 'deliver', catalogue });
  // merged is set only from ready_for_merge, which the arrow into deliver/_return_success sets.
  assert.deepEqual(result, { ended: 'stop', status: 'merged', outcome: 'success' });
  const runs = storedRuns(ctx, base, itemDir(ctx, id).path);
  assert.ok(runs.length > 10);
  assert.deepEqual(
    runs.filter((run) => run.includes('/_return_')),
    [],
  );
});

test("a failing gate on the caller's arrow out of a return node holds the transition at the return node (case 4)", async () => {
  const ctx = backlog(BOTH_SIDES);
  const id = await story(ctx, { status: 'in_progress', run: 'idle' });
  await setGraph(ctx, 'dependency', { [id]: { merged: [{ [id]: 'false' }] } });
  const { catalogue } = fakeSteps({ in_unit: 'failure' });
  const result = await runFlow(ctx, { id, by: 'operator', entry: 'deliver', catalogue });
  assert.deepEqual(result, { ended: 'gated: merged', status: 'ready_for_merge', outcome: 'success' });
  assert.deepEqual(stateOf(ctx, id), {
    status: 'ready_for_merge',
    run: 'gated: merged',
    held: { box: 'deliver/_return_success', outcome: 'success' },
  });
  assert.equal(logOf(ctx, id).at(-1).note, `the status gate of merged failed: ${id}: false`);
});

test('runFlow_second_return_transition_gate_sees_first_transition', async () => {
  // The arrow into deliver/_return_success sets ready_for_merge from in_review; the caller's
  // arrow then sets merged. Each status gate reads the status that the arrow before it reached.
  const gated = (gates) =>
    backlog({
      'story.yaml': storyFlow((flow) => {
        flow.steps.deliver.success = { status: 'merged', next: 'stop' };
        for (const [to, condition] of Object.entries(gates)) flow.statuses[to] = { gate: [condition] };
      }),
    });
  const cases = [
    // [gates, the result]
    [
      { ready_for_merge: 'status == "in_review"', merged: 'status == "ready_for_merge"' },
      { ended: 'stop', status: 'merged', outcome: 'success' },
    ],
    [{ merged: 'status == "in_review"' }, { ended: 'gated: merged', status: 'ready_for_merge', outcome: 'success' }],
    [
      { ready_for_merge: 'status == "ready_for_merge"' },
      { ended: 'gated: ready_for_merge', status: 'in_review', outcome: 'success' },
    ],
  ];
  for (const [gates, expected] of cases) {
    const ctx = gated(gates);
    const id = await story(ctx, { status: 'in_progress', run: 'idle' });
    const { catalogue } = fakeSteps({ in_unit: 'failure' });
    const result = await runFlow(ctx, { id, by: 'operator', entry: 'deliver', catalogue });
    assert.deepEqual(result, expected, JSON.stringify(gates));
  }
});

test('runFlow_second_return_transition_gate_sees_self_item_status', async () => {
  // As above, but each condition looks the item up by its id: the gate of merged must read
  // ready_for_merge, the status the arrow into deliver/_return_success reached, not in_progress.
  const REACHED = (/** @type {string} */ id) => `item("${id}").status == "ready_for_merge" && !item("${id}").closed`;
  const cases = [
    // [what, the merged gate, the dependency entries under merged (keys: self, other)]
    ['the flow gate', REACHED, null],
    ['a dependency entry that names the item itself', null, (id) => ({ self: REACHED(id) })],
    ['a dependency entry of another item that looks the item up', null, (id) => ({ other: REACHED(id) })],
  ];
  for (const [what, gate, dependency] of cases) {
    const ctx = backlog({
      'story.yaml': storyFlow((flow) => {
        flow.steps.deliver.success = { status: 'merged', next: 'stop' };
        if (gate !== null) flow.statuses.merged = { gate: [gate('S-1')] };
      }),
    });
    const [id, other] = await createItems(ctx, [
      { type: 'story', state: { status: 'in_progress', run: 'idle' } },
      { type: 'story', state: { status: 'draft', run: 'idle' } },
    ]);
    assert.equal(id, 'S-1');
    if (dependency !== null) {
      const named = { self: id, other };
      const entries = Object.entries(dependency(id)).map(([key, expr]) => ({ [named[key]]: expr }));
      await setGraph(ctx, 'dependency', { [id]: { merged: entries } });
    }
    const { catalogue } = fakeSteps({ in_unit: 'failure' });
    const result = await runFlow(ctx, { id, by: 'operator', entry: 'deliver', catalogue });
    assert.deepEqual(result, { ended: 'stop', status: 'merged', outcome: 'success' }, what);
  }
});

test('an arrow whose derived from does not hold the status stops the invocation with a note, and keeps the status', async () => {
  const ctx = backlog();
  const id = await story(ctx, { status: 'draft', run: 'idle', next: 'close' });
  const { catalogue } = fakeSteps();
  const result = await runFlow(ctx, { id, by: 'operator', resume: true, catalogue });
  assert.deepEqual(result, { ended: 'stop', status: 'draft', outcome: 'success' });
  assert.deepEqual(stateOf(ctx, id), { status: 'draft', run: 'idle' });
  assert.equal(logOf(ctx, id).at(-1).note, 'the success arrow of close sets done only from implemented');
});

test('runFlow is refused, with no commit, while another process holds the item lock, and names its pid', async () => {
  const ctx = backlog();
  const id = await story(ctx, { status: 'implemented', run: 'idle' });
  const base = head(ctx);
  const child = await holdLockInChild(itemLockPath(ctx.backlogDir, id));
  try {
    const { catalogue, ran } = fakeSteps();
    await assert.rejects(runFlow(ctx, { id, by: 'operator', entry: 'close', catalogue }), {
      message: `${id}: process ${child.pid} runs or waits on this item; bl stop ${id} ends it`,
    });
    assert.deepEqual(ran, []);
    assert.equal(head(ctx), base);
  } finally {
    await child.kill();
  }
});

test('runFlow_removes_sigusr2_listener_when_lock_open_fails: a refused lock and a lock file that cannot be opened', async () => {
  for (const [what, hold, error] of /** @type {const} */ ([
    ['another process holds it', (/** @type {string} */ path) => holdLockInChild(path), /runs or waits on this item/],
    [
      'the lock path is a directory',
      async (/** @type {string} */ path) => void mkdirSync(path, { recursive: true }),
      { code: 'EISDIR' },
    ],
  ])) {
    const ctx = backlog();
    const id = await story(ctx, { status: 'implemented', run: 'idle' });
    const before = process.listenerCount('SIGUSR2');
    const child = await hold(itemLockPath(ctx.backlogDir, id));
    try {
      const { catalogue } = fakeSteps();
      await assert.rejects(runFlow(ctx, { id, by: 'operator', entry: 'close', catalogue }), error, what);
      assert.equal(process.listenerCount('SIGUSR2'), before, what);
    } finally {
      await child?.kill();
    }
  }
});

// ---- the agent session in state.json ----

const SESSION = { box: 'implement', profile: 'replay', id: 's-1' };

test("ctx.session commits state.json with the box's session at once, and the box's commit drops it", async () => {
  const ctx = backlog();
  const id = await story(ctx, { status: 'refined', run: 'idle' });
  const base = head(ctx);
  /** @type {unknown} */
  let seen;
  const { catalogue } = fakeSteps({
    implement: async (/** @type {any} */ step) => {
      await step.session({ profile: 'replay', id: 's-1' });
      seen = stateOf(ctx, id);
      return 'success';
    },
  });
  await runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue });
  assert.deepEqual(seen, { status: 'in_progress', run: 'active: implement', host: hostname(), session: SESSION });
  const commits = commitsSince(ctx, base);
  const at = commits.findIndex(({ subject }) => subject === `${id}: implement session s-1`);
  assert.deepEqual(commits[at].trailers, ['Bl-Flow: story', 'Bl-Step: implement', `Bl-Item: ${id}`]);
  assert.equal(commits[at + 1].subject, `${id}: implement success`);
  const path = itemDir(ctx, id).path;
  assert.equal(JSON.parse(git(ctx.backlogDir, 'show', `${commits[at + 1].sha}:${path}/state.json`)).session, undefined);
});

test('a resumed invocation keeps the session in its flow_start commit, and an entry at the box does not', async () => {
  // A stored session names the active box (checkState), and a resume of it starts there.
  const cases = [
    // [what, start, resume, the session the step sees]
    ['resumed at the box', 'implement', true, SESSION],
    ['started by an entry at the box', 'implement', false, undefined],
  ];
  for (const [what, start, resume, want] of cases) {
    // An entry `again` that starts at the box on an interrupted item.
    const again = { from: ['in_progress'], run_states: ['interrupted'], start };
    const ctx = backlog({ 'story.yaml': storyFlow((flow) => (flow.entries.again = again)) });
    const state = { status: 'in_progress', run: 'active: implement', host: hostname(), session: SESSION };
    const id = await story(ctx, state);
    /** @type {unknown[]} */
    const seen = [];
    const look = (/** @type {any} */ step) => {
      seen.push(stateOf(ctx, step.id).session);
      return 'success';
    };
    const { catalogue } = fakeSteps({ [start]: look });
    const how = resume ? { resume: true } : { entry: 'again' };
    await runFlow(ctx, { id, by: 'operator', ...how, catalogue });
    // The first run of the box; a later one comes after a box's commit, which holds no session.
    assert.deepEqual(seen[0], want, what);
  }
});

// ---- an interactive step with no terminal ----

test('an interactive step with no terminal does not start: the invocation ends idle with that box next', async (t) => {
  const ctx = backlog();
  const id = await story(ctx, { status: 'refined', run: 'idle' });
  const { catalogue, ran } = fakeSteps();
  const interactive = { ...catalogue, agent: { ...catalogue.agent, interactive: () => true } };
  const printed = [];
  t.mock.method(process.stderr, 'write', (/** @type {string} */ text) => printed.push(text));
  const result = await runFlow(ctx, {
    id,
    by: 'operator',
    entry: 'run',
    catalogue: interactive,
    tty: '/nonexistent/tty',
  });
  t.mock.restoreAll();
  assert.deepEqual(result, { ended: 'stop', status: 'in_progress', outcome: 'success' });
  assert.deepEqual(ran, ['prepare']);
  assert.deepEqual(stateOf(ctx, id), { status: 'in_progress', run: 'idle', next: 'implement' });
  const { at, ...end } = logOf(ctx, id).at(-1);
  assert.deepEqual(end, {
    event: 'flow_end',
    ended: 'stop',
    outcome: 'success',
    status: 'in_progress',
    commits: [],
    note: 'no terminal for the interactive step implement',
  });
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%s'), `${id}: implement no terminal`);
  assert.deepEqual(printed, [
    'implement: no terminal for the interactive step implement\n',
    `run \`bl resume ${id}\` to continue\n`,
  ]);

  // With a terminal it opens, the step runs.
  const other = await story(ctx, { status: 'refined', run: 'idle' });
  const { catalogue: steps, ran: runs } = fakeSteps();
  const withTerminal = { ...steps, agent: { ...steps.agent, interactive: () => true } };
  await runFlow(ctx, {
    id: other,
    by: 'operator',
    entry: 'run',
    catalogue: withTerminal,
    tty: '/dev/null',
  });
  assert.ok(runs.includes('implement'));
});

test('a resumed interactive step with no terminal keeps the box session for the next bl resume', async () => {
  const ctx = backlog();
  const id = await story(ctx, { status: 'in_progress', run: 'idle', next: 'implement', session: SESSION });
  const { catalogue, ran } = fakeSteps();
  const interactive = { ...catalogue, agent: { ...catalogue.agent, interactive: () => true } };
  await stderrOfAsync(() =>
    runFlow(ctx, { id, by: 'operator', resume: true, catalogue: interactive, tty: '/nonexistent/tty' }),
  );
  assert.deepEqual(ran, []);
  assert.deepEqual(stateOf(ctx, id), { status: 'in_progress', run: 'idle', next: 'implement', session: SESSION });
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%s'), `${id}: implement no terminal`);
});

test("a step's has_terminal() opens the invocation's terminal, not the process's", async () => {
  // Each terminal fails one way when the step reads /dev/tty: the missing one where the process has
  // a terminal, /dev/null where it has none.
  const seen = [];
  for (const tty of ['/nonexistent/tty', '/dev/null']) {
    const ctx = backlog();
    const id = await story(ctx, { status: 'refined', run: 'idle' });
    const look = async (/** @type {any} */ step) => {
      seen.push(await step.evaluate('has_terminal()'));
      return 'success';
    };
    const { catalogue } = fakeSteps({ prepare: look });
    await runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue, tty });
  }
  assert.deepEqual(seen, [false, true]);
});

test('a stored state that the flow no longer has is reset first, in its own commit with a reset entry', async (t) => {
  const ctx = backlog();
  const id = await story(ctx, { status: 'implemented', run: 'waiting: gone', counters: { rounds: { value: 2 } } });
  const base = head(ctx);
  const printed = [];
  t.mock.method(process.stderr, 'write', (/** @type {string} */ text) => printed.push(text));
  const { catalogue } = fakeSteps();
  const result = await runFlow(ctx, { id, by: 'operator', entry: 'close', catalogue });
  t.mock.restoreAll();
  assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' });

  const note = "no longer in the story flow: the box 'gone'";
  const log = logOf(ctx, id);
  assert.deepEqual(
    log.map(({ event }) => event),
    ['created', 'reset', 'flow_start', 'flow_end'],
  );
  const { at, ...reset } = log[1];
  assert.deepEqual(reset, { event: 'reset', run: 'waiting: gone', status: 'implemented', note });
  assert.deepEqual(printed, [`${id}: reset: ${note}\n`]);
  const commits = commitsSince(ctx, base);
  assert.deepEqual(commits[0].subject, `${id}: reset to the story flow`);
  assert.deepEqual(commits[0].trailers, ['Bl-Flow: story', `Bl-Item: ${id}`]);
  assert.deepEqual(stateOf(ctx, id), { status: 'done', run: 'idle', counters: { rounds: { value: 2 } } });
});

// ---- resume from the stored run state ----

const AT = '2026-11-28T10:00:00Z';

/** Append `entries` to the item's log in one store write. */
const appendLog = (ctx, id, ...entries) =>
  storeWrite(ctx, { message: 'chore: log' }, (w) => entries.forEach((entry) => w.log(id, { at: AT, ...entry })));

/** An `outcome` entry for `box`, as `bl outcome` writes it. */
const outcomeEntry = (box, outcome = 'success') => ({ event: 'outcome', box, outcome, by: 'operator' });

/** Resume the item `id` with the fake steps `catalogue`. */
const resume = (ctx, id, catalogue) => runFlow(ctx, { id, by: 'operator', resume: true, catalogue });

/** The log events after the `created` entry. */
const eventsOf = (ctx, id) =>
  logOf(ctx, id)
    .slice(1)
    .map(({ event }) => event);

test('resume on interrupted: <box> runs the box again', async () => {
  const ctx = backlog();
  const id = await story(ctx, { status: 'implemented', run: 'active: close', host: hostname() });
  const base = head(ctx);
  const { catalogue, ran } = fakeSteps();
  assert.deepEqual(await resume(ctx, id, catalogue), { ended: 'stop', status: 'done', outcome: 'success' });
  assert.deepEqual(ran, ['close']);
  assert.deepEqual(
    commitsSince(ctx, base).map(({ subject }) => subject),
    [`${id}: resumed at close`, `${id}: close success`],
  );
  const { event, resume: resumed } = logOf(ctx, id).at(-2);
  assert.deepEqual({ event, resumed }, { event: 'flow_start', resumed: true });
});

test('resume on interrupted: <box> with a last outcome entry for the box follows its arrow, and runs no step', async () => {
  const ctx = backlog();
  const id = await story(ctx, { status: 'implemented', run: 'active: close', host: hostname() });
  await appendLog(ctx, id, outcomeEntry('close'));
  const base = head(ctx);
  const { catalogue, ran } = fakeSteps();
  assert.deepEqual(await resume(ctx, id, catalogue), { ended: 'stop', status: 'done', outcome: 'success' });
  assert.deepEqual(ran, [], 'no step runs');
  // No step started, so the flow_start shares the commit of the outcome's arrow.
  const commits = commitsSince(ctx, base);
  assert.deepEqual(
    commits.map(({ subject, trailers }) => [subject, trailers]),
    [[`${id}: close success`, ['Bl-Flow: story', 'Bl-Step: close', `Bl-Item: ${id}`]]],
  );
  const path = itemDir(ctx, id).path;
  assert.deepEqual(git(ctx.backlogDir, 'show', '--name-only', '--format=', commits[0].sha).split('\n').sort(), [
    `${path}/log.jsonl`,
    `${path}/state.json`,
  ]);
  assert.deepEqual(eventsOf(ctx, id), ['outcome', 'flow_start', 'flow_end']);
  const { at, ...start } = logOf(ctx, id).at(-2);
  assert.deepEqual(start, { event: 'flow_start', resume: true, status: 'implemented', by: 'operator' });
  assert.deepEqual(stateOf(ctx, id), { status: 'done', run: 'idle' });
});

test('resume on waiting: <box> checks the log and the state again after the resume read them, before the box commits', async (t) => {
  /**
   * A waiting story with a logged success, resumed while another writer changes a file of the item
   * once the resume read the log: the box reads its repo contexts between the two.
   * @param {(ctx: any, id: string) => void} other
   */
  const resumeRacing = async (other) => {
    const ctx = backlog();
    const id = await story(ctx, { status: 'in_progress', run: 'waiting: wait_implement' });
    await appendLog(ctx, id, outcomeEntry('wait_implement'));
    const base = head(ctx);
    let calls = 0;
    const repoContexts = () => {
      if (++calls === 2) other(ctx, id);
      return [];
    };
    const { catalogue } = fakeSteps();
    const error = await runFlow(ctx, { id, by: 'operator', resume: true, catalogue, repoContexts }).then(
      () => null,
      (e) => e,
    );
    assert.ok(calls >= 2, 'the other writer ran');
    return { ctx, id, base, error };
  };
  await t.test('a newer outcome: the box follows it', async () => {
    const { ctx, id, base } = await resumeRacing((c, i) =>
      appendFileSync(
        join(itemPath(c, i), 'log.jsonl'),
        `${JSON.stringify({ at: AT, ...outcomeEntry('wait_implement', 'failure') })}\n`,
      ),
    );
    const [first] = commitsSince(ctx, base);
    assert.ok(first.subject.startsWith(`${id}: wait_implement failure`), first.subject);
  });
  await t.test('a new state: the box commits nothing, and the command fails', async () => {
    const moved = { status: 'implemented', run: 'idle' };
    const { ctx, id, base, error } = await resumeRacing((c, i) =>
      writeFileSync(join(itemPath(c, i), 'state.json'), `${JSON.stringify(moved)}\n`),
    );
    assert.match(String(error?.message), /changed while bl ran/);
    assert.deepEqual(commitsSince(ctx, base), []);
    assert.deepEqual(stateOf(ctx, id), moved);
  });
});

/** A `signature` entry, as `bl sign` writes it: no state entry. */
const SIGNATURE = {
  event: 'signature',
  section: 'Implementation Plan',
  principal: 'senior-eng',
  sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  sig: '-----BEGIN SSH SIGNATURE-----\nU1NIU0lHAAAAAQ==\n-----END SSH SIGNATURE-----\n',
};

test('resume on interrupted: <box> and on waiting: <box> follows an outcome entry for the box that a signature entry comes after, and runs no step there', async () => {
  const ctx = backlog();
  const interrupted = await story(ctx, { status: 'implemented', run: 'active: close', host: hostname() });
  await appendLog(ctx, interrupted, outcomeEntry('close'), SIGNATURE);
  const { catalogue, ran } = fakeSteps();
  assert.deepEqual(await resume(ctx, interrupted, catalogue), { ended: 'stop', status: 'done', outcome: 'success' });
  assert.deepEqual(ran, [], 'close does not run again');
  assert.deepEqual(eventsOf(ctx, interrupted), ['outcome', 'signature', 'flow_start', 'flow_end']);

  const waiting = await story(ctx, { status: 'in_progress', run: 'waiting: wait_implement' });
  await appendLog(ctx, waiting, outcomeEntry('wait_implement', 'failure'), SIGNATURE);
  const { catalogue: steps, ran: runs } = fakeSteps();
  assert.deepEqual(await resume(ctx, waiting, steps), { ended: 'stop', status: 'in_progress', outcome: 'failure' });
  assert.deepEqual(runs, [], 'the wait box runs no step, and its failure arrow ends the flow');
  assert.deepEqual(eventsOf(ctx, waiting), ['outcome', 'signature', 'flow_start', 'flow_end']);
});

test('resume on gated: <to> whose gate now passes makes the held transition with no step, and goes on', async () => {
  const ctx = backlog();
  const id = await story(ctx, {
    status: 'refined',
    run: 'gated: in_progress',
    held: { box: 'prepare', outcome: 'success' },
  });
  const base = head(ctx);
  const { catalogue, ran } = fakeSteps();
  assert.deepEqual(await resume(ctx, id, catalogue), { ended: 'stop', status: 'implemented', outcome: 'success' });
  assert.deepEqual(ran, RUN_BOXES.slice(1), 'prepare does not run again');
  const [first] = commitsSince(ctx, base);
  assert.equal(first.subject, `${id}: prepare success`);
  const path = itemDir(ctx, id).path;
  assert.deepEqual(JSON.parse(git(ctx.backlogDir, 'show', `${first.sha}:${path}/state.json`)), {
    status: 'in_progress',
    run: 'active: implement',
    host: hostname(),
  });
  assert.deepEqual(eventsOf(ctx, id), ['flow_start', 'flow_end']);
});

test('resume on gated: <to> held at a return node makes the held transition, and no return node is ever active', async () => {
  const ctx = backlog(BOTH_SIDES);
  const id = await story(ctx, {
    status: 'ready_for_merge',
    run: 'gated: merged',
    held: { box: 'deliver/_return_success', outcome: 'success' },
  });
  const base = head(ctx);
  const { catalogue, ran } = fakeSteps();
  assert.deepEqual(await resume(ctx, id, catalogue), { ended: 'stop', status: 'merged', outcome: 'success' });
  assert.deepEqual(ran, []);
  assert.deepEqual(storedRuns(ctx, base, itemDir(ctx, id).path), ['idle']);
});

test('resume on gated: <to> whose status left the arrow from writes idle and a flow_end that says so', async () => {
  const ctx = backlog();
  const [id] = await createItems(ctx, [
    { type: 'story', state: { status: 'draft', run: 'gated: done', held: { box: 'close', outcome: 'success' } } },
    { type: 'task', state: { status: 'draft', run: 'idle' } },
  ]);
  await setGraph(ctx, 'containment', { 'T-1': { parent: id } }); // the gate of done fails too
  const { catalogue, ran } = fakeSteps();
  assert.deepEqual(await resume(ctx, id, catalogue), { ended: 'stop', status: 'draft', outcome: 'success' });
  assert.deepEqual(ran, []);
  assert.deepEqual(stateOf(ctx, id), { status: 'draft', run: 'idle' });
  const { at, ...end } = logOf(ctx, id).at(-1);
  assert.deepEqual(end, {
    event: 'flow_end',
    ended: 'stop',
    outcome: 'success',
    status: 'draft',
    commits: [],
    note: 'the success arrow of close sets done only from implemented',
  });
});

test('resume on gated before: <box> whose step gate now passes starts the step, and on idle with next starts at next', async () => {
  const ctx = backlog({ 'gates.yaml': 'step_gates:\n  close: [\'status == "implemented"\']\n' });
  const gated = await story(ctx, { status: 'implemented', run: 'gated before: close' });
  const { catalogue, ran } = fakeSteps();
  assert.deepEqual(await resume(ctx, gated, catalogue), { ended: 'stop', status: 'done', outcome: 'success' });
  assert.deepEqual(ran, ['close']);

  const next = await story(ctx, { status: 'in_progress', run: 'idle', next: 'wait_implement' });
  const { catalogue: steps, ran: runs } = fakeSteps({ wait_implement: 'failure' });
  assert.deepEqual(await resume(ctx, next, steps), { ended: 'stop', status: 'in_progress', outcome: 'failure' });
  assert.deepEqual(runs, ['wait_implement']);
  assert.equal(git(ctx.backlogDir, 'log', '-2', '--format=%s').split('\n')[1], `${next}: resumed at wait_implement`);
});

test('resume commits nothing while a gate still fails, at waiting: <box> with no outcome, and on idle with no next', async () => {
  const ctx = backlog({ 'gates.yaml': 'step_gates:\n  close: [\'status == "merged"\']\n' });
  const [gated, before, waiting, idle] = await createItems(ctx, [
    { type: 'story', state: { status: 'implemented', run: 'gated: done', held: { box: 'close', outcome: 'success' } } },
    { type: 'story', state: { status: 'implemented', run: 'gated before: close' } },
    { type: 'story', state: { status: 'in_progress', run: 'waiting: wait_implement' } },
    { type: 'story', state: { status: 'refined', run: 'idle' } },
    { type: 'task', state: { status: 'draft', run: 'idle' } },
  ]);
  await setGraph(ctx, 'containment', { 'T-1': { parent: gated } });
  const base = head(ctx);
  const { catalogue, ran } = fakeSteps();
  const done = 'children("task").all(c, c.closed)';
  assert.deepEqual(await resume(ctx, gated, catalogue), {
    held: [{ entry: { condition: done, class: 'expected' }, text: `${done} (T-1)` }],
  });
  const merged = 'status == "merged"';
  assert.deepEqual(await resume(ctx, before, catalogue), { held: [{ entry: merged, text: merged }] });
  assert.deepEqual(await resume(ctx, waiting, catalogue), { held: [] });
  assert.deepEqual(await resume(ctx, idle, catalogue), { entries: ['refine', 'run', 'implement', 'supersede'] });
  assert.deepEqual(ran, []);
  assert.equal(head(ctx), base, 'no commit');
});

test('resume on active of another host is refused with no commit, and names that host', async () => {
  const ctx = backlog();
  const id = await story(ctx, { status: 'implemented', run: 'active: close', host: 'elsewhere' });
  const base = head(ctx);
  const { catalogue, ran } = fakeSteps();
  await assert.rejects(resume(ctx, id, catalogue), {
    message: new RegExp(`^${id}: active at close on the host elsewhere;`),
  });
  assert.deepEqual(ran, []);
  assert.equal(head(ctx), base);
});

test('a force entry after an outcome entry makes the outcome unused: resume runs the box again', async () => {
  const ctx = backlog();
  const id = await story(ctx, { status: 'implemented', run: 'active: close', host: hostname() });
  const force = { event: 'force', path: '/status', from: 'implemented', to: 'implemented', status: 'implemented' };
  await appendLog(ctx, id, outcomeEntry('close', 'failure'), { ...force, by: 'operator', note: 'retry' });
  const { catalogue, ran } = fakeSteps();
  assert.deepEqual(await resume(ctx, id, catalogue), { ended: 'stop', status: 'done', outcome: 'success' });
  assert.deepEqual(ran, ['close']);
});

// ---- suspend and wake ----

/** Wait until `check` is true. */
const until = (/** @type {string} */ what, /** @type {() => boolean} */ check) =>
  waitUntil(() => (check() ? true : undefined), what);

/** Close the task `task` in a commit, as its own flow would. */
const closeTask = (/** @type {any} */ ctx, /** @type {string} */ task) =>
  storeWrite(ctx, { message: `chore: close ${task}` }, (w) => w.state(task, { status: 'done', run: 'idle' }));

/** Close the task `task` in the working tree, with no commit, so only a signal or the timer sees it. */
const closeTaskUncommitted = (/** @type {any} */ ctx, /** @type {string} */ task) =>
  writeFileSync(join(itemPath(ctx, task), 'state.json'), `${JSON.stringify({ status: 'done', run: 'idle' })}\n`);

/**
 * A story at implemented with close next and one draft task child, so the status gate of done
 * fails: a resume runs close, where an entry is refused.
 */
async function storyWithTask(/** @type {any} */ ctx) {
  const [id, task] = await createItems(ctx, [
    { type: 'story', state: { status: 'implemented', run: 'idle', next: 'close' } },
    { type: 'task', state: { status: 'draft', run: 'idle' } },
  ]);
  await setGraph(ctx, 'containment', { [task]: { parent: id } });
  return { id, task };
}

const DONE_GATE = 'children("task").all(c, c.closed)';
/** The text of DONE_GATE while the task T-1 is open. */
const DONE_GATE_T1 = `${DONE_GATE} (T-1)`;

test('with waitForWake, a failing status gate commits gated: <to> and a flow_end and keeps the item lock; a commit that opens the gate wakes it within 2 seconds, and the same process resumes with the first by and goes on to stop', async (t) => {
  const ctx = backlog();
  const { id, task } = await storyWithTask(ctx);
  const { catalogue, ran } = fakeSteps();
  const run = suspending(t, ctx, { id, resume: true, by: 'F-1', catalogue });
  await until('the suspend', () => run.lines().includes(`${id}: suspended at gated: done: ${DONE_GATE_T1}`));
  assert.deepEqual(stateOf(ctx, id), {
    status: 'implemented',
    run: 'gated: done',
    held: { box: 'close', outcome: 'success' },
  });
  assert.deepEqual(eventsOf(ctx, id), ['flow_start', 'flow_end'], 'the flow_end is written at the suspend');
  await assert.rejects(resume(ctx, id, catalogue), {
    message: `${id}: process ${process.pid} runs or waits on this item; bl stop ${id} ends it`,
  });

  await closeTask(ctx, task);
  const at = Date.now();
  const result = await run.pending;
  const ms = Date.now() - at;
  t.mock.restoreAll();
  assert.ok(ms < 2000, `woke after ${ms} ms`);
  assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' });
  assert.deepEqual(ran, ['close'], 'close does not run again');
  assert.deepEqual(eventsOf(ctx, id), ['flow_start', 'flow_end', 'flow_start', 'flow_end']);
  const { at: _, ...resumed } = logOf(ctx, id).at(-2);
  assert.deepEqual(resumed, { event: 'flow_start', resume: true, status: 'implemented', by: 'F-1' });
  assert.deepEqual(stateOf(ctx, id), { status: 'done', run: 'idle' });
  assert.equal(holderOf(itemLockPath(ctx.backlogDir, id)), null, 'the lock is released');
});

test('a failing step gate suspends at gated before: <box>; a burst of commits gives one gate check, and a wake that still fails prints the failing entries again only when they changed', async (t) => {
  const ctx = backlog({ 'gates.yaml': 'step_gates:\n  close: [\'item("T-1").closed\', \'item("T-2").closed\']\n' });
  const [id] = await createItems(ctx, [
    { type: 'story', state: { status: 'implemented', run: 'idle', next: 'close' } },
    { type: 'task', state: { status: 'draft', run: 'idle' } },
    { type: 'task', state: { status: 'draft', run: 'idle' } },
  ]);
  const { catalogue, ran } = fakeSteps();
  /** @type {string[][]} the failing entries of each wait */
  const waits = [];
  const wake = async (/** @type {any} */ c, /** @type {any} */ suspend) => {
    waits.push(suspend.failing.map((/** @type {any} */ { text }) => text));
    return waitForWake(c, suspend);
  };
  const run = suspending(t, ctx, { id, resume: true, catalogue, wake });
  await until('the first wait', () => waits.length === 1);
  assert.deepEqual(stateOf(ctx, id), { status: 'implemented', run: 'gated before: close' });

  await closeTask(ctx, 'T-1');
  await until('the second wait', () => waits.length === 2);
  for (let i = 0; i < 3; i++) git(ctx.backlogDir, 'commit', '-q', '--allow-empty', '-m', `burst ${i}`);
  await until('the third wait', () => waits.length === 3);
  await new Promise((done) => setTimeout(done, BURST_MS * 2));
  assert.equal(waits.length, 3, 'the burst gave one gate check');

  await closeTask(ctx, 'T-2');
  const result = await run.pending;
  t.mock.restoreAll();
  assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' });
  assert.deepEqual(ran, ['close']);
  assert.deepEqual(waits, [
    ['item("T-1").closed', 'item("T-2").closed'],
    ['item("T-2").closed'],
    ['item("T-2").closed'],
  ]);
  assert.deepEqual(run.suspendLines(), [
    `${id}: suspended at gated before: close: item("T-1").closed, item("T-2").closed`,
    `${id}: suspended at gated before: close: item("T-2").closed`,
  ]);
  assert.equal(git(ctx.backlogDir, 'log', '-2', '--format=%s').split('\n')[1], `${id}: resumed at close`);
});

/** A step gate on `close` that holds the item until its task T-1 is closed. */
const gatedBefore = { 'gates.yaml': 'step_gates:\n  close: [\'item("T-1").closed\']\n' };

/** A wake that closes the task `task` in a commit and reports that the reflog saw it. */
const reflogWakeClosing = async (/** @type {any} */ ctx, /** @type {string} */ task) => {
  await closeTask(ctx, task);
  return /** @type {const} */ ('reflog');
};

test('a wake that goes on prints the wake line once, before the first step of the new invocation', async (t) => {
  const ctx = backlog(gatedBefore);
  const { id, task } = await storyWithTask(ctx);
  /** @type {string[]} the lines printed when close starts */
  let atClose = [];
  const { catalogue, ran } = fakeSteps({
    close: async () => {
      atClose = [...run.lines()];
      return 'success';
    },
  });
  const wake = (/** @type {any} */ c) => reflogWakeClosing(c, task);
  const run = suspending(t, ctx, { id, resume: true, catalogue, wake });
  const result = await run.pending;
  t.mock.restoreAll();
  assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' });
  assert.deepEqual(ran, ['close']);
  assert.equal(atClose.at(-1), `${id}: woke (reflog), going on from gated before: close`);
  // The first invocation is a resume that no wake started: it prints no wake line.
  assert.equal(run.wakeLines().length, 1, run.lines().join('\n'));
});

test('SIGUSR2 to a process whose step is running does not end it', async () => {
  const ctx = backlog();
  const id = await story(ctx, { status: 'implemented', run: 'idle' });
  const { catalogue } = fakeSteps({
    close: async () => {
      sendUsr2();
      await new Promise((done) => setTimeout(done, 100));
      return 'success';
    },
  });
  const result = await runFlow(ctx, { id, by: 'operator', entry: 'close', catalogue });
  assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' });
  assert.equal(process.listenerCount('SIGUSR2'), 0, 'the listener goes with the lock');
});

test('SIGUSR2 wakes a suspended process, and so does gate_recheck_minutes, with no commit and no signal', async (t) => {
  for (const [how, minutes, poke, expected] of [
    ['SIGUSR2', 15, sendUsr2, 'signal'],
    ['the timer', 0.02, () => {}, 'timer'],
  ]) {
    const base = backlog();
    const ctx = { ...base, flowSet: { ...base.flowSet, gateRecheckMinutes: minutes } };
    const { id, task } = await storyWithTask(ctx);
    const { catalogue } = fakeSteps();
    /** @type {{ source: unknown, ms: number }[]} each wake, and its time after the poke */
    const wakes = [];
    let closed = false;
    let at = 0;
    // The task closes just after the wake's own check (open) found it open, so the recheck
    // source cannot win: only the poke wakes the process.
    const wake = async (/** @type {any} */ c, /** @type {any} */ suspend) => {
      const open = async () => {
        const opened = await suspend.open();
        if (!closed) closeTaskUncommitted(ctx, task);
        closed = true;
        return opened;
      };
      const source = await waitForWake(c, { ...suspend, open });
      wakes.push({ source, ms: Date.now() - at });
      return source;
    };
    const run = suspending(t, ctx, { id, resume: true, catalogue, wake });
    await until('the task closes', () => closed);
    at = Date.now();
    /** @type {() => void} */ (poke)();
    const result = await run.pending;
    t.mock.restoreAll();
    assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' }, how);
    assert.equal(wakes.length, 1, how);
    assertWoke(wakes[0], String(expected), Number(minutes) * 60_000, String(how));
  }
});

test('a bl force of /run while suspended makes the process print that the run state changed, release the lock and return', async (t) => {
  const ctx = backlog();
  const { id } = await storyWithTask(ctx);
  const { catalogue } = fakeSteps();
  const run = suspending(t, ctx, { id, resume: true, catalogue });
  await until('the suspend', () => run.lines().some((line) => line.startsWith(`${id}: suspended`)));
  await storeWrite(ctx, { message: `${id}: force /run` }, (w) => {
    w.state(id, { status: 'implemented', run: 'idle', next: 'close' });
    const force = { event: 'force', path: '/run', from: 'gated: done', to: 'idle', status: 'implemented' };
    w.log(id, { at: AT, ...force, by: 'operator', note: 'by hand' });
  });
  const result = await run.pending;
  t.mock.restoreAll();
  assert.deepEqual(result, { ended: 'gated: done', status: 'implemented', outcome: 'success' });
  assert.equal(run.lines().at(-1), `${id}: the run state changed to idle; this process ends`);
  assert.deepEqual(run.wakeLines(), [], 'no wake line');
  assert.equal(holderOf(itemLockPath(ctx.backlogDir, id)), null);
  assert.deepEqual(eventsOf(ctx, id), ['flow_start', 'flow_end', 'force']);
});

test("invoke_on_a_closed_item_commits_no_reset: runFlow with resume on a closed item throws closedRefusal's message, runs no step and commits nothing, not even the flow-change reset", async () => {
  const cases = [
    // [the stored state; a box that the flow no longer has gets the flow-change reset on an open item]
    { status: 'done', run: 'active: close', host: hostname() },
    { status: 'done', run: 'waiting: gone' },
    { status: 'superseded', run: 'active: gone', host: hostname() },
    { status: 'done', run: 'idle', next: 'gone' },
  ];
  for (const state of cases) {
    const name = JSON.stringify(state);
    const ctx = backlog();
    const id = await story(ctx, state);
    const base = head(ctx);
    const { catalogue, ran } = fakeSteps();
    await assert.rejects(resume(ctx, id, catalogue), {
      message: `${id} is closed (status ${state.status}); no flow runs on a closed item; bl force ${id} /status <open status> reopens it`,
    });
    assert.deepEqual(ran, [], name);
    assert.equal(head(ctx), base, name);
    assert.deepEqual(stateOf(ctx, id), state, name);
    assert.equal(holderOf(itemLockPath(ctx.backlogDir, id)), null, name);
  }
});

/**
 * Write `text` as the `attributes.json` of the item `id` by hand, and commit it, as a direct edit
 * and a commit do.
 */
const commitAttributes = (/** @type {any} */ ctx, /** @type {string} */ id, /** @type {string} */ text) =>
  commitText(ctx.backlogDir, `${itemDir(ctx, id).path}/attributes.json`, text, `chore: edit ${id} by hand`);

/** An `attributes.json` that gives an item a fault: a key that its type does not declare. */
const BOGUS = '{ "bogus": true }\n';

test('an invocation on an item that has a fault, or whose open child has one, throws the faults before the flow-change reset and commits nothing; once fixed, it goes on to the reset and the entry checks', async (t) => {
  t.mock.method(process.stderr, 'write', () => true);
  const ctx = backlog();
  const state = { status: 'implemented', run: 'waiting: gone' };
  const [id, task] = await createItems(ctx, [
    { type: 'story', state },
    { type: 'task', state: { status: 'draft', run: 'idle' } },
  ]);
  await setGraph(ctx, 'containment', { [task]: { parent: id } });
  const { catalogue, ran } = fakeSteps();
  const start = () => runFlow(ctx, { id, by: 'operator', entry: 'close', catalogue });
  for (const broken of [id, task]) {
    commitAttributes(ctx, broken, BOGUS);
    const base = head(ctx);
    await assert.rejects(
      start(),
      (error) =>
        error instanceof StoreCheckError &&
        error.message.startsWith(
          `${id}: no flow starts or goes on while it or an open item under it has these faults:`,
        ) &&
        error.message.includes(`\n  ${broken} attributes.json`),
      broken,
    );
    assert.equal(head(ctx), base, broken);
    assert.deepEqual(stateOf(ctx, id), state, broken);
    assert.equal(holderOf(itemLockPath(ctx.backlogDir, id)), null, broken);
    commitAttributes(ctx, broken, '{}\n');
  }
  // Fixed: the reset commits, and the entry's status gate refuses, as the open task holds it.
  await assert.rejects(
    start(),
    (error) => !(error instanceof StoreCheckError) && /status gate of done/.test(error.message),
  );
  assert.deepEqual(eventsOf(ctx, id), ['reset']);
  assert.deepEqual(ran, []);
});

test('a suspended process whose item gets a fault wakes, and its next invocation ends it with the faults and no commit', async (t) => {
  const ctx = backlog();
  const { id } = await storyWithTask(ctx);
  const { catalogue } = fakeSteps();
  const run = suspending(t, ctx, { id, resume: true, catalogue });
  await until('the suspend', () => run.lines().some((line) => line.startsWith(`${id}: suspended`)));
  const events = eventsOf(ctx, id);
  commitAttributes(ctx, id, BOGUS);
  const base = head(ctx);
  await assert.rejects(
    run.pending,
    (error) => error instanceof StoreCheckError && error.message.includes(`\n  ${id} attributes.json`),
  );
  t.mock.restoreAll();
  assert.equal(head(ctx), base);
  assert.deepEqual(eventsOf(ctx, id), events);
  assert.equal(holderOf(itemLockPath(ctx.backlogDir, id)), null);
});

/**
 * Add the required section `Risk` to the story definition, and commit it: a change of the definition
 * that gives every open story a fault, with no change of the item.
 */
const commitRiskSection = (/** @type {any} */ ctx) =>
  commitStoryDefinition(ctx, (definition) => definition.sections.push({ name: 'Risk', required: true }));

test('a definition change gives the item a fault for a process that loaded the configuration before it: it ends a suspended process, and refuses the commit of a running box', async (t) => {
  const missing = (/** @type {string} */ id) => `\n  ${id} index.md: missing-section (Risk)`;
  // Suspended: the commit wakes the process, and the next invocation ends it with no commit.
  {
    const { catalogue } = fakeSteps();
    const ctx = started(catalogue);
    const { id } = await storyWithTask(ctx);
    const run = suspending(t, ctx, { id, resume: true, catalogue });
    await until('the suspend', () => run.lines().some((line) => line.startsWith(`${id}: suspended`)));
    const events = eventsOf(ctx, id);
    commitRiskSection(ctx);
    const base = head(ctx);
    const timeout = new Promise((done) => setTimeout(() => done('still suspended'), 3000).unref());
    const result = await Promise.race([run.pending.catch((/** @type {any} */ error) => error), timeout]);
    t.mock.restoreAll();
    assert.ok(result instanceof StoreCheckError && result.message.includes(missing(id)), String(result));
    assert.equal(head(ctx), base);
    assert.deepEqual(eventsOf(ctx, id), events);
    assert.equal(holderOf(itemLockPath(ctx.backlogDir, id)), null);
  }
  // Running: the change comes while the step of close runs, so the box's commit, which would close
  // the item, is refused, and the run crashes with the item active at the box.
  {
    /** @type {any} */
    let ctx;
    const { catalogue } = fakeSteps({
      close: () => {
        commitRiskSection(ctx);
        return 'success';
      },
    });
    ctx = started(catalogue);
    const id = await story(ctx, { status: 'implemented', run: 'idle', next: 'close' });
    const crash = await runFlow(ctx, { id, by: 'operator', resume: true, catalogue }).catch((e) => e);
    assert.ok(crash instanceof FlowCrash, String(crash));
    assert.ok(crash.cause instanceof StoreCheckError && crash.cause.message.includes(missing(id)), String(crash));
    assert.deepEqual(stateOf(ctx, id), { status: 'implemented', run: 'active: close', host: hostname() });
  }
});

test('an invocation decides by one definition, the one that the files hold after the pull: a new open status is no flow-change reset, and a new closed status ends a resume', async () => {
  for (const list of /** @type {const} */ (['open', 'closed'])) {
    const { catalogue } = fakeSteps();
    const ctx = started(catalogue);
    const id = await story(ctx, { status: 'draft', run: 'idle' });
    // Another clone adds the status parked and moves the story to it.
    commitStoryDefinition(ctx, (definition) => definition.statuses[list].push('parked'));
    commitText(
      ctx.backlogDir,
      `${itemDir(ctx, id).path}/state.json`,
      JSON.stringify({ status: 'parked', run: 'idle' }),
      'chore: park',
    );
    const base = head(ctx);
    const result = await runFlow(ctx, { id, by: 'operator', resume: true, catalogue }).catch((e) => e);
    if (list === 'closed') assert.match(String(result), new RegExp(`${id} is closed \\(status parked\\)`));
    else assert.ok('entries' in result, String(result));
    assert.equal(head(ctx), base, list);
    assert.deepEqual(stateOf(ctx, id), { status: 'parked', run: 'idle' }, list);
  }
});

/** @type {ReturnType<typeof utopBacklog>|undefined} */
let closeBase;

/**
 * Resume a story at close on a copy of one committed backlog, which this file builds once, with a
 * `current` that reads the configuration again and a close step that runs `change` on the copy.
 * Check that the flow crashes, that the last line of the crash matches `lastLine`, and that the
 * stored run state stays at close; give the crash.
 * @param {string} what  the case, for the messages of the checks
 * @param {(ctx: any) => void} change
 * @param {RegExp} lastLine
 * @returns {Promise<FlowCrash>}
 */
async function crashAtClose(what, change, lastLine) {
  /** @type {any} */
  let ctx;
  const { catalogue } = fakeSteps({
    close: () => {
      change(ctx);
      return 'success';
    },
  });
  closeBase ??= utopBacklog();
  ctx = started(catalogue, undefined, copyBacklog(closeBase));
  const id = await story(ctx, { status: 'implemented', run: 'idle', next: 'close' });
  const crash = await runFlow(ctx, { id, by: 'operator', resume: true, catalogue }).catch((e) => e);
  assert.ok(crash instanceof FlowCrash, `${what}: ${crash}`);
  assert.match(crash.message.split('\n').at(-1) ?? '', lastLine, what);
  assert.deepEqual(stateOf(ctx, id), { status: 'implemented', run: 'active: close', host: hostname() }, what);
  return crash;
}

test('a definition that a start refuses ends a running flow: the box commit that would close the item is refused', async () => {
  for (const [what, edit] of /** @type {const} */ ([
    ['implemented in both lists', (/** @type {any} */ d) => d.statuses.closed.push('implemented')],
    [
      'implemented moved to the closed list',
      (/** @type {any} */ d) => {
        d.statuses.open = d.statuses.open.filter((/** @type {string} */ s) => s !== 'implemented');
        d.statuses.closed.push('implemented');
      },
    ],
  ])) {
    // The crash says that the configuration changed under the process, and names the way on.
    const crash = await crashAtClose(
      what,
      (ctx) =>
        commitStoryDefinition(ctx, (d) => {
          d.sections.push({ name: 'Risk', required: true });
          edit(d);
        }),
      /configuration changed while this process ran.*bl resume/,
    );
    assert.ok(crash.cause instanceof ConfigurationFaults, what);
    assert.match(crash.message, /^close: config\//, what);
  }
});

test('a configuration file that a running flow cannot scan ends the flow with the way on, and no claim of a change', async () => {
  const crash = await crashAtClose(
    'a link loop',
    // A link to itself: reading its metadata fails with ELOOP.
    (ctx) => symlinkSync('views.yaml', join(ctx.backlogDir, 'config', 'views.yaml')),
    /could not scan the configuration files.*bl resume/,
  );
  assert.match(crash.message, /ELOOP/);
  // A scan that did not finish does not know whether the files changed, so it does not say so.
  assert.doesNotMatch(crash.message, /configuration changed/);
});

test('a state.json that is missing or does not parse wakes a suspended process, and its next invocation ends it with the faults that bl-validate gives', async (t) => {
  for (const [what, text] of /** @type {const} */ ([
    ['missing', null],
    ['not JSON', '{'],
    ['not an object', '[]'],
  ])) {
    const { catalogue } = fakeSteps();
    const ctx = started(catalogue);
    const { id } = await storyWithTask(ctx);
    const run = suspending(t, ctx, { id, resume: true, catalogue });
    await until('the suspend', () => run.lines().some((line) => line.startsWith(`${id}: suspended`)));
    const path = `${itemDir(ctx, id).path}/state.json`;
    if (text === null) {
      git(ctx.backlogDir, 'rm', '-q', path);
      git(ctx.backlogDir, 'commit', '-q', '-m', 'chore: no state');
    } else commitText(ctx.backlogDir, path, text, 'chore: a bad state');
    const timeout = new Promise((done) => setTimeout(() => done('still suspended'), 3000).unref());
    const result = await Promise.race([run.pending.catch((/** @type {any} */ error) => error), timeout]);
    t.mock.restoreAll();
    assert.ok(result instanceof StoreCheckError && result.message.includes(`${id} state.json: `), `${what}: ${result}`);
    assert.equal(holderOf(itemLockPath(ctx.backlogDir, id)), null, what);
  }
});

test('runFlow_observes_change_before_watcher_start', async (t) => {
  /** Commit the working tree at once, before the wake's watchers start. */
  const commitNow = (/** @type {any} */ ctx) => {
    git(ctx.backlogDir, 'add', '-A');
    git(ctx.backlogDir, 'commit', '-q', '-m', 'a change before the watchers');
  };
  const stop = { ended: 'stop', status: 'done', outcome: 'success' };
  for (const [name, flows, ended, change, expected] of /** @type {const} */ ([
    [
      'an outcome at waiting',
      {},
      'waiting: wait_implement',
      (/** @type {any} */ ctx, /** @type {string} */ id) => {
        const entry = { at: AT, ...outcomeEntry('wait_implement', 'failure') };
        writeFileSync(join(itemPath(ctx, id), 'log.jsonl'), `${JSON.stringify(entry)}\n`, { flag: 'a' });
        commitNow(ctx);
      },
      { ended: 'stop', status: 'in_progress', outcome: 'failure' },
    ],
    [
      'a commit that opens gated',
      {},
      'gated: done',
      (/** @type {any} */ ctx, /** @type {string} */ _id, /** @type {string} */ task) => {
        closeTaskUncommitted(ctx, task);
        commitNow(ctx);
      },
      stop,
    ],
    [
      'a commit that opens gated before',
      gatedBefore,
      'gated before: close',
      (/** @type {any} */ ctx, /** @type {string} */ _id, /** @type {string} */ task) => {
        closeTaskUncommitted(ctx, task);
        commitNow(ctx);
      },
      stop,
    ],
    [
      'SIGUSR2 between invocations',
      {},
      'gated: done',
      (/** @type {any} */ ctx, /** @type {string} */ _id, /** @type {string} */ task) => {
        closeTaskUncommitted(ctx, task);
        sendUsr2();
      },
      stop,
    ],
  ])) {
    const ctx = backlog(flows);
    const { id, task } =
      ended === 'waiting: wait_implement'
        ? { id: await story(ctx, { status: 'in_progress', run: 'idle', next: 'wait_implement' }), task: '' }
        : await storyWithTask(ctx);
    const { catalogue } = waitingSteps();
    let changed = false;
    const emit = (/** @type {any} */ record) => {
      if (changed || record.event !== 'flow_end' || record.ended !== ended) return;
      changed = true;
      change(ctx, id, task);
    };
    // gate_recheck_minutes is 15, so only the change can wake the process within the time below.
    const run = suspending(t, ctx, { id, resume: true, catalogue, emit });
    const timeout = new Promise((done) => setTimeout(() => done('still suspended'), 3000).unref());
    const result = await Promise.race([run.pending, timeout]);
    t.mock.restoreAll();
    assert.ok(changed, `${name}: the change was made`);
    assert.deepEqual(result, expected, name);
  }
});

test('a fault committed after the invocation and before the watchers start wakes the process at the recheck, and the next invocation ends it with the faults', async (t) => {
  const ctx = backlog();
  const { id } = await storyWithTask(ctx);
  const { catalogue } = waitingSteps();
  let changed = false;
  /** @type {string|undefined} */
  let base;
  const emit = (/** @type {any} */ record) => {
    if (changed || record.event !== 'flow_end' || record.ended !== 'gated: done') return;
    changed = true;
    commitAttributes(ctx, id, BOGUS);
    base = head(ctx);
  };
  // gate_recheck_minutes is 15, and the gate still holds, so only the recheck at the wait's start
  // can see the fault within the time below.
  const run = suspending(t, ctx, { id, resume: true, catalogue, emit });
  const timeout = new Promise((done) => setTimeout(() => done('still suspended'), 3000).unref());
  const result = await Promise.race([
    run.pending.then(
      () => 'ended',
      (error) => error,
    ),
    timeout,
  ]);
  t.mock.restoreAll();
  assert.ok(changed, 'the fault was committed');
  assert.ok(result instanceof StoreCheckError && result.message.includes(`\n  ${id} attributes.json`), String(result));
  assert.equal(head(ctx), base);
});

test('SIGTERM to a suspended process ends it; the item keeps gated: <to>, and the log ends with that flow_end', async (t) => {
  const ctx = backlog();
  const { id } = await storyWithTask(ctx);
  const { child, exited, stderr } = startFlowChild(t, ctx.backlogDir, id, 'resume', ['wake']);
  const suspended = `${id}: suspended at gated: done`;
  await until('the suspend', () => stderr().includes(suspended));
  const lock = itemLockPath(ctx.backlogDir, id);
  assert.equal(holderOf(lock), child.pid);

  child.kill('SIGTERM');
  assert.deepEqual(await exited, { code: 143, signal: null });
  assert.equal(holderOf(lock), null, 'the kernel freed the lock');
  assert.deepEqual(stateOf(ctx, id), {
    status: 'implemented',
    run: 'gated: done',
    held: { box: 'close', outcome: 'success' },
  });
  const { event, ended } = logOf(ctx, id).at(-1);
  assert.deepEqual({ event, ended }, { event: 'flow_end', ended: 'gated: done' });
  assert.equal(git(ctx.backlogDir, 'status', '--porcelain'), '', 'nothing is left to write');
});

// ---- a step gate that waits for a signature ----

const signer = keyPair(mkTempDir('bl-runner-keys-'), 'signer');
const SIGNED_PLAN = 'signed("Implementation Plan", "senior-eng")';

/**
 * A signing backlog whose step gate of implement is `SIGNED_PLAN`, and its story in_progress with
 * implement next.
 */
async function signGatedStory() {
  const ctx = signingBacklog({
    allowed: [`senior-eng ${signer.pub}`],
    signingKey: signer.key,
    flows: { 'defined-steps.yaml': definedSteps(), 'gates.yaml': `step_gates:\n  implement: ['${SIGNED_PLAN}']\n` },
  });
  return { ctx, id: await story(ctx, { status: 'in_progress', run: 'idle', next: 'implement' }) };
}

test('a step gate signed("Implementation Plan", "senior-eng") ends at gated before: implement; after bl-next sign a resume starts implement, and after a word changes the gate fails again', async () => {
  const { ctx, id } = await signGatedStory();
  const { catalogue, ran } = fakeSteps({ implement: 'failure', wait_implement: 'failure' });
  const gated = { ended: 'gated before: implement', status: 'in_progress' };
  assert.deepEqual(await resume(ctx, id, catalogue), gated);
  assert.deepEqual(stateOf(ctx, id), { status: 'in_progress', run: 'gated before: implement' });
  assert.deepEqual(ran, []);

  await blSign(ctx, id, 'Implementation Plan');
  editDocument(ctx, id, (text) => text.replace('Write', 'Read'));
  const base = head(ctx);
  assert.deepEqual(await resume(ctx, id, catalogue), { held: [{ entry: SIGNED_PLAN, text: SIGNED_PLAN }] });
  assert.equal(head(ctx), base, 'the gate fails again, with no commit');

  await blSign(ctx, id, 'Implementation Plan');
  const signedAt = head(ctx);
  assert.deepEqual(await resume(ctx, id, catalogue), { ended: 'stop', status: 'in_progress', outcome: 'failure' });
  assert.deepEqual(ran, ['implement', 'notify_implement', 'wait_implement']);
  assert.equal(commitsSince(ctx, signedAt)[0].subject, `${id}: resumed at implement`);
});

test('a suspended process at gated before: implement wakes at the commit of bl-next sign, and starts implement', async (t) => {
  const { ctx, id } = await signGatedStory();
  const { catalogue, ran } = fakeSteps({ implement: 'failure', wait_implement: 'failure' });
  const { runs, wake } = recordingWake();
  const run = suspending(t, ctx, { id, resume: true, catalogue, wake });
  await until('the suspend', () => runs.length === 1);
  assert.deepEqual(runs, ['gated before: implement']);
  assert.deepEqual(ran, []);

  await blSign(ctx, id, 'Implementation Plan');
  const result = await run.pending;
  t.mock.restoreAll();
  assert.deepEqual(result, { ended: 'stop', status: 'in_progress', outcome: 'failure' });
  assert.deepEqual(ran, ['implement', 'notify_implement', 'wait_implement']);
  assert.deepEqual(runs, ['gated before: implement'], 'it did not suspend again');
  assert.ok(run.lines().includes(`${id}: suspended at gated before: implement: ${SIGNED_PLAN}`));
});

test('a step gate signed() with a current signature and no config/allowed_signers is a FlowCrash that names the file', async () => {
  const { ctx, id } = await signGatedStory();
  await blSign(ctx, id, 'Implementation Plan');
  git(ctx.backlogDir, 'rm', '-q', ALLOWED_SIGNERS);
  git(ctx.backlogDir, 'commit', '-q', '-m', 'drop allowed_signers');
  const { catalogue, ran } = fakeSteps();
  const crash = await resume(ctx, id, catalogue).catch((e) => e);
  assert.ok(crash instanceof FlowCrash);
  assert.equal(crash.message, `implement: ${SIGNED_PLAN}: signed(): no config/allowed_signers in the backlog`);
  assert.deepEqual(ran, []);
});

// ---- wait boxes ----

/** `fakeSteps(plan)` with the real `wait` step, which runs no step and so never shows in `ran`. */
function waitingSteps(/** @type {Record<string, any>} */ plan = {}) {
  const { catalogue, ran } = fakeSteps(plan);
  return { catalogue: { ...catalogue, wait: STEPS.wait }, ran };
}

const WAIT_FIX = 'deliver/self_check/wait_fix';

test("a flow that reaches self_check's wait_fix commits waiting: <box> and its flow_end and suspends; a commit that is no outcome for the box wakes it with no commit; an outcome entry success follows the success arrow, and failure the failure arrow, each after a flow_start with resume", async (t) => {
  const ctx = backlog();
  const id = await story(ctx, { status: 'in_progress', run: 'idle' });
  // A loose story: in_unit fails, so the deliver subflow runs, and open findings after the
  // self-review with the round cap reached go to notify_fix, then to wait_fix.
  const { catalogue, ran } = waitingSteps({
    in_unit: 'failure',
    'deliver/self_check/self_review/findings_closed': 'failure',
    'deliver/self_check/self_round_cap': 'failure',
    'deliver/self_check/fix': 'failure',
  });
  const { runs, wake } = recordingWake();
  const run = suspending(t, ctx, { id, entry: 'deliver', catalogue, wake });
  const suspended =
    `${id}: suspended at waiting: ${WAIT_FIX}: bl resume ${id} on a terminal opens a session, ` +
    `or bl outcome ${id} success|failure records the outcome`;
  await until('the wait', () => runs.length === 1);
  assert.deepEqual(stateOf(ctx, id), { status: 'in_progress', run: `waiting: ${WAIT_FIX}` });
  const { at, ...end } = logOf(ctx, id).at(-1);
  assert.deepEqual(end, {
    event: 'flow_end',
    ended: `waiting: ${WAIT_FIX}`,
    outcome: 'success',
    status: 'in_progress',
    commits: [],
  });
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%s'), `${id}: ${WAIT_FIX} waiting`);
  assert.equal(ran.at(-1), 'deliver/self_check/notify_fix', 'the wait box runs no step');
  assert.ok(run.lines().includes(suspended), run.lines().join('\n'));

  // A commit that is no outcome for the box: a wake, and no commit.
  git(ctx.backlogDir, 'commit', '-q', '--allow-empty', '-m', 'another item');
  const other = head(ctx);
  await until('the wake on another commit', () => runs.length === 2);
  assert.equal(head(ctx), other, 'no commit');
  assert.deepEqual(stateOf(ctx, id), { status: 'in_progress', run: `waiting: ${WAIT_FIX}` });

  // success: the success arrow runs fix, which fails, and the flow waits at wait_fix again.
  const before = ran.length;
  await appendLog(ctx, id, outcomeEntry(WAIT_FIX, 'success'));
  await until('the second wait at wait_fix', () => runs.length === 3 && ran.length > before);
  assert.deepEqual(ran.slice(before), ['deliver/self_check/fix', 'deliver/self_check/notify_fix']);
  assert.deepEqual(eventsOf(ctx, id).slice(-3), ['outcome', 'flow_start', 'flow_end']);
  const { at: startAt, ...resumed } = logOf(ctx, id).at(-2);
  assert.deepEqual(resumed, { event: 'flow_start', resume: true, status: 'in_progress', by: 'operator' });
  assert.deepEqual(stateOf(ctx, id), { status: 'in_progress', run: `waiting: ${WAIT_FIX}` });

  // failure: the failure arrow returns failure out of self_check and deliver, to the story's
  // deliver failure arrow.
  await appendLog(ctx, id, outcomeEntry(WAIT_FIX, 'failure'));
  const result = await run.pending;
  t.mock.restoreAll();
  assert.deepEqual(result, { ended: 'stop', status: 'changes_requested', outcome: 'failure' });
  assert.equal(ran.length, before + 2, 'no step runs for the failure outcome');
  assert.deepEqual(eventsOf(ctx, id).slice(-3), ['outcome', 'flow_start', 'flow_end']);
  assert.deepEqual(stateOf(ctx, id), { status: 'changes_requested', run: 'idle' });
  assert.deepEqual(run.suspendLines(), [suspended, suspended], 'the line is printed again after the process went on');
  assert.deepEqual(
    run.wakeLines(),
    [
      `${id}: woke (reflog), going on from waiting: ${WAIT_FIX}`,
      `${id}: woke (reflog), going on from waiting: ${WAIT_FIX}`,
    ],
    'the first invocation, from the entry, prints no wake line',
  );
});

test('the step gate of a wait box is checked before the box: a failing one ends at gated before: <box>, and once it passes the box waits', async (t) => {
  const ctx = backlog({ 'gates.yaml': 'step_gates:\n  wait: [\'item("T-1").closed\']\n' });
  const [id] = await createItems(ctx, [
    { type: 'story', state: { status: 'in_progress', run: 'idle', next: 'wait_implement' } },
    { type: 'task', state: { status: 'draft', run: 'idle' } },
  ]);
  const { catalogue, ran } = waitingSteps();
  const { runs, wake } = recordingWake();
  const run = suspending(t, ctx, { id, resume: true, catalogue, wake });
  await until('the gated wait', () => runs.length === 1);
  assert.deepEqual(runs, ['gated before: wait_implement']);
  assert.deepEqual(stateOf(ctx, id), { status: 'in_progress', run: 'gated before: wait_implement' });

  await closeTask(ctx, 'T-1');
  await until('the wait', () => runs.length === 2);
  assert.deepEqual(runs, ['gated before: wait_implement', 'waiting: wait_implement']);
  assert.deepEqual(stateOf(ctx, id), { status: 'in_progress', run: 'waiting: wait_implement' });

  await appendLog(ctx, id, outcomeEntry('wait_implement', 'failure'));
  const result = await run.pending;
  t.mock.restoreAll();
  assert.deepEqual(result, { ended: 'stop', status: 'in_progress', outcome: 'failure' });
  assert.deepEqual(ran, []);
  assert.deepEqual(eventsOf(ctx, id), [
    'flow_start',
    'flow_end',
    'flow_start',
    'flow_end',
    'outcome',
    'flow_start',
    'flow_end',
  ]);
});

test('without wake, an invocation that reaches a wait box returns at waiting: <box>', async () => {
  const ctx = backlog();
  const id = await story(ctx, { status: 'in_progress', run: 'idle', next: 'wait_implement' });
  const { catalogue } = waitingSteps();
  const result = await runFlow(ctx, { id, by: 'operator', resume: true, catalogue });
  assert.deepEqual(result, { ended: 'waiting: wait_implement', status: 'in_progress' });
  assert.equal(holderOf(itemLockPath(ctx.backlogDir, id)), null);
});

// ---- an outcome logged while a step runs ----

test("an outcome entry for the box that another writer commits while the step runs wins over the step's outcome: the runner follows its arrow, and the box's commit logs a flow_start with resume after it", async () => {
  const ctx = backlog();
  const id = await story(ctx, { status: 'refined', run: 'idle' });
  const base = head(ctx);
  // implement's failure arrow goes to notify_implement; the logged success goes on to in_unit.
  const { catalogue, ran } = fakeSteps({
    implement: async (/** @type {any} */ step) => {
      await appendLog(ctx, step.id, outcomeEntry('implement', 'success'));
      return 'failure';
    },
  });
  const result = await runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue });
  assert.deepEqual(result, { ended: 'stop', status: 'implemented', outcome: 'success' });
  assert.deepEqual(ran, RUN_BOXES, 'the success arrow of implement is followed');
  assert.deepEqual(eventsOf(ctx, id), ['flow_start', 'outcome', 'flow_start', 'flow_end']);
  const { at, ...resumed } = logOf(ctx, id).at(-2);
  assert.deepEqual(resumed, { event: 'flow_start', resume: true, status: 'in_progress', by: 'operator' });
  const commit = commitsSince(ctx, base).find(({ subject }) => subject === `${id}: implement success`);
  assert.ok(commit !== undefined, 'the commit of implement names the logged outcome');
  const path = itemDir(ctx, id).path;
  assert.deepEqual(git(ctx.backlogDir, 'show', '--name-only', '--format=', commit.sha).split('\n').sort(), [
    `${path}/log.jsonl`,
    `${path}/state.json`,
  ]);
  assert.deepEqual(stateOf(ctx, id), { status: 'implemented', run: 'idle' });
});

// ---- a step that ends with no outcome ----

const NO_OUTCOME = { outcome: null, note: 'the claude session ended with no outcome' };

test('a step that ends with no outcome ends the invocation idle at its box: it keeps the status and the box session, commits the staged writes, prints how to resume, sends no crash alert, and its box_end has the outcome none', async () => {
  const ctx = alerting({}, BELL_ROUTES);
  const id = await story(ctx, { status: 'refined', run: 'idle' });
  const session = { box: 'implement', profile: 'claude', id: 's-1' };
  const usage = { at: AT, step: 'implement', agent: 'claude', input: 1, output: 2, cache_creation: 0, cache_read: 0 };
  const { catalogue, ran } = fakeSteps({
    implement: async (/** @type {any} */ step) => {
      await step.session({ profile: 'claude', id: 's-1' });
      step.stage((/** @type {any} */ w) => w.usage(step.id, usage));
      return NO_OUTCOME;
    },
  });
  const { result: printed, records } = await recording(() =>
    stderrOfAsync(() => runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue })),
  );
  assert.deepEqual(printed.value, { ended: 'stop', status: 'in_progress', outcome: 'success' });
  assert.deepEqual(ran, ['prepare', 'implement']);
  assert.deepEqual(printed.chunks, [
    'implement: the claude session ended with no outcome\n',
    `run \`bl resume ${id}\` to continue\n`,
  ]);
  assert.deepEqual(stateOf(ctx, id), { status: 'in_progress', run: 'idle', next: 'implement', session });
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%s'), `${id}: implement no outcome`);
  const { at, ...end } = logOf(ctx, id).at(-1);
  assert.deepEqual(end, {
    event: 'flow_end',
    ended: 'stop',
    outcome: 'success',
    status: 'in_progress',
    commits: [],
    note: NO_OUTCOME.note,
  });
  const usagePath = `${itemDir(ctx, id).path}/usage.jsonl`;
  assert.deepEqual(JSON.parse(git(ctx.backlogDir, 'show', `HEAD:${usagePath}`)), usage);
  assert.equal(delivered(ctx, 'bell'), null, 'no ended.crash alert');
  assert.equal(delivered(ctx, 'terminal'), null, 'no ended.crash alert');
  const { run } = records[0];
  assert.deepEqual(framing(records).slice(-2), [
    { kind: 'box_start', run, item: id, box: 'implement' },
    { kind: 'box_end', run, item: id, box: 'implement', outcome: 'none', note: NO_OUTCOME.note },
  ]);

  // `bl resume` starts at the box with its session kept, so the step continues it.
  /** @type {unknown} */
  let kept;
  const again = fakeSteps({
    implement: (/** @type {any} */ step) => {
      kept = stateOf(ctx, step.id).session;
      return 'success';
    },
  });
  const resumed = await runFlow(ctx, { id, by: 'operator', resume: true, catalogue: again.catalogue });
  assert.equal(again.ran[0], 'implement');
  assert.deepEqual(kept, session);
  assert.deepEqual(resumed, { ended: 'stop', status: 'implemented', outcome: 'success' });
});

test('an outcome that bl outcome logs while a step runs wins over no outcome: the runner follows its arrow, and carries no note of the no-outcome end', async () => {
  const ctx = backlog();
  const id = await story(ctx, { status: 'refined', run: 'idle' });
  const base = git(ctx.backlogDir, 'rev-parse', 'HEAD');
  const { catalogue, ran } = fakeSteps({
    implement: async (/** @type {any} */ step) => {
      await appendLog(ctx, step.id, outcomeEntry('implement', 'success'));
      return NO_OUTCOME;
    },
  });
  const { result: printed, records } = await recording(() =>
    stderrOfAsync(() => runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue })),
  );
  assert.deepEqual(printed.value, { ended: 'stop', status: 'implemented', outcome: 'success' });
  assert.deepEqual(ran, RUN_BOXES);
  assert.deepEqual(stateOf(ctx, id), { status: 'implemented', run: 'idle' });
  assert.ok(!printed.chunks.join('').includes(NO_OUTCOME.note), 'the no-outcome note is not printed');
  const { run } = records[0];
  assert.deepEqual(
    framing(records).find((r) => r.kind === 'box_end' && r.box === 'implement'),
    { kind: 'box_end', run, item: id, box: 'implement', outcome: 'success' },
  );
  const commit = commitsSince(ctx, base).find(({ subject }) => subject === `${id}: implement success`);
  assert.ok(commit !== undefined, 'the commit of implement names the logged outcome');
  assert.ok(!git(ctx.backlogDir, 'log', '-1', '--format=%B', commit.sha).includes(NO_OUTCOME.note));
});

test('a resume of an idle end with a kept session whose step gate fails keeps the session at gated before: <box>, and the step continues it once the gate passes, in a new invocation or after a wake', async (t) => {
  for (const woken of [false, true]) {
    const ctx = backlog({ 'gates.yaml': 'step_gates:\n  implement: [\'item("T-1").closed\']\n' });
    const [id, task] = await createItems(ctx, [
      { type: 'story', state: { status: 'in_progress', run: 'idle', next: 'implement', session: SESSION } },
      { type: 'task', state: { status: 'draft', run: 'idle' } },
    ]);
    /** @type {unknown} */
    let kept;
    const { catalogue, ran } = fakeSteps({
      implement: (/** @type {any} */ step) => {
        kept = stateOf(ctx, step.id).session;
        return 'failure';
      },
      wait_implement: 'failure',
    });
    const gated = { status: 'in_progress', run: 'gated before: implement', session: SESSION };
    if (woken) {
      const { runs, wake } = recordingWake();
      const run = suspending(t, ctx, { id, resume: true, catalogue, wake });
      await until('the suspend', () => runs.length === 1);
      assert.deepEqual(stateOf(ctx, id), gated, 'woken: the session stays at the gated end');
      await closeTask(ctx, task);
      await run.pending;
      t.mock.restoreAll();
    } else {
      assert.deepEqual(await resume(ctx, id, catalogue), { ended: 'gated before: implement', status: 'in_progress' });
      assert.deepEqual(stateOf(ctx, id), gated, 'the session stays at the gated end');
      await closeTask(ctx, task);
      await resume(ctx, id, catalogue);
    }
    assert.equal(ran[0], 'implement', `woken: ${woken}`);
    assert.deepEqual(kept, SESSION, `woken: ${woken}: the step continues the kept session`);
  }
});

test('an outcome that bl outcome commits after the step with no outcome returned, before the idle end commits, still wins', async () => {
  for (const name of ['success', 'failure']) {
    const ctx = backlog();
    const id = await story(ctx, { status: 'refined', run: 'idle' });
    /** @type {Promise<unknown>|undefined} */
    let written;
    const { catalogue } = fakeSteps({
      implement: (/** @type {any} */ step) => {
        // A failure arrow leads back to implement, which then succeeds.
        if (written !== undefined) return 'success';
        // The store write of `bl outcome` takes the backlog lock now, and the runner reads the log
        // before it commits.
        written = flowWrite(ctx, 'story', `${step.id}: implement ${name} (bl outcome)`, 'implement', (w) =>
          recordOutcome(w, step.id, 'implement', name, 'operator done'),
        );
        return NO_OUTCOME;
      },
    });
    const { result: printed, records } = await recording(() =>
      stderrOfAsync(() => runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue })),
    );
    await written;
    assert.equal(printed.value.ended, 'stop', name);
    assert.ok(!printed.chunks.join('').includes(NO_OUTCOME.note), `${name}: the no-outcome note is not printed`);
    const ended = framing(records).find((r) => r.kind === 'box_end' && r.box === 'implement');
    assert.equal(ended.outcome, name, `${name}: the box_end of implement has the logged outcome`);
    assert.ok(!logOf(ctx, id).some((e) => e.event === 'flow_end' && e.note === NO_OUTCOME.note), name);
    assert.notDeepEqual(stateOf(ctx, id), { status: 'refined', run: 'idle', next: 'implement' }, name);
  }
});

// ---- the checks of an entry ----

test('runFlow refuses an entry, with the reason and no commit, when the flow has no such entry, the run state or the status does not allow it, or a start gate fails', async () => {
  // [what, flows, the story's state, the entry, a task child, the reason]
  const cases = [
    ['no such entry', {}, { status: 'refined', run: 'idle' }, 'nope', false, "the story flow has no entry 'nope'"],
    [
      'a run state not in run_states',
      {},
      { status: 'refined', run: 'gated before: implement' },
      'run',
      false,
      'the entry run is refused: the run state is gated before: implement; it starts only from idle',
    ],
    [
      'active on another host',
      {},
      { status: 'refined', run: 'active: prepare', host: `not-${hostname()}` },
      'supersede',
      false,
      'the entry supersede is refused: the run state is active: prepare; it starts only from idle, waiting, gated, interrupted',
    ],
    [
      'a status not in from',
      {},
      { status: 'draft', run: 'idle' },
      'run',
      false,
      'the entry run is refused: the status is draft; it starts only from refined',
    ],
    [
      'a failing start step gate',
      { 'gates.yaml': 'step_gates:\n  close: [\'status == "merged"\']\n' },
      { status: 'implemented', run: 'idle' },
      'close',
      false,
      'the entry close is refused: the step gate of close fails: status == "merged"',
    ],
    [
      "a failing gate of the status that the start box's success arrow sets",
      {},
      { status: 'implemented', run: 'idle' },
      'close',
      true,
      `the entry close is refused: the status gate of done, which the success arrow of close sets, fails: ${DONE_GATE_T1}`,
    ],
  ];
  for (const [what, flows, state, entry, withTask, reason] of cases) {
    const ctx = backlog(flows);
    const [id, task] = await createItems(ctx, [
      { type: 'story', state },
      ...(withTask ? [{ type: 'task', state: { status: 'draft', run: 'idle' } }] : []),
    ]);
    if (withTask) await setGraph(ctx, 'containment', { [task]: { parent: id } });
    const base = head(ctx);
    const { catalogue, ran } = fakeSteps();
    await assert.rejects(runFlow(ctx, { id, by: 'operator', entry, catalogue }), { message: `${id}: ${reason}` }, what);
    assert.deepEqual(ran, [], what);
    assert.equal(head(ctx), base, `${what}: no commit`);
    assert.deepEqual(stateOf(ctx, id), state, what);
  }
});

test('an entry with run_states [idle, waiting] starts on a waiting item, and its flow_start has replaced: waiting: <box>', async () => {
  const ctx = backlog();
  const [id] = await createItems(ctx, [{ type: 'task', state: { status: 'draft', run: 'waiting: wait_run_task' } }]);
  const { catalogue, ran } = fakeSteps();
  const result = await runFlow(ctx, { id, by: 'operator', entry: 'close', catalogue });
  assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' });
  assert.deepEqual(ran, ['close']);
  const { at, ...flowStart } = logOf(ctx, id).at(-2);
  assert.deepEqual(flowStart, {
    event: 'flow_start',
    entry: 'close',
    status: 'draft',
    replaced: 'waiting: wait_run_task',
    by: 'operator',
  });
  assert.deepEqual(stateOf(ctx, id), { status: 'done', run: 'idle' });
});

test('an entry on a gated item drops the held transition, and one on an interrupted item names the stored active in replaced', async () => {
  for (const [what, state, replaced] of [
    ['gated', { status: 'draft', run: 'gated: done', held: { box: 'run_task', outcome: 'success' } }, 'gated: done'],
    ['interrupted', { status: 'draft', run: 'active: run_task', host: hostname() }, 'active: run_task'],
  ]) {
    const ctx = backlog();
    const [id] = await createItems(ctx, [{ type: 'task', state }]);
    const base = head(ctx);
    const { catalogue } = fakeSteps();
    await runFlow(ctx, { id, by: 'operator', entry: 'supersede', catalogue });
    assert.equal(logOf(ctx, id).at(-2).replaced, replaced, what);
    const first = commitsSince(ctx, base)[0];
    assert.deepEqual(
      JSON.parse(git(ctx.backlogDir, 'show', `${first.sha}:${itemDir(ctx, id).path}/state.json`)),
      { status: 'draft', run: 'active: supersede', host: hostname() },
      `${what}: the start drops held`,
    );
  }
});

test('emit gets each log entry and each usage entry of the item that a commit wrote, with item_id, after the commit', async () => {
  const ctx = backlog();
  const id = await story(ctx, { status: 'refined', run: 'idle' });
  const usage = { at: AT, step: 'implement', agent: 'replay', input: 1, output: 2, cache_creation: 0, cache_read: 0 };
  const { catalogue } = fakeSteps({
    implement: (/** @type {any} */ step) => {
      step.stage((/** @type {any} */ w) => w.usage(step.id, usage));
      return 'success';
    },
  });
  /** @type {Array<{ record: Record<string, unknown>, head: string }>} each record, and HEAD when it came */
  const emitted = [];
  const emit = (/** @type {Record<string, unknown>} */ record) => emitted.push({ record, head: head(ctx) });
  await runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue, emit });
  assert.ok(emitted.every(({ record }) => record.item_id === id));
  const entries = emitted.map(({ record: { item_id, ...entry } }) => entry);
  assert.deepEqual(
    entries.filter((entry) => 'event' in entry),
    logOf(ctx, id).slice(1),
    'every log entry after created, as the file holds it',
  );
  assert.deepEqual(
    entries.filter((entry) => !('event' in entry)),
    [usage],
  );
  // Each record comes after its commit: the flow_start's commit is not the one of the usage entry.
  const [start, used] = emitted;
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%s', start.head), `${id}: run started`);
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%s', used.head), `${id}: implement success`);
});

// ---- the pull of each invocation ----

/**
 * Give the backlog of `ctx`, Alice's clone, a bare `origin` with what it holds. Give the origin's
 * path, and `bobPushes`, which writes the item `id`'s `state.json` in a new clone of the origin
 * (Bob's), commits it and pushes it. `bobLogs` does the same for the item's `log.jsonl` with one
 * more entry: the origin's log is the local one, so call it after `pushedToOrigin`.
 */
function withOrigin(/** @type {any} */ ctx) {
  const { origin, bobPushes: push } = originOf(ctx.backlogDir);
  const bobPushes = (/** @type {string} */ id, /** @type {Record<string, unknown>} */ state) =>
    push(join(itemDir(ctx, id).path, 'state.json'), `${JSON.stringify(state)}\n`, `bob: ${id}`);
  const bobLogs = (/** @type {string} */ id, /** @type {Record<string, unknown>} */ entry) =>
    push(
      join(itemDir(ctx, id).path, 'log.jsonl'),
      `${readFileSync(join(itemPath(ctx, id), 'log.jsonl'), 'utf8')}${JSON.stringify(entry)}\n`,
      `bob: ${id} log`,
    );
  return { origin, bobPushes, bobLogs };
}

test('an entry pulls the backlog first, so its checks see the status that another clone pushed', async () => {
  const ctx = backlog();
  const id = await story(ctx, { status: 'draft', run: 'idle' });
  const { bobPushes } = withOrigin(ctx);
  bobPushes(id, { status: 'refined', run: 'idle' });
  assert.deepEqual(stateOf(ctx, id), { status: 'draft', run: 'idle' }, 'the local backlog is behind');
  const { catalogue, ran } = fakeSteps();
  const { value, chunks } = await stderrOfAsync(() => runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue }));
  assert.deepEqual(value, { ended: 'stop', status: 'implemented', outcome: 'success' });
  assert.deepEqual(ran, RUN_BOXES);
  assert.deepEqual(
    chunks.filter((chunk) => chunk.includes('backlog')),
    [],
    'a pull that went through prints nothing',
  );
});

test('the first invocation of a resume pulls the backlog first, so its gate sees what another clone pushed', async () => {
  const ctx = backlog();
  const { id, task } = await storyWithTask(ctx);
  const { bobPushes } = withOrigin(ctx);
  bobPushes(task, { status: 'done', run: 'idle' });
  assert.deepEqual(stateOf(ctx, task), { status: 'draft', run: 'idle' }, 'the local backlog is behind');
  const { catalogue, ran } = fakeSteps();
  // No wake: an invocation that did not pull would end at gated: done.
  const result = await runFlow(ctx, { id, by: 'operator', resume: true, catalogue });
  assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' });
  assert.deepEqual(ran, ['close']);
});

test('a new invocation after a wake pulls the backlog, so it sees a gate that another clone opened', async (t) => {
  const ctx = backlog();
  const { id, task } = await storyWithTask(ctx);
  const { bobPushes } = withOrigin(ctx);
  const { catalogue, ran } = fakeSteps();
  let wakes = 0;
  // The first wake has Bob close the task in his clone and returns at once: only the pull brings
  // the close to the local backlog. A second wake means that the new invocation did not pull.
  const wake = async () => {
    if (++wakes > 1) throw new Error('woke again: the new invocation did not see the close');
    // bl-push pushes the run's commits after the store writes return; Bob clones after it.
    await pushedToOrigin(ctx.backlogDir);
    bobPushes(task, { status: 'done', run: 'idle' });
    return 'timer';
  };
  const run = suspending(t, ctx, { id, resume: true, catalogue, wake });
  const result = await run.pending;
  t.mock.restoreAll();
  assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' });
  assert.equal(wakes, 1);
  assert.deepEqual(ran, ['close']);
  assert.deepEqual(stateOf(ctx, task), { status: 'done', run: 'idle' });
});

test('the wake line names the run state read after the pull', async (t) => {
  const ctx = backlog(gatedBefore);
  const { id, task } = await storyWithTask(ctx);
  const { bobPushes, bobLogs } = withOrigin(ctx);
  const { catalogue, ran } = fakeSteps();
  let wakes = 0;
  // 1. Bob writes the story back to idle in his clone, and a timer wake: the new invocation pulls
  //    it, goes on from idle and suspends at the gate again.
  // 2. The task closes, and a reflog wake: the new invocation goes on from the gate.
  const wake = async (/** @type {any} */ c) => {
    if (++wakes === 1) {
      await pushedToOrigin(ctx.backlogDir);
      // A reset entry, as a real reset writes, so that the idle run agrees with the item's log.
      const reset = { at: AT, event: 'reset', run: 'gated before: close', status: 'implemented', note: 'by Bob' };
      bobLogs(id, reset);
      bobPushes(id, { status: 'implemented', run: 'idle', next: 'close' });
      return /** @type {const} */ ('timer');
    }
    return reflogWakeClosing(c, task);
  };
  const run = suspending(t, ctx, { id, resume: true, catalogue, wake });
  const result = await run.pending;
  t.mock.restoreAll();
  assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' });
  assert.deepEqual(ran, ['close']);
  const suspended = `${id}: suspended at gated before: close: item("T-1").closed`;
  assert.deepEqual(run.suspendLines(), [suspended, suspended], 'the process suspended at the gate both times');
  assert.deepEqual(run.wakeLines(), [
    `${id}: woke (timer), going on from idle`,
    `${id}: woke (reflog), going on from gated before: close`,
  ]);
});

// Every source of a wake but reflog makes the new invocation pull.
for (const source of /** @type {const} */ (['timer', 'signal', 'capacity', 'recheck', 'child'])) {
  test(`a new invocation after a reflog wake does not pull and keeps since; one after a ${source} wake pulls and moves since`, async (t) => {
    const ctx = backlog();
    const { id, task } = await storyWithTask(ctx);
    const { bobPushes } = withOrigin(ctx);
    const { catalogue, ran } = fakeSteps();
    const originMain = () => git(ctx.backlogDir, 'rev-parse', 'refs/remotes/origin/main');
    /** @type {number[]} */
    const sinces = [];
    /** @type {{ head: string, origin: string }} */
    let before = { head: '', origin: '' };
    // 1. A wake from source with nothing new: the new invocation pulls, and the item is still held.
    // 2. Bob closes the task in his clone, and a reflog wake: no pull, so the item is still held.
    // 3. A wake from source: the new invocation pulls Bob's close and goes on to stop.
    const wake = async (/** @type {any} */ _ctx, /** @type {{ since: number }} */ { since }) => {
      sinces.push(since);
      // So that a pull after this wake gives a later time than this wake's since.
      await new Promise((done) => setTimeout(done, 20));
      if (sinces.length === 1) return source;
      if (sinces.length === 2) {
        await pushedToOrigin(ctx.backlogDir);
        bobPushes(task, { status: 'done', run: 'idle' });
        before = { head: head(ctx), origin: originMain() };
        return 'reflog';
      }
      if (sinces.length === 3) {
        assert.deepEqual({ head: head(ctx), origin: originMain() }, before, 'the reflog wake read nothing from origin');
        assert.deepEqual(stateOf(ctx, task), { status: 'draft', run: 'idle' }, 'the local backlog is as it was');
        return source;
      }
      throw new Error(`woke a fourth time: the ${source} wake did not pull`);
    };
    const run = suspending(t, ctx, { id, resume: true, catalogue, wake });
    const result = await run.pending;
    t.mock.restoreAll();
    assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' });
    assert.equal(sinces.length, 3);
    assert.ok(sinces[1] > sinces[0], `the ${source} wake pulled, and the next wait counts from that pull`);
    assert.equal(sinces[2], sinces[1], 'the reflog wake did not pull, and the next wait keeps its since');
    assert.deepEqual(ran, ['close']);
    assert.deepEqual(
      run.wakeLines(),
      [`${id}: woke (${source}), going on from gated: done`],
      'only the wake that goes on prints the wake line',
    );
    assert.deepEqual(stateOf(ctx, task), { status: 'done', run: 'idle' });
  });
}

test('a pull whose fetch fails prints its warning, and the invocation goes on from the local backlog', async () => {
  const ctx = backlog();
  const id = await story(ctx, { status: 'refined', run: 'idle' });
  const { origin } = withOrigin(ctx);
  rmSync(origin, { recursive: true });
  const { catalogue, ran } = fakeSteps();
  const { value, chunks } = await stderrOfAsync(() => runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue }));
  assert.deepEqual(value, { ended: 'stop', status: 'implemented', outcome: 'success' });
  assert.deepEqual(ran, RUN_BOXES);
  assert.match(chunks.join(''), /backlog fetch of origin\/main failed \(.*\); continuing from the local backlog/);
});

// ---- the run and box records of the command history ----

/**
 * The `run_start`, `box_start` and `box_end` records of `records`, in their order, without `at` and
 * `ms`.
 * @param {any[]} records
 */
const framing = (records) =>
  records
    .filter(({ kind }) => ['run_start', 'box_start', 'box_end'].includes(kind))
    .map(({ at, ms, ...record }) => record);

/** The `box_end` records of `records`. */
const boxEnds = (/** @type {any[]} */ records) => records.filter(({ kind }) => kind === 'box_end');

test("a run writes one run_start, then a box_start and a box_end for each box, all with one run; a box_end carries the outcome, the time and the note of the box's commit, and comes after that commit", async () => {
  const ctx = backlog();
  const id = await story(ctx, { status: 'refined', run: 'idle' });
  const { catalogue } = fakeSteps({
    prepare: () => ({ outcome: 'success', note: 'prepared' }),
    implement: () => {
      runChild('true', [], { cwd: ctx.backlogDir });
      return 'success';
    },
  });
  const { records } = await recording(() => runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue }));
  const [{ run }] = records;
  assert.match(run, new RegExp(`^\\d{4}-\\d\\d-\\d\\dT[\\d:.]+Z-${process.pid}-\\d\\d$`));
  assert.deepEqual(framing(records), [
    { kind: 'run_start', run, item: id },
    ...RUN_BOXES.flatMap((box) => [
      { kind: 'box_start', run, item: id, box },
      { kind: 'box_end', run, item: id, box, outcome: 'success', ...(box === 'prepare' ? { note: 'prepared' } : {}) },
    ]),
  ]);
  assert.ok(boxEnds(records).every(({ ms }) => Number.isInteger(ms) && ms >= 0));

  // In the box: the step's command names the box; the box's commit names none and ends before the box_end.
  const start = records.findIndex(({ kind, box }) => kind === 'box_start' && box === 'implement');
  const end = records.findIndex(({ kind, box }) => kind === 'box_end' && box === 'implement');
  const inside = records.slice(start + 1, end).map(({ kind, argv, run: r, item, box }) => ({
    kind,
    command: argv.slice(0, 2).join(' '),
    ...(box === undefined ? {} : { run: r, item, box }),
  }));
  assert.deepEqual(inside, [
    { kind: 'command_start', command: 'true', run, item: id, box: 'implement' },
    { kind: 'command_start', command: 'git read-tree' },
    { kind: 'command_start', command: 'git update-index' },
    { kind: 'command_start', command: 'git update-ref' },
    { kind: 'command_start', command: 'git reset' },
  ]);
});

test("a box_end carries a failed post-condition's failure and note, and the note of a held status gate", async () => {
  const failing = engineBacklog({
    'defined-steps.yaml': definedSteps((steps) => {
      steps.implement.after = ['status == "implemented"'];
    }),
  });
  const id = await story(failing, { status: 'refined', run: 'idle' });
  // wait_implement's failure ends the run after the failed implement.
  const { catalogue } = fakeSteps({ wait_implement: 'failure' });
  const { records } = await recording(() => runFlow(failing, { id, by: 'operator', entry: 'run', catalogue }));
  const { at, ms, ...implement } = boxEnds(records).find(({ box }) => box === 'implement');
  assert.deepEqual(implement, {
    kind: 'box_end',
    run: records[0].run,
    item: id,
    box: 'implement',
    outcome: 'failure',
    note: 'the post-conditions of implement failed: status == "implemented"',
  });

  const held = backlog();
  const [S] = await createItems(held, [
    { type: 'story', state: { status: 'implemented', run: 'idle', next: 'close' } },
    { type: 'task', state: { status: 'draft', run: 'idle' } },
  ]);
  await setGraph(held, 'containment', { 'T-1': { parent: S } });
  const gated = await recording(() =>
    runFlow(held, { id: S, by: 'operator', resume: true, catalogue: fakeSteps().catalogue }),
  );
  const { run } = gated.records[0];
  assert.deepEqual(framing(gated.records), [
    { kind: 'run_start', run, item: S },
    { kind: 'box_start', run, item: S, box: 'close' },
    {
      kind: 'box_end',
      run,
      item: S,
      box: 'close',
      outcome: 'success',
      note: 'the status gate of done failed: children("task").all(c, c.closed) (T-1)',
    },
  ]);
});

test('a box whose step throws ends with the outcome crash and the message as its note; a missing arrow gives one box_end, with the outcome', async () => {
  const ctx = backlog();
  const id = await story(ctx, { status: 'refined', run: 'idle' });
  const { catalogue } = fakeSteps({
    implement: () => {
      throw new Error('the agent crashed');
    },
  });
  const crashed = await recording(() => runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue }).catch((e) => e));
  assert.ok(crashed.result instanceof FlowCrash);
  const { run } = crashed.records[0];
  assert.deepEqual(framing(crashed.records).slice(-2), [
    { kind: 'box_start', run, item: id, box: 'implement' },
    { kind: 'box_end', run, item: id, box: 'implement', outcome: 'crash', note: 'implement: the agent crashed' },
  ]);

  // close has only a success arrow; a failing post-condition makes it fail.
  const noArrow = engineBacklog({
    'defined-steps.yaml': definedSteps((steps) => {
      steps.close.after = ['status == "merged"'];
    }),
  });
  const S = await story(noArrow, { status: 'implemented', run: 'idle' });
  const missing = await recording(() =>
    runFlow(noArrow, { id: S, by: 'operator', entry: 'close', catalogue: fakeSteps().catalogue }).catch((e) => e),
  );
  assert.ok(missing.result instanceof FlowCrash);
  const run2 = missing.records[0].run;
  assert.deepEqual(framing(missing.records), [
    { kind: 'run_start', run: run2, item: S },
    { kind: 'box_start', run: run2, item: S, box: 'close' },
    {
      kind: 'box_end',
      run: run2,
      item: S,
      box: 'close',
      outcome: 'failure',
      note: 'the post-conditions of close failed: status == "merged"',
    },
  ]);
});

test('a wait box and a box whose step gate fails get no box records, and a run that suspends and goes on keeps its run', async (t) => {
  const ctx = backlog({ 'gates.yaml': 'step_gates:\n  wait: [\'item("T-1").closed\']\n' });
  const [id] = await createItems(ctx, [
    { type: 'story', state: { status: 'in_progress', run: 'idle', next: 'wait_implement' } },
    { type: 'task', state: { status: 'draft', run: 'idle' } },
  ]);
  const { catalogue, ran } = waitingSteps();
  const { runs, wake } = recordingWake();
  const { records } = await recording(async () => {
    const run = suspending(t, ctx, { id, resume: true, catalogue, wake });
    await until('the gated wait', () => runs.length === 1);
    await closeTask(ctx, 'T-1');
    await until('the wait', () => runs.length === 2);
    await appendLog(ctx, id, outcomeEntry('wait_implement', 'success'));
    await run.pending;
  });
  t.mock.restoreAll();
  assert.deepEqual(runs, ['gated before: wait_implement', 'waiting: wait_implement']);
  assert.ok(ran.length > 0, 'a box after the wait runs its step');
  const { run } = records[0];
  assert.deepEqual(framing(records), [
    { kind: 'run_start', run, item: id },
    ...ran.flatMap((box) => [
      { kind: 'box_start', run, item: id, box },
      { kind: 'box_end', run, item: id, box, outcome: 'success' },
    ]),
  ]);
});
