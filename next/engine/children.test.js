// Which children of a parent run, and which start next: `childStates` and `pickOrder`, on a
// backlog with the uTop flow set.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hostname } from 'os';
import { itemLockPath } from '../lib/lock.js';
import { storeWrite } from '../store/write.js';
import { copies, createItems, engineBacklog, setGraph } from '../test/helpers/engine-backlog.js';
import { holdLock } from '../test/helpers/hold-lock.js';
import { childStates, pickOrder } from './children.js';

const BOX = 'prepare';
const RUN = { type: 'story', entry: 'run', until: 'implemented' };
const story = (/** @type {Record<string, unknown>} */ state) => ({ type: 'story', state: { run: 'idle', ...state } });

/** A copy of its own of the uTop backlog with no items, which the file builds once. */
const bare = copies(() => engineBacklog());

/**
 * A copy of the backlog whose F-1 holds the stories `stories` (S-1, S-2, … in order), and
 * whose F-2 holds one more refined story after them.
 * @param {Array<ReturnType<typeof story>>} stories
 */
async function backlog(stories) {
  const ctx = bare();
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

test('childStates_lock_release_during_classification: a lock released at any file read leaves no running child of this host out of locked', async () => {
  const ctx = await backlog([
    story({ status: 'refined', run: `active: ${BOX}`, host: hostname() }), // S-1: active here, its lock held
    story({ status: 'refined' }), // S-2: idle, its lock held
    story({ status: 'in_progress', run: `active: ${BOX}`, host: 'another-host' }), // S-3: no lock here
  ]);
  const held = ['S-1', 'S-2'];
  /**
   * childStates with S-1 and S-2 held, released just before the file read `at` (never when it is
   * past the last read); gives the states and the count of file reads.
   * @param {number} at
   */
  const classify = async (at) => {
    const locks = held.map((id) => holdLock(itemLockPath(ctx.backlogDir, id)));
    const file = ctx.config.file.bind(ctx.config);
    let reads = 0;
    const config = {
      ...ctx.config,
      file: (/** @type {any[]} */ ...args) => {
        if (reads++ === at) for (const lock of locks) lock.release();
        return file(...args);
      },
    };
    try {
      return { states: await childStates({ ...ctx, config }, 'F-1', RUN), reads };
    } finally {
      for (const lock of locks) lock.release();
    }
  };
  const { reads } = await classify(-1);
  for (let at = 0; at <= reads; at++) {
    const { states } = await classify(at);
    const why = `released before file read ${at} of ${reads}`;
    // Only S-3, active on another host, may run with no lock that the caller can watch.
    assert.deepEqual(
      states.running.filter((id) => !states.locked.includes(id)),
      ['S-3'],
      why,
    );
    assert.ok(states.locked.includes('S-1') || states.stuck.some(({ id }) => id === 'S-1'), `${why}: S-1`);
    assert.ok(states.locked.includes('S-2') || states.ready.includes('S-2'), `${why}: S-2`);
  }
});

test('childStates: an entry that the child type flow does not have is an error that names the child and the entry', async () => {
  const ctx = await backlog([story({ status: 'refined' })]);
  await assert.rejects(childStates(ctx, 'F-1', { ...RUN, entry: 'nope' }), {
    message: "S-1: the story flow has no entry 'nope'",
  });
});

test('pickOrder: puts the head of the longest chain first with critical_path, the lowest id with id', async () => {
  // Three ready children; S-5 waits on S-4, which waits on S-3.
  const ctx = await backlog(Array.from({ length: 5 }, () => story({ status: 'refined' })));
  await setGraph(ctx, 'dependency', {
    'S-4': { in_progress: [{ 'S-3': 'status == "implemented"' }] },
    'S-5': { in_progress: [{ 'S-4': 'status == "implemented"' }] },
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
