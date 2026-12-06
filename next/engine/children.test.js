// Which children of a parent run, and which start next (F-184 D2): `childStates` and `pickOrder`, on a
// backlog with the uTop flow set.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hostname } from 'os';
import { itemLockPath } from '../lib/lock.js';
import { storeWrite } from '../store/write.js';
import { createItems, engineBacklog, setGraph } from '../test/helpers/engine-backlog.js';
import { holdLock } from '../test/helpers/hold-lock.js';
import { childStates, pickOrder } from './children.js';

const BOX = 'prepare';
const RUN = { type: 'story', entry: 'run', until: 'implemented' };
const story = (/** @type {Record<string, unknown>} */ state) => ({ type: 'story', state: { run: 'idle', ...state } });

/**
 * A backlog whose F-1 holds the stories `stories` (S-1, S-2, … in order), and
 * whose F-2 holds one more refined story after them.
 * @param {Array<ReturnType<typeof story>>} stories
 */
async function backlog(stories) {
  const ctx = engineBacklog();
  await createItems(ctx, [
    { type: 'feature', state: { status: 'in_progress', run: 'active: deliver_stories', host: hostname() } },
    { type: 'feature', state: { status: 'in_progress', run: 'idle' } },
    ...stories,
    story({ status: 'refined' }),
    { type: 'task', state: { status: 'draft', run: 'idle' } },
  ]);
  const ids = stories.map((_, i) => `S-${i + 1}`);
  await setGraph(ctx, 'containment', {
    ...Object.fromEntries(ids.map((id) => [id, { unit: 'F-1' }])),
    [`S-${stories.length + 1}`]: { unit: 'F-2' },
    'T-1': { parent: 'F-1' },
  });
  return ctx;
}

test('childStates: finished, running, ready and stuck, with the reason; other types and parents are left out', async () => {
  const ctx = await backlog([
    story({ status: 'implemented' }), // S-1: status until
    story({ status: 'superseded' }), // S-2: closed
    story({ status: 'refined' }), // S-3: a process holds its lock
    story({ status: 'in_progress', run: `active: ${BOX}`, host: 'another-host' }), // S-4
    story({ status: 'refined' }), // S-5: ready
    story({ status: 'draft' }), // S-6: the status refuses the entry
    story({ status: 'refined', run: `active: ${BOX}`, host: hostname() }), // S-7: crashed on this host
    story({ status: 'done' }), // S-8: closed
  ]);
  const held = holdLock(itemLockPath(ctx.backlogDir, 'S-3'));
  try {
    assert.deepEqual(await childStates(ctx, 'F-1', RUN), {
      finished: ['S-1', 'S-2', 'S-8'],
      running: ['S-3', 'S-4'],
      // S-4 runs on another host: no process here holds its lock.
      locked: ['S-3'],
      ready: ['S-5'],
      stuck: [
        { id: 'S-6', why: 'the status is draft; it starts only from refined' },
        { id: 'S-7', why: `the run state is interrupted: ${BOX}; it starts only from idle` },
      ],
    });
  } finally {
    held.release();
  }
  // With the lock released, S-3 is ready again.
  assert.deepEqual((await childStates(ctx, 'F-1', RUN)).ready, ['S-3', 'S-5']);
});

test('childStates: a child whose status gate waits on a sibling being implemented is stuck until it is, then ready', async () => {
  const ctx = await backlog([story({ status: 'in_progress' }), story({ status: 'refined' })]);
  // The run entry's prepare box sets in_progress: S-2 may take it only once S-1 is implemented.
  await setGraph(ctx, 'dependency', { 'S-2': { in_progress: [{ 'S-1': 'status == "implemented"' }] } });
  const before = await childStates(ctx, 'F-1', RUN);
  assert.deepEqual(before.ready, []);
  assert.deepEqual(
    before.stuck.map(({ id }) => id),
    ['S-1', 'S-2'],
  );
  assert.match(
    before.stuck[1].why,
    /^the status gate of in_progress, which the success arrow of prepare sets, fails: .*S-1.*implemented/,
  );

  await storeWrite(ctx, { message: 'chore: S-1 implemented' }, (w) =>
    w.state('S-1', { status: 'implemented', run: 'idle' }),
  );
  assert.deepEqual(await childStates(ctx, 'F-1', RUN), {
    finished: ['S-1'],
    running: [],
    locked: [],
    ready: ['S-2'],
    stuck: [],
  });
});

test('childStates: an entry that the child type flow does not have is an error that names the child and the entry', async () => {
  const ctx = await backlog([story({ status: 'refined' })]);
  await assert.rejects(childStates(ctx, 'F-1', { ...RUN, entry: 'nope' }), {
    message: "S-1: the story flow has no entry 'nope'",
  });
});

test("pickOrder: children.md's example puts the head of the longest chain first with critical_path, the lowest id with id", async () => {
  // children.md's S-1574, S-1575, S-1577, S-1579 and S-1580 are S-1 to S-5 here, in the same id order.
  const ctx = await backlog(Array.from({ length: 5 }, () => story({ status: 'refined' })));
  await setGraph(ctx, 'dependency', {
    'S-4': { in_progress: [{ 'S-3': 'status == "implemented"' }] }, // S-1579 waits on S-1577
    'S-5': { in_progress: [{ 'S-4': 'status == "implemented"' }] }, // S-1580 waits on S-1579
  });
  const ready = ['S-1', 'S-2', 'S-3'];
  const others = ['S-4', 'S-5'];
  assert.deepEqual(pickOrder(ctx, ready, others, 'critical_path'), ['S-3', 'S-1', 'S-2']);
  assert.deepEqual(pickOrder(ctx, ready, others, 'id'), ['S-1', 'S-2', 'S-3']);
});

test('pickOrder: critical_path breaks a tie by id, and counts only the unfinished children given', async () => {
  const ctx = await backlog(Array.from({ length: 4 }, () => story({ status: 'refined' })));
  await setGraph(ctx, 'dependency', {
    'S-3': { in_progress: [{ 'S-2': 'status == "implemented"' }] },
    'S-4': { in_progress: [{ 'S-1': 'status == "implemented"' }] },
  });
  // S-1 and S-2 each have a chain of one: the lower id comes first.
  assert.deepEqual(pickOrder(ctx, ['S-2', 'S-1'], ['S-3', 'S-4'], 'critical_path'), ['S-1', 'S-2']);
  // S-4 is finished, so it is not given: S-2's chain is the longer one.
  assert.deepEqual(pickOrder(ctx, ['S-1', 'S-2'], ['S-3'], 'critical_path'), ['S-2', 'S-1']);
});
