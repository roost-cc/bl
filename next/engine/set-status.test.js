// The set_status step: a box changes the status of the items that a session of the flow's item
// created, and of its own children. The flow runs in this process, and the items are made through the
// store write that `bl new` uses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parse, stringify } from 'yaml';
import { ConfigurationFaults } from '../config/check.js';
import { spawnSyncFiles } from '../lib/child-stdio.js';
import { release, tryLockOnce } from '../lib/kernel-lock.js';
import { ensureLockDir, itemLockPath } from '../lib/lock.js';
import { STATE, readState } from '../store/item-json.js';
import { attachEdge } from '../store/graphs.js';
import { existingItem } from '../store/items.js';
import { LOG, readJsonl } from '../store/jsonl.js';
import { now, storeWrite } from '../store/write.js';
import { BACKLOG_YAML, engineBacklog, setGraph } from '../test/helpers/engine-backlog.js';
import { itemStatusLines } from '../test/helpers/config-fixture.js';
import { buildLoaded, UTOP, UTOP_STEPS } from '../test/helpers/flow-fixture.js';
import { git } from '../test/helpers/git.js';
import { utopText } from '../test/helpers/utop-pattern.js';
import { STEPS } from './flow-set.js';
import { FlowCrash, runFlow } from './runner.js';
import { setStatusFaults } from './set-status.js';

const IDLE = { status: 'draft', run: 'idle' };

/** The uTop fake steps with the real `set_status`, and an agent that gives `success`. */
const CATALOGUE = Object.freeze({
  ...UTOP_STEPS,
  agent: { ...UTOP_STEPS.agent, run: async () => 'success' },
  set_status: STEPS.set_status,
});

/** The `with` of uTop's defined step set_refined, which the seed's is. */
const WITH = parse(UTOP['defined-steps.yaml']).defined_steps.set_refined.with;

/**
 * uTop's defined steps whose set_refined has the `with` keys of `args` in place of its own: the
 * set_refined box of the feature flow and of the story flow run it.
 */
function definedSteps(/** @type {Record<string, unknown>} */ args) {
  const value = parse(UTOP['defined-steps.yaml']);
  value.defined_steps.set_refined.with = { ...WITH, ...args };
  return stringify(value);
}

/** uTop's story flow whose status refined has the gate `condition`. */
function storyGate(/** @type {string} */ condition) {
  const value = parse(UTOP['story.yaml']);
  value.flows.story.statuses.refined = { gate: [{ condition, class: 'expected' }] };
  return stringify(value);
}

/** An item definition with the story's statuses, and no flow. */
const EPIC = { 'config/items/epic.yaml': `dir: epics\n${itemStatusLines('story')}` };

/**
 * A backlog with the draft feature F-1 and one item per entry of `specs`, in its order: `options` of
 * `Writer.create`, and `type`, `story` by default. `children` names the stories in the unit F-1.
 * `args` replaces keys of the `with` of the defined step set_refined (`definedSteps`).
 * `backlogYaml` ends `backlog.yaml` (`engineBacklog`), and `flows` adds or replaces other flow files.
 * @param {Array<Record<string, any>>} specs
 * @param {{ args?: Record<string, unknown>, children?: string[], dependency?: Record<string, unknown>,
 *   backlogYaml?: string, flows?: Record<string, string> }} [options]
 */
async function backlog(specs, { args = {}, children = [], dependency = {}, backlogYaml, flows = {} } = {}) {
  const ctx = engineBacklog({ ...flows, 'defined-steps.yaml': definedSteps(args) }, backlogYaml, CATALOGUE, EPIC);
  await storeWrite(ctx, { message: 'items' }, (w) => {
    w.create('feature', 'The feature', { state: IDLE, by: 'operator' });
    specs.forEach(({ type = 'story', ...options }, i) =>
      w.create(type, `Item ${i + 1}`, { state: IDLE, by: 'operator', .../** @type {any} */ (options) }),
    );
  });
  await setGraph(ctx, 'containment', Object.fromEntries(children.map((id) => [id, { unit: 'F-1' }])));
  if (Object.keys(dependency).length > 0) await setGraph(ctx, 'dependency', dependency);
  return ctx;
}

const CREATED = { by: 'F-1', box: 'refine' };
const status = (ctx, id) => readState(ctx, existingItem(ctx, id)).status;
const entries = (ctx, id, event) => readJsonl(ctx, existingItem(ctx, id), LOG).filter((entry) => entry.event === event);
const refine = (ctx, catalogue = CATALOGUE, how = { entry: 'refine' }) =>
  runFlow(ctx, { id: 'F-1', by: 'operator', ...how, catalogue, tty: null });
const runOf = /** @type {NonNullable<typeof STEPS.set_status.run>} */ (STEPS.set_status.run);

/** The catalogue whose set_status runs `before` on the step's context, then the step. */
const wrapped = (/** @type {(step: any) => any} */ before) => ({
  ...CATALOGUE,
  set_status: {
    ...STEPS.set_status,
    run: async (/** @type {any} */ step, /** @type {any} */ args) => runOf(before(step), args),
  },
});

/** The catalogue whose set_status runs `action` once: after its first decision, before that commit. */
const beforeFirstCommit = (/** @type {() => unknown} */ action) => {
  let first = true;
  return wrapped((step) => ({
    ...step,
    commit: async (/** @type {string} */ message, /** @type {any} */ fn, /** @type {any} */ view) => {
      if (first) {
        first = false;
        await action();
      }
      await step.commit(message, fn, view);
    },
  }));
};

/** A store write of S-n's state, with the log entry that the status and log rule asks for. */
const moveTo = (/** @type {string} */ id, /** @type {string} */ to) => (/** @type {any} */ w) => {
  w.state(id, { status: to, run: 'idle' });
  w.log(id, { at: now(), event: 'set_status', from: 'draft', status: to, by: 'F-9', box: 'other' });
};

test('set_status changes the items that the named box created and the own children, and no other item', async () => {
  const ctx = await backlog(
    [
      CREATED, // S-1
      {}, // S-2, an older child
      {}, // S-3, unrelated
      { ...CREATED, box: 'deliver/fix' }, // S-4, created at another box
      { ...CREATED, by: 'F-9' }, // S-5, created by another item
      { ...CREATED, state: { status: 'in_progress', run: 'idle' } }, // S-6, not at from
      { ...CREATED, state: { status: 'draft', run: 'waiting: wait_implement' } }, // S-7, not idle
      { ...CREATED, items: { found_by: 'F-1' } }, // S-8, found and not planned
      { ...CREATED, items: { found_by: 'F-1' } }, // S-9, the same, and a child
      { ...CREATED, type: 'task' }, // T-1, a type that the box does not name
    ],
    { args: { types: { story: WITH.types.story } }, children: ['S-2', 'S-9'] },
  );
  const base = git(ctx.backlogDir, 'rev-parse', 'HEAD');
  assert.equal((await refine(ctx)).status, 'refined');
  const ids = ['S-1', 'S-2', 'S-3', 'S-4', 'S-5', 'S-6', 'S-7', 'S-8', 'S-9', 'T-1'];
  const moved = ids.filter((id) => entries(ctx, id, 'set_status').length > 0);
  assert.deepEqual(moved, ['S-1', 'S-2', 'S-9']);
  for (const id of ids)
    assert.equal(status(ctx, id), moved.includes(id) ? 'refined' : id === 'S-6' ? 'in_progress' : 'draft', id);
  const [{ at: _at, ...entry }] = entries(ctx, 'S-1', 'set_status');
  assert.deepEqual(entry, { event: 'set_status', from: 'draft', status: 'refined', by: 'F-1', box: 'set_refined' });
  // The step's own commit holds the three changes, and the box's commit, the feature's own, comes after it.
  const commits = git(ctx.backlogDir, 'log', '--format=%s', `${base}..HEAD`).split('\n');
  assert.deepEqual(
    commits.filter((subject) => subject.includes('set_refined')),
    ['F-1: set_refined success', 'F-1: set_refined set_status'],
  );
  const changed = git(ctx.backlogDir, 'show', '--format=', '--name-only', 'HEAD~1').split('\n');
  const dirs = moved.map((id) => existingItem(ctx, id).path);
  assert.deepEqual([...new Set(changed.map((path) => dirname(path)))].sort(), dirs.sort());
  assert.equal(entries(ctx, 'F-1', 'flow_end').at(-1).note, 'S-1 to refined; S-2 to refined; S-9 to refined');
});

test('with children false, set_status leaves a child that the session did not create', async () => {
  const ctx = await backlog([CREATED, {}], { args: { children: false }, children: ['S-1', 'S-2'] });
  await refine(ctx);
  assert.deepEqual([status(ctx, 'S-1'), status(ctx, 'S-2')], ['refined', 'draft']);
});

test('the flow names the creating box, the type and both statuses: another valid with moves what it names', async () => {
  // A task that the triage session created goes from draft to done; the story of the refine session stays.
  const args = { created_in: ['triage'], children: false, types: { task: { from: 'draft', to: 'done' } } };
  const ctx = await backlog([{ ...CREATED, box: 'triage', type: 'task' }, CREATED], { args });
  assert.equal((await refine(ctx)).status, 'refined');
  assert.deepEqual([status(ctx, 'T-1'), status(ctx, 'S-1')], ['done', 'draft']);
  const [{ at: _at, ...entry }] = entries(ctx, 'T-1', 'set_status');
  assert.deepEqual(entry, { event: 'set_status', from: 'draft', status: 'done', by: 'F-1', box: 'set_refined' });
});

test('the flow names the starting status: a story at it moves, and one at the default draft stays', async () => {
  const args = { types: { story: { from: 'refined', to: 'in_progress' } } };
  const ctx = await backlog([{ ...CREATED, state: { status: 'refined', run: 'idle' } }, CREATED], { args });
  assert.equal((await refine(ctx)).status, 'refined');
  assert.deepEqual([status(ctx, 'S-1'), status(ctx, 'S-2')], ['in_progress', 'draft']);
  const [{ at: _at, ...entry }] = entries(ctx, 'S-1', 'set_status');
  assert.deepEqual(entry, {
    event: 'set_status',
    from: 'refined',
    status: 'in_progress',
    by: 'F-1',
    box: 'set_refined',
  });
});

test("a story's run whose session files a loose story succeeds and leaves that story in draft", async () => {
  const ctx = await backlog([{ state: { status: 'refined', run: 'idle' } }]);
  // The step gate of implement.
  await storeWrite(ctx, { message: 'escalation' }, (w) => w.set('S-1', 'Escalation', 'None.'));
  /** @type {string[]} the boxes whose sessions filed a story */
  const filed = [];
  const filing = {
    ...CATALOGUE,
    agent: {
      ...CATALOGUE.agent,
      run: async (/** @type {any} */ step) => {
        if (filed.length === 0) {
          await storeWrite(ctx, { message: 'new story' }, (w) =>
            w.create('story', 'Found', { state: IDLE, by: step.id, box: step.box }),
          );
          filed.push(step.box);
        }
        return 'success';
      },
    },
  };
  const result = await runFlow(ctx, { id: 'S-1', by: 'operator', entry: 'run', catalogue: filing, tty: null });
  assert.deepEqual([result.status, result.outcome], ['implemented', 'success']);
  assert.equal(filed.length, 1, 'a session of the run filed S-2');
  assert.deepEqual(
    entries(ctx, 'S-2', 'created').map(({ by, box }) => [by, box]),
    [['S-1', filed[0]]],
  );
  assert.equal(status(ctx, 'S-2'), 'draft');
  assert.deepEqual(entries(ctx, 'S-2', 'set_status'), []);
});

test("a story's refinement moves a loose story that its session created, and not one that another story's did", async () => {
  const ctx = await backlog([{}, { by: 'S-1', box: 'refine' }, { by: 'S-9', box: 'refine' }]);
  const result = await runFlow(ctx, { id: 'S-1', by: 'operator', entry: 'refine', catalogue: CATALOGUE, tty: null });
  assert.equal(result.status, 'refined');
  assert.deepEqual([status(ctx, 'S-1'), status(ctx, 'S-2'), status(ctx, 'S-3')], ['refined', 'refined', 'draft']);
  assert.deepEqual(
    entries(ctx, 'S-2', 'set_status').map(({ by, box }) => [by, box]),
    [['S-1', 'set_refined']],
  );
});

test('a story with an unmet dependency before the status stays, and the note names it and the dependency', async () => {
  const ctx = await backlog([CREATED, CREATED, {}], {
    dependency: { 'S-1': { refined: [{ 'S-3': 'status == "done"' }] } },
  });
  assert.equal((await refine(ctx)).status, 'refined');
  assert.deepEqual([status(ctx, 'S-1'), status(ctx, 'S-2')], ['draft', 'refined']);
  assert.equal(entries(ctx, 'F-1', 'flow_end').at(-1).note, 'S-2 to refined; S-1 stays draft: S-3: status == "done"');
});

// The step evaluates a gate on the whole store context, as the runner does, so a gate that checks an
// item (`item_valid()`, which reads each type's task-list sections) gives its real result.
for (const [where, options, expected, note] of /** @type {const} */ ([
  [
    'a dependency that holds',
    { dependency: { 'S-1': { refined: [{ 'S-3': 'item_valid()' }] } } },
    ['refined', 'refined'],
    'S-1 to refined; S-2 to refined',
  ],
  [
    'a dependency that fails',
    { dependency: { 'S-1': { refined: [{ 'S-3': '!item_valid()' }] } } },
    ['draft', 'refined'],
    'S-2 to refined; S-1 stays draft: S-3: !item_valid()',
  ],
  [
    "the story flow's status gate",
    { flows: { 'story.yaml': storyGate('item_valid()') } },
    ['refined', 'refined'],
    'S-1 to refined; S-2 to refined',
  ],
])) {
  test(`set_status evaluates item_valid() of ${where} on valid stories`, async () => {
    const ctx = await backlog([CREATED, CREATED, {}], options);
    await refine(ctx);
    assert.deepEqual([status(ctx, 'S-1'), status(ctx, 'S-2')], expected);
    assert.equal(entries(ctx, 'F-1', 'flow_end').at(-1).note, note);
  });
}

test('a failed refinement changes no other item, and a later success changes what the failed attempt created', async () => {
  const ctx = await backlog([CREATED]);
  const failing = { ...CATALOGUE, agent: { ...CATALOGUE.agent, run: async () => 'failure' } };
  await refine(ctx, failing);
  assert.deepEqual([status(ctx, 'F-1'), status(ctx, 'S-1')], ['draft', 'draft']);
  await refine(ctx);
  assert.deepEqual([status(ctx, 'F-1'), status(ctx, 'S-1')], ['refined', 'refined']);
});

for (const [when, crashing, moved] of /** @type {const} */ ([
  [
    'before its commit, no item has changed',
    wrapped((step) => ({
      ...step,
      commit: async () => {
        throw new Error('crashed');
      },
    })),
    'draft',
  ],
  [
    'after its commit, the stories have changed and the feature has not',
    {
      ...CATALOGUE,
      set_status: {
        ...STEPS.set_status,
        run: async (/** @type {any} */ step, /** @type {any} */ args) => {
          await runOf(step, args);
          throw new Error('crashed');
        },
      },
    },
    'refined',
  ],
])) {
  test(`after a crash in set_status ${when}, and a resume changes each one once`, async () => {
    const ctx = await backlog([CREATED, CREATED]);
    await assert.rejects(refine(ctx, crashing), FlowCrash);
    assert.deepEqual([status(ctx, 'F-1'), status(ctx, 'S-1'), status(ctx, 'S-2')], ['draft', moved, moved]);
    assert.equal(readState(ctx, existingItem(ctx, 'F-1')).run, 'active: set_refined');
    await refine(ctx, CATALOGUE, /** @type {any} */ ({ resume: true }));
    assert.deepEqual([status(ctx, 'F-1'), status(ctx, 'S-1'), status(ctx, 'S-2')], ['refined', 'refined', 'refined']);
    for (const id of ['S-1', 'S-2']) assert.equal(entries(ctx, id, 'set_status').length, 1, id);
  });
}

// Another bl command that commits while the step runs: the step's commit sees the new commit and
// decides again, so it decides on what that command committed. Each case commits after the step's
// first decision, just before its store write.
for (const [what, options, write, expected] of /** @type {const} */ ([
  ['detaches a child', { children: ['S-1'] }, (ctx) => setGraph(ctx, 'containment', {}), ['draft', 'draft', '']],
  [
    'attaches a child',
    {},
    (ctx) => setGraph(ctx, 'containment', { 'S-1': { unit: 'F-1' } }),
    ['refined', 'draft', 'S-1 to refined'],
  ],
  [
    'adds an unmet dependency',
    { children: ['S-1'] },
    (ctx) => setGraph(ctx, 'dependency', { 'S-1': { refined: [{ 'S-2': 'status == "done"' }] } }),
    ['draft', 'draft', 'S-1 stays draft: S-2: status == "done"'],
  ],
  [
    'removes an unmet dependency',
    { children: ['S-1'], dependency: { 'S-1': { refined: [{ 'S-2': 'status == "done"' }] } } },
    (ctx) => setGraph(ctx, 'dependency', {}),
    ['refined', 'draft', 'S-1 to refined'],
  ],
  [
    'changes the item that a dependency names, so that the dependency fails',
    { children: ['S-1'], dependency: { 'S-1': { refined: [{ 'S-2': 'status == "draft"' }] } } },
    (ctx) => storeWrite(ctx, { message: 'other' }, moveTo('S-2', 'superseded')),
    ['draft', 'superseded', 'S-1 stays draft: S-2: status == "draft"'],
  ],
])) {
  test(`set_status decides on what another bl command committed while it ran: the command ${what}`, async () => {
    const ctx = await backlog([{}, {}], options);
    const racing = beforeFirstCommit(() => write(ctx));
    assert.equal((await refine(ctx, racing)).status, 'refined');
    const [s1, s2, note] = expected;
    assert.deepEqual([status(ctx, 'S-1'), status(ctx, 'S-2')], [s1, s2]);
    assert.equal(entries(ctx, 'F-1', 'flow_end').at(-1).note ?? '', note);
  });
}

test('set_status commits at once when another bl command commits a file that its decision did not read', async () => {
  // T-1 is a task, a type that the box does not name, so the decision reads none of its files.
  const ctx = await backlog([CREATED, { type: 'task' }], { args: { types: { story: WITH.types.story } } });
  let commits = 0;
  const racing = wrapped((step) => ({
    ...step,
    commit: async (/** @type {string} */ message, /** @type {any} */ fn, /** @type {any} */ view) => {
      commits += 1;
      if (commits === 1) {
        await storeWrite(ctx, { message: 'other' }, (w) =>
          w.log('T-1', { at: now(), event: 'force', path: '/x', to: 1, status: 'draft', by: 'operator', note: '' }),
        );
      }
      await step.commit(message, fn, view);
    },
  }));
  assert.equal((await refine(ctx, racing)).status, 'refined');
  assert.equal(commits, 1, 'one decision and one commit');
  assert.equal(status(ctx, 'S-1'), 'refined');
});

test('the commit of set_status checks by the configuration that the files hold under the backlog lock', async () => {
  const ctx = await backlog([CREATED]);
  // The configuration under the lock (`current`) is the flow's own until set_status commits; then a
  // new definition that a start refuses has landed.
  let refused = false;
  const racing = { ...ctx, current: () => (refused ? assert.fail('the renewed start refuses') : null) };
  const catalogue = beforeFirstCommit(() => {
    refused = true;
  });
  const crash = await refine(racing, catalogue).catch((error) => error);
  assert.ok(crash instanceof FlowCrash && /the renewed start refuses/.test(String(crash.cause)), String(crash));
  assert.equal(status(ctx, 'S-1'), 'draft');
  assert.deepEqual(entries(ctx, 'S-1', 'set_status'), []);
});

test('set_status changes no item when another bl command commits before each of its commits', async () => {
  const ctx = await backlog([CREATED, {}]);
  let n = 0;
  const racing = wrapped((step) => ({
    ...step,
    commit: async (/** @type {string} */ message, /** @type {any} */ fn, /** @type {any} */ view) => {
      n += 1;
      await storeWrite(ctx, { message: 'other' }, moveTo('S-2', n % 2 === 0 ? 'draft' : 'superseded'));
      await step.commit(message, fn, view);
    },
  }));
  await assert.rejects(refine(ctx, racing), /the backlog changed before each of 5 commits of the step/);
  assert.equal(n, 5);
  assert.deepEqual(entries(ctx, 'S-1', 'set_status'), []);
  assert.equal(status(ctx, 'S-1'), 'draft');
});

// A hand edit of a story's file after the step read it and before its commit: a predicate of the
// story's status gate copies the edited file over the story's, with the same text each time. The
// step's commit sees the edit and the step decides again, so its commit keeps the edit and agrees
// with it.
/**
 * A backlog with S-1, made at refine, whose gate of refined copies `.bl/<file>` over its `<file>`,
 * and the path of that `<file>`.
 * @param {string} file
 */
async function handEdit(file) {
  const predicates = `repos: {}\nplugin_registry:\n  predicates:\n    edit: 'cp .bl/${file} */S1-*/${file}'\n`;
  const dependency = { 'S-1': { refined: [{ 'S-2': 'predicates.edit()' }] } };
  const ctx = await backlog([CREATED, {}], { backlogYaml: predicates, dependency });
  mkdirSync(join(ctx.backlogDir, '.bl'), { recursive: true });
  return {
    ctx,
    path: join(ctx.backlogDir, existingItem(ctx, 'S-1').path, file),
    edited: join(ctx.backlogDir, '.bl', file),
  };
}

test('set_status keeps a hand edit of the state.json of a story that it moves', async () => {
  const { ctx, path, edited } = await handEdit(STATE);
  const state = { ...IDLE, counters: { visits: { value: 42 } } };
  writeFileSync(edited, `${JSON.stringify(state)}\n`);
  await refine(ctx);
  assert.deepEqual(readState(ctx, existingItem(ctx, 'S-1')), { ...state, status: 'refined' });
  assert.equal(entries(ctx, 'S-1', 'set_status').length, 1);
  assert.equal(git(ctx.backlogDir, 'status', '--porcelain', '--', dirname(path)), '', 'the commit holds the edit');
});

test('set_status does not move a story whose created entry a hand edit marks as found', async () => {
  const { ctx, path, edited } = await handEdit(LOG);
  const [created] = entries(ctx, 'S-1', 'created');
  const text = `${JSON.stringify({ ...created, items: { found_by: 'F-1' } })}\n`;
  writeFileSync(edited, text);
  assert.equal((await refine(ctx)).status, 'refined');
  assert.equal(status(ctx, 'S-1'), 'draft');
  assert.deepEqual(entries(ctx, 'S-1', 'set_status'), []);
  assert.equal(readFileSync(path, 'utf8'), text, 'the edit stays');
});

test('a gate predicate of set_status runs while no process holds the backlog lock, so it may run bl', async () => {
  // The predicate is true when it can take the backlog lock, as a `bl` command that it ran would.
  const predicates =
    "repos: {}\nplugin_registry:\n  predicates:\n    unlocked: 'flock -n .bl/lock/backlog.lock true'\n";
  const dependency = { 'S-1': { refined: [{ 'S-2': 'predicates.unlocked()' }] } };
  const ctx = await backlog([CREATED, CREATED], { backlogYaml: predicates, dependency });
  await refine(ctx);
  assert.deepEqual([status(ctx, 'S-1'), status(ctx, 'S-2')], ['refined', 'refined']);
  assert.equal(entries(ctx, 'F-1', 'flow_end').at(-1).note, 'S-1 to refined; S-2 to refined');
});

test('set_status does not move a story whose item lock a flow holds', async () => {
  const ctx = await backlog([CREATED, CREATED]);
  ensureLockDir(ctx.backlogDir);
  const lock = tryLockOnce(itemLockPath(ctx.backlogDir, 'S-1'), 'a flow of S-1');
  assert.ok('taken' in lock);
  try {
    await refine(ctx);
  } finally {
    release(lock.taken);
  }
  assert.deepEqual([status(ctx, 'S-1'), status(ctx, 'S-2')], ['draft', 'refined']);
  assert.deepEqual(entries(ctx, 'S-1', 'set_status'), []);
});

test("a story's flow refuses to start when a set_status changed it after its checks, and keeps that change", async () => {
  const ctx = await backlog([CREATED]);
  // Another process commits what a set_status box of F-1 commits, after the runner of S-1 read its state.
  const other = [
    `import { load } from ${JSON.stringify(new URL('../test/helpers/config-fixture.js', import.meta.url).href)};`,
    `import { now, storeWrite } from ${JSON.stringify(new URL('../store/write.js', import.meta.url).href)};`,
    'const dirs = JSON.parse(process.argv[1]);',
    'const ctx = { dirs, backlogDir: dirs.backlogDir, config: load(dirs), taskLists: {} };',
    "await storeWrite(ctx, { message: 'set_status' }, (w) => {",
    "  w.state('S-1', { status: 'refined', run: 'idle' });",
    "  w.log('S-1', { at: now(), event: 'set_status', from: 'draft', status: 'refined', by: 'F-1', box: 'set_refined' });",
    '});',
  ].join('\n');
  let first = true;
  const repoContexts = () => {
    if (first) {
      first = false;
      const r = spawnSyncFiles(process.execPath, ['--input-type=module', '-e', other, JSON.stringify(ctx.dirs)], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.equal(r.status, 0, r.stderr);
    }
    return [];
  };
  await assert.rejects(
    runFlow(ctx, { id: 'S-1', by: 'operator', entry: 'refine', catalogue: CATALOGUE, tty: null, repoContexts }),
    (/** @type {any} */ error) =>
      error.code === 'ECHANGED' && /S1-[^/]*\/state\.json\b.*run it again/.test(error.message),
  );
  assert.deepEqual(readState(ctx, existingItem(ctx, 'S-1')), { status: 'refined', run: 'idle' });
  assert.deepEqual(entries(ctx, 'S-1', 'flow_start'), []);
});

test('an entry option that sets the with of a set_status box is checked as the flow file is, before any commit', async () => {
  const ctx = await backlog([CREATED]);
  const base = git(ctx.backlogDir, 'rev-parse', 'HEAD');
  const path = '/flows/feature/steps/set_refined';
  for (const [sets, value, message] of /** @type {const} */ ([
    [
      'types',
      { epic: { from: 'draft', to: 'refined' } },
      "the type 'epic' has no flow, so no status gate of 'refined'",
    ],
    ['types', { story: { from: 'draft', to: 'nowhere' } }, "to 'nowhere' is not a status of the type 'story'"],
    ['types', { story: { from: 'gone', to: 'refined' } }, "from 'gone' is not a status of the type 'story'"],
    [
      'types',
      { ghost: { from: 'draft', to: 'refined' } },
      "the type 'ghost' has no flow, so no status gate of 'refined'",
    ],
    [
      'types',
      { valueOf: { from: 'draft', to: 'refined' } },
      "the type 'valueOf' has no flow, so no status gate of 'refined'",
    ],
    ['types', { story: { from: 'draft', to: 'draft' } }, "from and to of the type 'story' are both 'draft'"],
    ['created_in', ['gone'], "created_in 'gone' is not a box of the flow 'feature'"],
  ])) {
    const error = await refine(
      ctx,
      CATALOGUE,
      /** @type {any} */ ({ entry: 'refine', overrides: [{ sets, value }] }),
    ).then(
      () => assert.fail(`${sets} ${JSON.stringify(value)} started`),
      (e) => e,
    );
    assert.ok(error instanceof ConfigurationFaults, error.message);
    assert.ok(
      error.message.includes(path) && error.message.includes(`the override of with.${sets}: ${message}`),
      error.message,
    );
  }
  assert.equal(git(ctx.backlogDir, 'rev-parse', 'HEAD'), base, 'no commit');
  // A valid override runs: with children true and no story created at the box, only the child moves.
  await setGraph(ctx, 'containment', { 'S-1': { unit: 'F-1' } });
  const overrides = [{ sets: 'types', value: { story: { from: 'draft', to: 'refined' } } }];
  assert.equal((await refine(ctx, CATALOGUE, /** @type {any} */ ({ entry: 'refine', overrides }))).status, 'refined');
  assert.equal(status(ctx, 'S-1'), 'refined');
});

/** The uTop pattern's `backlog.yaml`. */
const UTOP_BACKLOG = parse(utopText('backlog.yaml'));

/** The item types of `unitBacklog`: the uTop pattern's work types, each with a flow in the uTop flow set. */
const UNIT_TYPES = UTOP_BACKLOG.work_types;

/** `types` without a type that `unitBacklog` does not define. */
const ofUnitTypes = (/** @type {string[]} */ types) => types.filter((type) => UNIT_TYPES.includes(type));

/**
 * A backlog of the seed's flows whose id prefixes, work types, graph nodes and parent slots are the uTop
 * pattern's, each cut to `UNIT_TYPES`, so that the tests run on the seed's containment rules.
 */
function unitBacklog() {
  const seed = UTOP_BACKLOG;
  const value = parse(BACKLOG_YAML);
  value.id_prefixes = Object.fromEntries(
    Object.entries(seed.id_prefixes).filter(([, type]) => UNIT_TYPES.includes(/** @type {string} */ (type))),
  );
  value.work_types = UNIT_TYPES;
  value.graphs = value.graphs.map((/** @type {{ name: string }} */ graph) => ({
    ...graph,
    nodes: ofUnitTypes(seed.graphs.find((/** @type {{ name: string }} */ { name }) => name === graph.name).nodes),
  }));
  const item = (/** @type {string} */ type) => {
    const { dir, parents } = parse(utopText(`config/items/${type}.yaml`));
    const slots = parents
      .map((/** @type {{ types: string[] }} */ slot) => ({ ...slot, types: ofUnitTypes(slot.types) }))
      .filter((/** @type {{ types: string[] }} */ { types }) => types.length > 0);
    return [
      `config/items/${type}.yaml`,
      `${stringify({ dir })}${itemStatusLines(/** @type {any} */ (type))}${stringify({ parents: slots })}`,
    ];
  };
  return engineBacklog({}, undefined, CATALOGUE, {
    'backlog.yaml': stringify(value),
    ...Object.fromEntries(UNIT_TYPES.map(item)),
  });
}

/**
 * A `unitBacklog` with `unit`, an item of the type `type` at `status`, and these draft items: `migrate`, a
 * task of the work unit `unit` that a session of another item created; `unrelated`, a task with no work
 * unit; `other`, a story of no work unit; and, when `type` is not story, `byHand`, a task that the
 * operator made under `inner`, a story of `unit`, so that `unit` is the work unit of `byHand` but not its
 * parent.
 */
async function unitWithTasks(/** @type {string} */ type, /** @type {string} */ status) {
  const ctx = unitBacklog();
  /** @type {Record<string, string>} */
  const ids = await storeWrite(ctx, { message: 'items' }, (w) => {
    const made = {
      migrate: w.create('task', 'Migrate', { state: IDLE, by: 'S-9', box: 'implement' }),
      unrelated: w.create('task', 'Unrelated', { state: IDLE, by: 'operator' }),
      other: w.create('story', 'Another unit', { state: IDLE, by: 'operator' }),
      unit: w.create(type, 'The unit', { state: { status, run: 'idle' }, by: 'operator' }),
    };
    attachEdge(ctx, w, made.migrate, made.unit);
    if (type === 'story') return made;
    const inner = w.create('story', 'In the unit', { state: IDLE, by: 'operator' });
    const byHand = w.create('task', 'By hand', { state: IDLE, by: 'operator' });
    attachEdge(ctx, w, inner, made.unit);
    attachEdge(ctx, w, byHand, inner);
    return { ...made, inner, byHand };
  });
  return { ctx, ids };
}

/**
 * The tasks that a session of `id` at `box` files, in one store write: one with no work unit, and two with
 * `--found-by`, one with no work unit and one under `other`.
 */
const sessionTasks = (/** @type {any} */ ctx, /** @type {string} */ id, /** @type {string} */ box, other) =>
  storeWrite(ctx, { message: 'tasks' }, (w) => {
    const found = { state: IDLE, by: id, box, items: { found_by: id } };
    const made = [
      w.create('task', 'Planned', { state: IDLE, by: id, box }),
      w.create('task', 'Found', found),
      w.create('task', 'Found under another unit', found),
    ];
    attachEdge(ctx, w, made[2], /** @type {string} */ (other));
    return made;
  });

const statuses = (/** @type {any} */ ctx, /** @type {string[]} */ ids) => ids.map((id) => status(ctx, id));

for (const type of ['story', 'feature']) {
  test(`the seed's ${type} flow: a successful refinement changes the tasks that it created, also with --found-by, and the own draft tasks`, async () => {
    const { ctx, ids } = await unitWithTasks(type, 'draft');
    const made = await sessionTasks(ctx, ids.unit, 'refine', ids.other);
    await runFlow(ctx, { id: ids.unit, by: 'operator', entry: 'refine', catalogue: CATALOGUE, tty: null });
    assert.deepEqual(statuses(ctx, [ids.migrate, ids.unrelated, ...made]), [
      'refined',
      'draft',
      'refined',
      'refined',
      'refined',
    ]);
  });
}

for (const type of ['story', 'feature', 'batch']) {
  test(`the seed's ${type} flow: the merge changes the draft tasks of the work unit at any depth before triage, and triage_resolution those that it created, also with --found-by`, async () => {
    const { ctx, ids } = await unitWithTasks(type, 'ready_for_merge');
    const ofUnit = ids.byHand === undefined ? [ids.migrate] : [ids.migrate, ids.byHand];
    /** @type {Record<string, string[]>} */
    const seen = {};
    /** @type {string[]} */
    let made = [];
    const catalogue = {
      ...CATALOGUE,
      // A Deferred bullet is open after triage.
      assert: { ...CATALOGUE.assert, run: async ({ box }) => (box === 'deferred_closed' ? 'failure' : 'success') },
      agent: {
        ...CATALOGUE.agent,
        run: async (/** @type {any} */ step) => {
          if (step.box === 'triage_resolution') made = await sessionTasks(ctx, step.id, step.box, ids.other);
          seen[step.box] = statuses(ctx, [...ofUnit, ids.unrelated]);
          return 'success';
        },
      },
    };
    await runFlow(ctx, { id: ids.unit, by: 'operator', entry: 'merge', catalogue, tty: null });
    const before = [...ofUnit.map(() => 'refined'), 'draft'];
    assert.deepEqual(seen, { triage: before, triage_resolution: before });
    assert.deepEqual(statuses(ctx, [...ofUnit, ids.unrelated, ...made]), [...before, 'refined', 'refined', 'refined']);
  });
}

test('setStatusFaults: each name of the with that does not exist, a box that runs no session and equal statuses are faults at the box', () => {
  // The feature flow's faults. The story flow's set_refined box runs the same defined step, so it has
  // the same faults at its own path, its flow named in place of the feature's.
  const faultsOf = (/** @type {Record<string, unknown>} */ args) => {
    // The epic has an item definition and no flow.
    const files = { ...UTOP, 'defined-steps.yaml': definedSteps(args) };
    const { config, backlogDir, flowSet } = buildLoaded(files, CATALOGUE, {
      'epic.yaml': EPIC['config/items/epic.yaml'],
    });
    const faults = setStatusFaults({ backlogDir, config, taskLists: {} }, flowSet);
    const at = (/** @type {string} */ flow) =>
      faults
        .filter(({ path }) => path === `/flows/${flow}/steps/set_refined`)
        .map(({ path, rule, message }) => ({
          path,
          rule,
          message: message.replace(`the flow '${flow}'`, "the flow 'feature'"),
        }));
    const feature = at('feature');
    assert.deepEqual(
      at('story').map(({ path: _path, ...fault }) => fault),
      feature.map(({ path: _path, ...fault }) => fault),
    );
    assert.equal(faults.length, feature.length * 2, 'no fault at another box');
    return feature;
  };
  assert.deepEqual(faultsOf({}), []);
  // A box nested in a subflow, and a wait box, run sessions too.
  assert.deepEqual(faultsOf({ created_in: ['refine', 'deliver/fix', 'wait_triage_resolution'] }), []);
  const path = '/flows/feature/steps/set_refined';
  const rule = 'set_status';
  const types = {
    story: { from: 'draft', to: 'nowhere' },
    ghost: { from: 'draft', to: 'refined' },
    epic: { from: 'draft', to: 'refined' },
    task: { from: 'draft', to: 'draft' },
    // The name of an inherited property of a JavaScript object is no flow either.
    toString: { from: 'draft', to: 'refined' },
  };
  const created_in = ['refine', 'gone', 'set_refined', 'deliver/_return_success'];
  assert.deepEqual(faultsOf({ created_in, types }), [
    { path, rule, message: "created_in 'gone' is not a box of the flow 'feature'" },
    {
      path,
      rule,
      message: "created_in 'set_refined' runs no agent session: its step is set_status, not agent or wait",
    },
    {
      path,
      rule,
      message: "created_in 'deliver/_return_success' runs no agent session: its step is none, not agent or wait",
    },
    { path, rule, message: "to 'nowhere' is not a status of the type 'story'" },
    { path, rule, message: "the type 'ghost' has no flow, so no status gate of 'refined'" },
    { path, rule, message: "the type 'ghost' has no item definition, so no status 'draft' or 'refined'" },
    { path, rule, message: "the type 'epic' has no flow, so no status gate of 'refined'" },
    { path, rule, message: "from and to of the type 'task' are both 'draft'" },
    { path, rule, message: "the type 'toString' has no flow, so no status gate of 'refined'" },
    { path, rule, message: "the type 'toString' has no item definition, so no status 'draft' or 'refined'" },
  ]);
});
