// waitForWake: the reflog, SIGUSR2, the timer and the capacity reset, each removed
// before it resolves.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'fs';
import { join } from 'path';
import { setTimeout as sleep } from 'timers/promises';
import { engineBacklog } from '../test/helpers/engine-backlog.js';
import { withEnv } from '../test/helpers/env.js';
import { git } from '../test/helpers/git.js';
import { replayEnv } from '../test/helpers/replay.js';
import { sendUsr2 } from '../test/helpers/sigusr2.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { recordTimers } from '../test/helpers/timers.js';
import { utopText } from '../test/helpers/utop-pattern.js';
import { waitUntil } from '../test/helpers/wait-until.js';
import { assertWoke } from '../test/helpers/woke.js';
import { BURST_MS, waitForWake } from './wake.js';

/** Write the replay script `path` with the top-level `capacity` text `capacity`: the one writer of a script. */
const writeCapacity = (/** @type {string} */ path, /** @type {string} */ capacity) =>
  writeFileSync(path, `capacity: ${capacity}\nentries: []\n`);

/** A new replay script with the top-level `capacity` text `capacity`. */
function capacityScript(/** @type {string} */ capacity) {
  const path = join(mkTempDir('bl-wake-script-'), 'script.yaml');
  writeCapacity(path, capacity);
  return path;
}

/**
 * The `capacity` text of a profile with no capacity that resets at `at`, in ms since the epoch, or
 * that gives no reset (`resets_at: null`) when `at` is null.
 * @param {number | null} at
 */
const noCapacity = (at) =>
  `{ available: false, resets_at: ${at === null ? 'null' : `'${new Date(at).toISOString()}'`} }`;

/** The ISO time `ms` from now. */
const inMs = (/** @type {number} */ ms) => new Date(Date.now() + ms).toISOString();

/**
 * The time from `resets` to the reset of `soon`, and to the reset of `later`, in ms. `soon` is
 * far longer than the start of a wait takes under full-suite load (a git call), and far shorter
 * than `later`: a recheck timer halfway to `later` is far after capacity queries under load too.
 */
const SOON_MS = 1000;
const LATER_MS = 60_000;

/**
 * A backlog whose agent profiles `soon`, `later` and `never` are replay profiles with no
 * capacity, and `free`, which has capacity. `never` gives `resets_at: null`. `soon` and `later`
 * reset `SOON_MS` and `LATER_MS` after the last call of `resets(ctx)`, which the test makes just
 * before its wait: a reset time taken before the backlog's setup can pass during that setup under
 * load. With `minutes`, the flow set's gate_recheck_minutes; with `more`, more lines of
 * config/agents.yaml.
 */
function backlog(minutes = 15, more = []) {
  const scripts = { soon: capacityScript('{}'), later: capacityScript('{}') };
  const profile = (/** @type {string} */ name, /** @type {string} */ script) =>
    `${name}: { adapter: replay, env: { REPLAY_SCRIPT: '${script}' } }`;
  const agents = [
    utopText('config/agents.yaml'),
    profile('soon', scripts.soon),
    profile('later', scripts.later),
    profile('never', capacityScript(noCapacity(null))),
    profile('free', capacityScript(`{ available: true, resets_at: '${inMs(100)}' }`)),
    ...more,
    '',
  ].join('\n');
  const ctx = engineBacklog({}, 'repos: {}\n', undefined, { 'config/agents.yaml': agents });
  const out = { ...ctx, flowSet: { ...ctx.flowSet, gateRecheckMinutes: minutes }, scripts };
  resets(out);
  return out;
}

/**
 * Set the resets of `soon` and `later` of `ctx` to `SOON_MS` and `LATER_MS` from now; give the
 * time of `soon`'s reset, in ms since the epoch.
 * @param {{ scripts: { soon: string, later: string } }} ctx
 */
function resets({ scripts }) {
  const soon = Date.now() + SOON_MS;
  writeCapacity(scripts.soon, noCapacity(soon));
  writeCapacity(scripts.later, noCapacity(Date.now() + LATER_MS));
  return soon;
}

/** The time of the timer (gate_recheck_minutes) of `ctx`, in ms. */
const timerMs = (/** @type {{ flowSet: { gateRecheckMinutes: number } }} */ ctx) =>
  ctx.flowSet.gateRecheckMinutes * 60_000;

const commit = (/** @type {{ backlogDir: string }} */ ctx) =>
  git(ctx.backlogDir, 'commit', '-q', '--allow-empty', '-m', 'a commit');

/** A failing plain entry, and a failing `has_capacity()` entry. */
const PLAIN = [{ entry: 'status == "merged"', text: 'status == "merged"' }];
const CAPACITY = [{ entry: { condition: 'has_capacity()', class: 'expected' }, text: 'has_capacity()' }];

/**
 * A recheck timer far longer than replay agent processes take to start under full-suite load
 * (6 s): a source that wins against it came well before the timer.
 */
const LONG_MINUTES = 0.1;

/** Drive `setTimeout` and `Date` by the test's mock clock, which starts at the real time. */
const mockClock = (/** @type {import('node:test').TestContext} */ t) =>
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });

/** The real timer functions, taken before a test puts `setTimeout` on its mock clock. */
const { setTimeout: realSetTimeout, clearTimeout: realClearTimeout } = globalThis;

/**
 * The source of `wake`, a wait on the mock clock. A timer that is due after the last tick never
 * fires, and the wait's watcher would keep the test file open: after 10 s of real time, SIGUSR2
 * ends the wait, and the test fails on the source `signal`.
 * @param {Promise<string>} wake
 */
async function limited(wake) {
  const limit = realSetTimeout(sendUsr2, 10_000);
  try {
    return await wake;
  } finally {
    realClearTimeout(limit);
  }
}

/**
 * Run `steps` while the wait `wake` runs, and give what they give. When a step throws, SIGUSR2
 * ends the wait before the error goes on: the wait's watcher, timers and listener then go, and the
 * test file can end.
 * @template T
 * @param {Promise<unknown>} wake
 * @param {() => Promise<T>} steps
 * @returns {Promise<T>}
 */
async function endingOnFailure(wake, steps) {
  try {
    return await steps();
  } catch (error) {
    // A listener of the test's own, so that a SIGUSR2 after the wait's end does not end the process.
    await new Promise((seen) => {
      process.once('SIGUSR2', seen);
      sendUsr2();
    });
    await wake.catch(() => {});
    throw error;
  }
}

/** The source that `wake` resolved with by the next turn of the event loop, or undefined. */
async function settled(/** @type {Promise<string>} */ wake) {
  /** @type {string | undefined} */
  let source;
  wake.then((s) => (source = s));
  await new Promise((done) => setImmediate(done));
  return source;
}

/** The listeners that a wake leaves: SIGUSR2's must be back to what it was. */
const usr2 = () => process.listenerCount('SIGUSR2');

// The one test of the default burst: BURST_MS has no parameter, so the test awaits the wake.
test('a burst of commits gives one wake, BURST_MS after the last commit', async (t) => {
  const ctx = backlog();
  const before = usr2();
  const timers = recordTimers(t);
  const bursts = () => timers.filter(({ ms }) => ms === BURST_MS);
  /** @type {string | undefined} */
  let source;
  const wake = waitForWake(ctx, { failing: PLAIN }).then((s) => (source = s));
  // Each commit comes after the watcher has set the burst timer for the commit before it, far less
  // than BURST_MS later: a wait that counted from the first change would wake before the last commit.
  let last = 0;
  await endingOnFailure(wake, async () => {
    for (let i = 0; i < 3; i++) {
      const seen = bursts().length;
      commit(ctx);
      last = Date.now();
      await waitUntil(() => (bursts().length > seen || source !== undefined ? true : undefined), 'the burst timer');
    }
  });
  assert.equal(await wake, 'reflog');
  assert.ok(Date.now() - last >= BURST_MS - 100, 'it waits for the burst to end');
  // Each change cancels the burst timer of the change before it: only the last one fires.
  assert.deepEqual(
    bursts().map(({ fired }) => fired),
    bursts().map((_, i, all) => i === all.length - 1),
    'only the burst timer of the last change wakes it',
  );
  assert.equal(usr2(), before, 'the SIGUSR2 listener is removed');
});

test('SIGUSR2 wakes it, and its listener is removed', async () => {
  const ctx = backlog();
  const before = usr2();
  const wake = waitForWake(ctx, { failing: PLAIN });
  sendUsr2();
  assertWoke(await wake, 'signal');
  assert.equal(usr2(), before);
});

test('a child promise that settles wakes it with child, and its watchers are removed', async () => {
  const ctx = backlog();
  for (const settle of /** @type {const} */ (['resolve', 'reject'])) {
    const before = usr2();
    /** @type {(value?: unknown) => void} */
    let end = () => {};
    const child = new Promise((resolve, reject) => (end = settle === 'resolve' ? resolve : reject));
    // waitForWake watches the child before its first await, so the child can end at once.
    const wake = waitForWake(ctx, { failing: [], child });
    end(new Error('ended'));
    assertWoke(await wake, 'child', settle);
    // The reflog watcher and the timer keep no handle open either: the test file ends.
    assert.equal(usr2(), before, `${settle}: the SIGUSR2 listener is removed`);
  }
});

test('open, checked after the watchers start, wakes it at once when it gives true', async () => {
  const ctx = backlog();
  const before = usr2();
  /** @type {number[]} the SIGUSR2 listeners when open runs */
  const seen = [];
  const open = async () => (seen.push(usr2()), true);
  assertWoke(await waitForWake(ctx, { failing: PLAIN, open }), 'recheck');
  assert.deepEqual(seen, [before + 1], 'the signal listener is on before open runs');
  assert.equal(usr2(), before);
});

test('a capacity reset that passes after the start of the wait, while the checks run, still wakes it at once', async () => {
  const ctx = backlog(LONG_MINUTES);
  const env = replayEnv(capacityScript('{ available: true }'));
  // open moves soon's reset to 1 ms ahead: after the start of the wait, and passed by the time the
  // capacity query after open ends (a child process).
  const open = async () => (writeCapacity(ctx.scripts.soon, noCapacity(Date.now() + 1)), false);
  const source = await withEnv(env, () => waitForWake(ctx, { failing: CAPACITY, agents: ['soon'], open }));
  assert.equal(source, 'capacity');
});

test('wake_capacity_becomes_available_after_open: a profile that gets capacity while open runs wakes it at once', async () => {
  const script = capacityScript(noCapacity(null));
  const base = backlog(15, [`switch: { adapter: replay, env: { REPLAY_SCRIPT: '${script}' } }`]);
  // The timer: LONG_MINUTES (6 s), which a capacity wake must come well before, or 60 ms, which wins.
  for (const [what, names, gets, minutes, expected] of /** @type {const} */ ([
    ['one profile', ['switch'], true, LONG_MINUTES, 'capacity'],
    ['a mixed list with another profile that has no capacity', ['never', 'switch'], true, LONG_MINUTES, 'capacity'],
    ['a profile that stays without capacity', ['switch'], false, 0.001, 'timer'],
    ['a profile that had capacity before open too', ['free'], false, 0.001, 'timer'],
  ])) {
    const ctx = { ...base, flowSet: { ...base.flowSet, gateRecheckMinutes: minutes } };
    writeCapacity(script, noCapacity(null));
    // open checks the gate, then the profile gets capacity, before open returns.
    const open = async () => {
      if (gets) writeCapacity(script, '{ available: true, resets_at: null }');
      return false;
    };
    const woke = await withEnv(replayEnv(script), () => waitForWake(ctx, { failing: CAPACITY, agents: names, open }));
    assertWoke(woke, expected, what);
  }
});

test('waitForWake_first_source_wins_during_recheck: a wake while open or the capacity calls run ends the wait', async () => {
  const script = capacityScript(noCapacity(null));
  const profile = `broken: { adapter: replay, env: { REPLAY_SCRIPT: '${script}' } }`;
  /** @type {unknown[]} */
  const unhandled = [];
  const onUnhandled = (/** @type {unknown} */ reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    for (const [what, minutes, cause, open, failing, expected] of /** @type {const} */ ([
      ['the timer while open runs', 0.001, () => {}, async () => false, PLAIN, 'timer'],
      ['SIGUSR2 while open runs', 15, () => sendUsr2(), async () => false, PLAIN, 'signal'],
      [
        'the timer while open runs, then open throws',
        0.001,
        () => {},
        async () => {
          throw new Error('the recheck fails');
        },
        PLAIN,
        'timer',
      ],
      [
        'the timer while open runs, then the capacity call after it fails',
        0.001,
        () => {},
        async () => (writeFileSync(script, 'not: [a script'), false),
        CAPACITY,
        'timer',
      ],
    ])) {
      writeCapacity(script, noCapacity(null));
      const ctx = backlog(minutes, [profile]);
      const before = usr2();
      // open runs only after the test has seen the wake, so the wake comes while open runs.
      /** @type {() => void} */
      let release = () => {};
      const gate = new Promise((/** @type {(value?: unknown) => void} */ done) => (release = done));
      /** @type {() => void} */
      let returned = () => {};
      const openEnded = new Promise((/** @type {(value?: unknown) => void} */ done) => (returned = done));
      const watched = async () => {
        try {
          await gate;
          return await open();
        } finally {
          returned();
        }
      };
      const wait = withEnv(replayEnv(script), () => waitForWake(ctx, { failing, agents: ['broken'], open: watched }));
      cause();
      // A wait that held its wake until open returned would never end: after the time limit the
      // test lets open return, so the wait can end, and the test fails.
      const limit = new AbortController();
      const late = sleep(10_000, undefined, { signal: limit.signal }).then(
        () => (release(), 'no wake while open ran'),
        () => undefined,
      );
      const source = await Promise.race([wait, late]);
      limit.abort();
      assert.equal(source, expected, what);
      assert.equal(usr2(), before, `${what}: the SIGUSR2 listener is removed`);
      // The check that still ran ends: open, then in the same turn the capacity call after it (a
      // synchronous child). Its error rejects nothing that nobody handles; Node reports an
      // unhandled rejection before the next turn of the event loop.
      release();
      await openEnded;
      await new Promise((done) => setImmediate(done));
      assert.deepEqual(unhandled, [], what);
    }
    // A check that fails before any wake fails the wait.
    const open = async () => {
      throw new Error('the recheck fails');
    };
    await assert.rejects(waitForWake(backlog(), { failing: PLAIN, open }), /the recheck fails/);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('gate_recheck_minutes wakes it with no commit and no signal', async (t) => {
  const ctx = backlog(0.005); // 300 ms
  mockClock(t);
  const wake = waitForWake(ctx, { failing: PLAIN });
  t.mock.timers.tick(299);
  assert.equal(await settled(wake), undefined, 'no wake before the timer');
  t.mock.timers.tick(1);
  assert.equal(await limited(wake), 'timer');
});

test('wake_timer_since: the timer is due gate_recheck_minutes after since, and at once when that time has passed', async (t) => {
  const ctx = backlog(1);
  mockClock(t);
  // A since that the wait used up before it started: the timer wakes it at once.
  const used = waitForWake(ctx, { failing: PLAIN, since: Date.now() - timerMs(ctx) - 1000 });
  t.mock.timers.tick(0);
  assert.equal(await limited(used), 'timer');
  // A since that is partly used up: the timer wakes it at the rest of the time, not a whole one.
  const partly = waitForWake(ctx, { failing: PLAIN, since: Date.now() - timerMs(ctx) + 1000 });
  t.mock.timers.tick(999);
  assert.equal(await settled(partly), undefined, 'no wake before the rest of the time');
  t.mock.timers.tick(1);
  assert.equal(await limited(partly), 'timer');
});

test("a failing has_capacity() entry wakes it at the earliest resets_at of the box's profiles with no capacity", async (t) => {
  const ctx = backlog();
  const env = replayEnv(capacityScript('{ available: true }'));
  mockClock(t);
  const wake = (/** @type {any} */ failing, /** @type {string[]} */ agents, /** @type {number} */ minutes) =>
    withEnv(env, () =>
      waitForWake({ ...ctx, flowSet: { ...ctx.flowSet, gateRecheckMinutes: minutes } }, { failing, agents }),
    );
  // free has capacity, so its reset counts for nothing; never gives no reset; soon is the earliest,
  // and later (60 s) is the next. The timer (30 s) comes between them. The capacity queries are
  // synchronous children, so the capacity timer is set by the next turn of the event loop.
  resets(ctx);
  const earliest = wake(CAPACITY, ['free', 'later', 'never', 'soon'], 0.5);
  assert.equal(await settled(earliest), undefined, 'no wake before the reset');
  t.mock.timers.tick(SOON_MS - 1);
  assert.equal(await settled(earliest), undefined, "no wake before soon's reset");
  t.mock.timers.tick(1);
  assert.equal(await limited(earliest), 'capacity');

  // resets_at: null adds no timer, and an entry with no has_capacity() call adds none either: the
  // timer (1.2 s) wins though soon resets 1 s from the start.
  for (const [failing, agents] of [
    [CAPACITY, ['never', 'free']],
    [PLAIN, ['soon']],
  ]) {
    resets(ctx);
    const w = wake(failing, agents, 0.02);
    await settled(w);
    t.mock.timers.tick(0.02 * 60_000);
    assert.equal(await limited(w), 'timer', agents.join(', '));
  }
});

test('waitForWake starts the capacity timer from the reset deadline after slow capacity queries', async (t) => {
  // Ten profiles, so the capacity queries take a part of the time to the reset that a timer started
  // after them would show. The test records the delay of each timer and checks when the capacity
  // timer is due; it does not wait for it. A mock clock would not show the time the queries take.
  const script = capacityScript('{ available: true }');
  const names = Array.from({ length: 10 }, (_, i) => `slow${i}`);
  const agents = [
    utopText('config/agents.yaml'),
    ...names.map((name) => `${name}: { adapter: replay, env: { REPLAY_SCRIPT: '${script}' } }`),
    '',
  ].join('\n');
  const base = engineBacklog({}, 'repos: {}\n', undefined, { 'config/agents.yaml': agents });
  const now = Date.now();
  const deadline = now + 3_600_000;
  writeCapacity(script, noCapacity(deadline));
  // The recheck timer is due after the reset, so the wait sets a capacity timer.
  const ctx = { ...base, flowSet: { ...base.flowSet, gateRecheckMinutes: 61 } };
  const timers = recordTimers(t);
  const wait = withEnv(replayEnv(script), () => waitForWake(ctx, { failing: CAPACITY, agents: names, since: now }));
  // The recheck timer, then the capacity timer.
  await endingOnFailure(wait, () => waitUntil(() => (timers.length >= 2 ? true : undefined), 'the capacity timer'));
  sendUsr2();
  assert.equal(await wait, 'signal');
  const off = timers[1].due - deadline;
  assert.ok(Math.abs(off) < 20, `the capacity timer is due ${off} ms after the reset`);
});
