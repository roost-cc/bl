// The set_status step (S-2134): a box changes the status of the items that a session of the flow's item
// created, and of its own children. The flow runs in this process, and the items are made through the
// store write that `bl new` uses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse, stringify } from 'yaml';
import { readState } from '../store/item-json.js';
import { existingItem } from '../store/items.js';
import { LOG, readJsonl } from '../store/jsonl.js';
import { storeWrite } from '../store/write.js';
import { engineBacklog, setGraph } from '../test/helpers/engine-backlog.js';
import { itemStatusLines } from '../test/helpers/config-fixture.js';
import { buildLoaded, UTOP, UTOP_STEPS } from '../test/helpers/flow-fixture.js';
import { git } from '../test/helpers/git.js';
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

/** The `with` of the seed's set_refined box. */
const WITH = { created_in: ['refine'], children: true, types: { story: { from: 'draft', to: 'refined' } } };

/** uTop's feature flow whose set_refined box has `args`. */
function featureFlow(args) {
  const value = parse(UTOP['feature.yaml']);
  value.flows.feature.steps.set_refined.with = args;
  return stringify(value);
}

/**
 * A backlog with the draft feature F-1 and one item per entry of `specs`, in its order: `options` of
 * `Writer.create`, and `type`, `story` by default. `children` names the stories in the unit F-1.
 * @param {Array<Record<string, any>>} specs
 * @param {{ args?: Record<string, unknown>, children?: string[], dependency?: Record<string, unknown> }} [options]
 */
async function backlog(specs, { args = WITH, children = [], dependency = {} } = {}) {
  const ctx = engineBacklog({ 'feature.yaml': featureFlow(args) }, undefined, CATALOGUE);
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
    { children: ['S-2', 'S-9'] },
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
  // One commit holds the three changes and the feature's own.
  const commits = git(ctx.backlogDir, 'log', '--format=%s', `${base}..HEAD`).split('\n');
  assert.deepEqual(
    commits.filter((subject) => subject.includes('set_refined')),
    ['F-1: set_refined success'],
  );
  assert.equal(entries(ctx, 'F-1', 'flow_end').at(-1).note, 'S-1 to refined; S-2 to refined; S-9 to refined');
});

test('with children false, set_status leaves a child that the session did not create', async () => {
  const ctx = await backlog([CREATED, {}], { args: { ...WITH, children: false }, children: ['S-1', 'S-2'] });
  await refine(ctx);
  assert.deepEqual([status(ctx, 'S-1'), status(ctx, 'S-2')], ['refined', 'draft']);
});

test('a story with an unmet dependency before the status stays, and the note names it and the dependency', async () => {
  const ctx = await backlog([CREATED, CREATED, {}], {
    dependency: { 'S-1': { refined: [{ 'S-3': 'status == "done"' }] } },
  });
  assert.equal((await refine(ctx)).status, 'refined');
  assert.deepEqual([status(ctx, 'S-1'), status(ctx, 'S-2')], ['draft', 'refined']);
  assert.equal(entries(ctx, 'F-1', 'flow_end').at(-1).note, 'S-2 to refined; S-1 stays draft: S-3: status == "done"');
});

test('a failed refinement changes no other item, and a later success changes what the failed attempt created', async () => {
  const ctx = await backlog([CREATED]);
  const failing = { ...CATALOGUE, agent: { ...CATALOGUE.agent, run: async () => 'failure' } };
  await refine(ctx, failing);
  assert.deepEqual([status(ctx, 'F-1'), status(ctx, 'S-1')], ['draft', 'draft']);
  await refine(ctx);
  assert.deepEqual([status(ctx, 'F-1'), status(ctx, 'S-1')], ['refined', 'refined']);
});

test('after a crash in set_status, no item has changed, and a resume changes each one once', async () => {
  const ctx = await backlog([CREATED, CREATED]);
  const run = /** @type {NonNullable<typeof STEPS.set_status.run>} */ (STEPS.set_status.run);
  const crashing = {
    ...CATALOGUE,
    set_status: {
      ...STEPS.set_status,
      run: async (/** @type {any} */ step, /** @type {any} */ args) => {
        await run(step, args);
        throw new Error('crashed');
      },
    },
  };
  await assert.rejects(refine(ctx, crashing), FlowCrash);
  assert.deepEqual([status(ctx, 'F-1'), status(ctx, 'S-1'), status(ctx, 'S-2')], ['draft', 'draft', 'draft']);
  await refine(ctx, CATALOGUE, /** @type {any} */ ({ resume: true }));
  assert.deepEqual([status(ctx, 'F-1'), status(ctx, 'S-1'), status(ctx, 'S-2')], ['refined', 'refined', 'refined']);
  for (const id of ['S-1', 'S-2']) assert.equal(entries(ctx, id, 'set_status').length, 1, id);
});

test('set_status crashes when another writer changed an item after it read it, and changes nothing', async () => {
  const ctx = await backlog([CREATED, CREATED]);
  const run = /** @type {NonNullable<typeof STEPS.set_status.run>} */ (STEPS.set_status.run);
  const racing = {
    ...CATALOGUE,
    set_status: {
      ...STEPS.set_status,
      run: async (/** @type {any} */ step, /** @type {any} */ args) => {
        const result = await run(step, args);
        await storeWrite(ctx, { message: 'another writer' }, (w) =>
          w.state('S-2', /** @type {any} */ ({ status: 'superseded', run: 'idle' })),
        );
        return result;
      },
    },
  };
  await assert.rejects(refine(ctx, racing), /S-2: another writer changed its status or run state/);
  assert.deepEqual([status(ctx, 'S-1'), status(ctx, 'S-2')], ['draft', 'superseded']);
});

test('setStatusFaults: a box that the flow does not have, a type with no flow or no definition and a status that the type does not have are faults at the box', () => {
  const faultsOf = (/** @type {Record<string, unknown>} */ args) => {
    // The epic has an item definition and no flow.
    const { config, backlogDir, flowSet } = buildLoaded({ ...UTOP, 'feature.yaml': featureFlow(args) }, CATALOGUE, {
      'epic.yaml': `dir: epics\n${itemStatusLines('story')}`,
    });
    return setStatusFaults({ backlogDir, config, taskLists: {} }, flowSet).map(({ path, rule, message }) => ({
      path,
      rule,
      message,
    }));
  };
  assert.deepEqual(faultsOf(WITH), []);
  const path = '/flows/feature/steps/set_refined';
  const rule = 'set_status';
  const types = {
    story: { from: 'draft', to: 'nowhere' },
    ghost: { from: 'draft', to: 'refined' },
    epic: { from: 'draft', to: 'refined' },
  };
  assert.deepEqual(faultsOf({ ...WITH, created_in: ['refine', 'gone'], types }), [
    { path, rule, message: "created_in 'gone' is not a box of the flow 'feature'" },
    { path, rule, message: "to 'nowhere' is not a status of the type 'story'" },
    { path, rule, message: "the type 'ghost' has no flow, so no status gate of 'refined'" },
    { path, rule, message: "the type 'ghost' has no item definition, so no status 'draft' or 'refined'" },
    { path, rule, message: "the type 'epic' has no flow, so no status gate of 'refined'" },
  ]);
});
