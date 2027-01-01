// waitForWake: the reflog, SIGUSR2, the timer and the capacity reset, each removed
// before it resolves.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'fs';
import { join } from 'path';
import { engineBacklog } from '../test/helpers/engine-backlog.js';
import { withEnv } from '../test/helpers/env.js';
import { git } from '../test/helpers/git.js';
import { replayEnv } from '../test/helpers/replay.js';
import { sendUsr2 } from '../test/helpers/sigusr2.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { utopText } from '../test/helpers/utop-pattern.js';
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

/** Wait for a wake, and give its source and the time it took, in ms. */
async function timed(/** @type {Promise<string>} */ wake) {
  const start = Date.now();
  const source = await wake;
  return { source, ms: Date.now() - start };
}

/** The listeners that a wake leaves: SIGUSR2's must be back to what it was. */
const usr2 = () => process.listenerCount('SIGUSR2');

test('a burst of commits gives one wake, BURST_MS after the last commit', async () => {
  const ctx = backlog();
  const before = usr2();
  /** @type {string[]} */
  const sources = [];
  const wake = waitForWake(ctx, { failing: PLAIN }).then((source) => (sources.push(source), source));
  // The time of the last commit, taken when it returns: the 100 ms sleeps after it are no part of the burst.
  let last = 0;
  for (let i = 0; i < 3; i++) {
    commit(ctx);
    last = Date.now();
    await new Promise((done) => setTimeout(done, 100));
  }
  assert.equal(await wake, 'reflog');
  assert.ok(Date.now() - last >= BURST_MS - 100, 'it waits for the burst to end');
  // A commit after the wake reaches no watcher of the first wait.
  commit(ctx);
  await new Promise((done) => setTimeout(done, BURST_MS + 200));
  assert.deepEqual(sources, ['reflog']);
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
    const wake = waitForWake(ctx, { failing: [], child });
    setTimeout(() => end(new Error('ended')), 50);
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

test('a capacity reset that passes while open runs still wakes it at once', async () => {
  const ctx = backlog(LONG_MINUTES);
  const env = replayEnv(capacityScript('{ available: true }'));
  const soon = resets(ctx);
  // open returns only after soon's reset has passed.
  const open = async () => (await new Promise((done) => setTimeout(done, soon - Date.now() + 100)), false);
  const source = await withEnv(env, () => waitForWake(ctx, { failing: CAPACITY, agents: ['soon'], open }));
  assert.equal(source, 'capacity');
});

test('wake_capacity_becomes_available_after_open: a profile that gets capacity while open runs wakes it at once', async () => {
  const script = capacityScript(noCapacity(null));
  const base = backlog(15, [`switch: { adapter: replay, env: { REPLAY_SCRIPT: '${script}' } }`]);
  // The timer: LONG_MINUTES (6 s), which a capacity wake must come well before, or 600 ms, which wins.
  for (const [what, names, gets, minutes, expected] of /** @type {const} */ ([
    ['one profile', ['switch'], true, LONG_MINUTES, 'capacity'],
    ['a mixed list with another profile that has no capacity', ['never', 'switch'], true, LONG_MINUTES, 'capacity'],
    ['a profile that stays without capacity', ['switch'], false, 0.01, 'timer'],
    ['a profile that had capacity before open too', ['free'], false, 0.01, 'timer'],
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
  const sleep = (/** @type {number} */ ms) => new Promise((done) => setTimeout(done, ms));
  const script = capacityScript(noCapacity(null));
  const profile = `broken: { adapter: replay, env: { REPLAY_SCRIPT: '${script}' } }`;
  /** @type {unknown[]} */
  const unhandled = [];
  const onUnhandled = (/** @type {unknown} */ reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    for (const [what, minutes, cause, open, failing, expected] of /** @type {const} */ ([
      ['the timer while open runs', 0.001, () => {}, async () => (await sleep(350), false), PLAIN, 'timer'],
      ['SIGUSR2 while open runs', 15, () => sendUsr2(), async () => (await sleep(350), false), PLAIN, 'signal'],
      [
        'the timer while open runs, then open throws',
        0.001,
        () => {},
        async () => {
          await sleep(350);
          throw new Error('the recheck fails');
        },
        PLAIN,
        'timer',
      ],
      [
        'the timer while open runs, then the capacity call after it fails',
        0.001,
        () => {},
        async () => (await sleep(350), writeFileSync(script, 'not: [a script'), false),
        CAPACITY,
        'timer',
      ],
    ])) {
      writeCapacity(script, noCapacity(null));
      const ctx = backlog(minutes, [profile]);
      const before = usr2();
      // The wake comes before open returns: an order, not a time, so a slow capacity call before
      // open (an agent process start under load) cannot fail it.
      let returned = false;
      const watched = async () => {
        try {
          return await open();
        } finally {
          returned = true;
        }
      };
      const wait = withEnv(replayEnv(script), () =>
        waitForWake(ctx, { failing, agents: ['broken'], open: watched }).then((source) => ({
          source,
          during: !returned,
        })),
      );
      cause();
      const { source, during } = await wait;
      assert.equal(source, expected, what);
      assert.ok(during, `${what}: the wait ended only after open returned`);
      assert.equal(usr2(), before, `${what}: the SIGUSR2 listener is removed`);
      // The check that still ran ends; its error rejects nothing that nobody handles.
      await sleep(600);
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

test('gate_recheck_minutes wakes it with no commit and no signal', async () => {
  const ctx = backlog(0.005); // 300 ms
  const { source, ms } = await timed(waitForWake(ctx, { failing: PLAIN }));
  assert.equal(source, 'timer');
  assert.ok(ms >= 250, `woke after ${ms} ms`);
});

// The timer is 1 minute, and the test's timeout is far below it: a wait that counted the whole
// minute from its own start, not from since, ends the test at its timeout.
test(
  'wake_timer_since: the timer is due gate_recheck_minutes after since, and at once when that time has passed',
  { timeout: 20_000 },
  async () => {
    const ctx = backlog(1);
    // A since that the wait used up before it started: the timer wakes it at once.
    assert.equal(await waitForWake(ctx, { failing: PLAIN, since: Date.now() - timerMs(ctx) - 1000 }), 'timer');
    // A since that is partly used up: the timer wakes it at the rest of the time, not a whole one.
    const partly = await timed(waitForWake(ctx, { failing: PLAIN, since: Date.now() - timerMs(ctx) + 1000 }));
    assert.equal(partly.source, 'timer');
    assert.ok(partly.ms >= 900, `woke after ${partly.ms} ms`);
    // With no since, the timer counts from the start of the wait (run_children).
    const none = await timed(waitForWake(backlog(0.005), { failing: PLAIN })); // 300 ms
    assert.equal(none.source, 'timer');
    assert.ok(none.ms >= 250, `woke after ${none.ms} ms`);
  },
);

test("a failing has_capacity() entry wakes it at the earliest resets_at of the box's profiles with no capacity", async () => {
  const ctx = backlog();
  const env = replayEnv(capacityScript('{ available: true }'));
  const wake = (/** @type {any} */ failing, /** @type {string[]} */ agents, minutes = 15) =>
    withEnv(env, () =>
      waitForWake({ ...ctx, flowSet: { ...ctx.flowSet, gateRecheckMinutes: minutes } }, { failing, agents }),
    );
  // free has capacity, so its reset counts for nothing; never gives no reset; soon is the earliest,
  // and later (60 s) is the next. The timer (30 s) comes between them: a wake for later loses to it.
  resets(ctx);
  assert.equal(await wake(CAPACITY, ['free', 'later', 'never', 'soon'], 0.5), 'capacity');

  // resets_at: null adds no timer, and an entry with no has_capacity() call adds none either.
  for (const [failing, agents] of [
    [CAPACITY, ['never', 'free']],
    [PLAIN, ['soon']],
  ]) {
    assert.equal(await wake(failing, agents, 0.02), 'timer', agents.join(', '));
  }
});

test('waitForWake starts the capacity timer from the reset deadline after slow capacity queries', async () => {
  // Ten profiles, so the capacity queries take a part of the time to the reset that a timer started
  // after them would show. The reset is far enough away that the queries end before it under load.
  const script = capacityScript('{ available: true }');
  const names = Array.from({ length: 10 }, (_, i) => `slow${i}`);
  const agents = [
    utopText('config/agents.yaml'),
    ...names.map((name) => `${name}: { adapter: replay, env: { REPLAY_SCRIPT: '${script}' } }`),
    '',
  ].join('\n');
  const base = engineBacklog({}, 'repos: {}\n', undefined, { 'config/agents.yaml': agents });
  const now = Date.now();
  const deadline = now + 5000;
  writeCapacity(script, noCapacity(deadline));
  // The recheck timer is due 100 ms after the reset, less than ten capacity queries take: a
  // capacity timer started after the queries with the whole 5 s loses to it.
  const ctx = { ...base, flowSet: { ...base.flowSet, gateRecheckMinutes: 5100 / 60_000 } };
  const source = await withEnv(replayEnv(script), () =>
    waitForWake(ctx, { failing: CAPACITY, agents: names, since: now }),
  );
  const late = Date.now() - deadline;
  assert.equal(source, 'capacity');
  assert.ok(late >= -50, `woke ${late} ms after the reset`);
});
