// waitForWake (F-152 D3): the reflog, SIGUSR2, the timer and the capacity reset, each removed
// before it resolves.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'fs';
import { join } from 'path';
import { fixtureText } from '../test/helpers/config-fixture.js';
import { engineBacklog } from '../test/helpers/engine-backlog.js';
import { withEnv } from '../test/helpers/env.js';
import { git } from '../test/helpers/git.js';
import { replayEnv } from '../test/helpers/replay.js';
import { sendUsr2 } from '../test/helpers/sigusr2.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { BURST_MS, waitForWake } from './wake.js';

/** A replay script with the top-level `capacity` text `capacity`. */
function capacityScript(/** @type {string} */ capacity) {
  const path = join(mkTempDir('bl-wake-script-'), 'script.yaml');
  writeFileSync(path, `capacity: ${capacity}\nentries: []\n`);
  return path;
}

/** The ISO time `ms` from now. */
const inMs = (/** @type {number} */ ms) => new Date(Date.now() + ms).toISOString();

/**
 * A backlog whose agent profiles `soon`, `later` and `never` are replay profiles with no
 * capacity: `soon` resets in 300 ms, `later` in 5 s, and `never` gives `resets_at: null`; and
 * `free`, which has capacity. With `minutes`, the flow set's gate_recheck_minutes; with
 * `more`, more lines of config/agents.yaml.
 */
function backlog(minutes = 15, more = []) {
  const profile = (/** @type {string} */ name, /** @type {string} */ capacity) =>
    `${name}: { adapter: replay, env: { REPLAY_SCRIPT: '${capacityScript(capacity)}' } }`;
  const agents = [
    fixtureText('agents.yaml'),
    profile('soon', `{ available: false, resets_at: '${inMs(300)}' }`),
    profile('later', `{ available: false, resets_at: '${inMs(5000)}' }`),
    profile('never', '{ available: false, resets_at: null }'),
    profile('free', `{ available: true, resets_at: '${inMs(100)}' }`),
    ...more,
    '',
  ].join('\n');
  const ctx = engineBacklog({}, 'repos: {}\n', undefined, { 'config/agents.yaml': agents });
  return { ...ctx, flowSet: { ...ctx.flowSet, gateRecheckMinutes: minutes } };
}

const commit = (/** @type {{ backlogDir: string }} */ ctx) =>
  git(ctx.backlogDir, 'commit', '-q', '--allow-empty', '-m', 'a commit');

/** A failing plain entry, and a failing `has_capacity()` entry. */
const PLAIN = [{ entry: 'status == "merged"', text: 'status == "merged"' }];
const CAPACITY = [{ entry: { condition: 'has_capacity()', class: 'expected' }, text: 'has_capacity()' }];

/**
 * A recheck timer far longer than replay agent processes take to start under full-suite load
 * (6 s), and the bound of a wake at once: half of it. A wake at once and a wake by the timer are
 * then seconds apart (S-1841).
 */
const LONG_MINUTES = 0.1;
const AT_ONCE_MS = 3000;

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
  const wake = timed(waitForWake(ctx, { failing: PLAIN }));
  sendUsr2();
  const { source, ms } = await wake;
  assert.equal(source, 'signal');
  assert.ok(ms < AT_ONCE_MS, `woke after ${ms} ms`);
  assert.equal(usr2(), before);
});

test('a child promise that settles wakes it with child, and its watchers are removed', async () => {
  const ctx = backlog();
  for (const settle of /** @type {const} */ (['resolve', 'reject'])) {
    const before = usr2();
    /** @type {(value?: unknown) => void} */
    let end = () => {};
    const child = new Promise((resolve, reject) => (end = settle === 'resolve' ? resolve : reject));
    const wake = timed(waitForWake(ctx, { failing: [], child }));
    setTimeout(() => end(new Error('ended')), 50);
    const { source, ms } = await wake;
    assert.equal(source, 'child', settle);
    assert.ok(ms < AT_ONCE_MS, `${settle}: woke after ${ms} ms`);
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
  const { source, ms } = await timed(waitForWake(ctx, { failing: PLAIN, open }));
  assert.equal(source, 'recheck');
  assert.ok(ms < AT_ONCE_MS, `woke after ${ms} ms`);
  assert.deepEqual(seen, [before + 1], 'the signal listener is on before open runs');
  assert.equal(usr2(), before);
});

test('a capacity reset that passes while open runs still wakes it at once', async () => {
  const ctx = backlog(LONG_MINUTES);
  // soon resets 300 ms after backlog(); open takes longer than that.
  const open = async () => (await new Promise((done) => setTimeout(done, 600)), false);
  const env = replayEnv(capacityScript('{ available: true }'));
  const { source, ms } = await withEnv(env, () =>
    timed(waitForWake(ctx, { failing: CAPACITY, agents: ['soon'], open })),
  );
  assert.equal(source, 'capacity');
  assert.ok(ms < AT_ONCE_MS, `woke after ${ms} ms`);
});

test('wake_capacity_becomes_available_after_open: a profile that gets capacity while open runs wakes it at once', async () => {
  const NONE = 'capacity: { available: false, resets_at: null }\nentries: []\n';
  const script = capacityScript('{ available: false, resets_at: null }');
  const ctx = backlog(undefined, [`switch: { adapter: replay, env: { REPLAY_SCRIPT: '${script}' } }`]);
  // A case that expects the timer takes a short one (600 ms), so it does not wait LONG_MINUTES.
  const timerOf = (/** @type {string} */ expected) => (expected === 'timer' ? 0.01 : LONG_MINUTES);
  for (const [what, names, gets, expected] of /** @type {const} */ ([
    ['one profile', ['switch'], true, 'capacity'],
    ['a mixed list with another profile that has no capacity', ['never', 'switch'], true, 'capacity'],
    ['a profile that stays without capacity', ['switch'], false, 'timer'],
    ['a profile that had capacity before open too', ['free'], false, 'timer'],
  ])) {
    writeFileSync(script, NONE);
    // open checks the gate, then the profile gets capacity, before open returns.
    const open = async () => {
      if (gets) writeFileSync(script, NONE.replace('available: false', 'available: true'));
      return false;
    };
    const { source, ms } = await withEnv(replayEnv(script), () =>
      timed(
        waitForWake(
          { ...ctx, flowSet: { ...ctx.flowSet, gateRecheckMinutes: timerOf(expected) } },
          { failing: CAPACITY, agents: names, open },
        ),
      ),
    );
    assert.equal(source, expected, what);
    if (expected === 'capacity') assert.ok(ms < AT_ONCE_MS, `${what}: woke after ${ms} ms`);
  }
});

test('waitForWake_first_source_wins_during_recheck: a wake while open or the capacity calls run ends the wait', async () => {
  const sleep = (/** @type {number} */ ms) => new Promise((done) => setTimeout(done, ms));
  const script = capacityScript('{ available: false, resets_at: null }');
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
      writeFileSync(script, 'capacity: { available: false, resets_at: null }\nentries: []\n');
      const ctx = backlog(minutes, [profile]);
      const before = usr2();
      // The wake comes before open returns: an order, not a time, so a slow capacity call before
      // open (an agent process start under load) cannot fail it (S-1841).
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

test("a failing has_capacity() entry wakes it at the earliest resets_at of the box's profiles with no capacity", async () => {
  const ctx = backlog();
  const env = replayEnv(capacityScript('{ available: true }'));
  const wake = (/** @type {any} */ failing, /** @type {string[]} */ agents, minutes = 15) =>
    withEnv(env, () =>
      timed(waitForWake({ ...ctx, flowSet: { ...ctx.flowSet, gateRecheckMinutes: minutes } }, { failing, agents })),
    );
  // free has capacity, so its reset counts for nothing; never gives no reset; soon is the earliest,
  // and later (5 s) is the next.
  const { source, ms } = await wake(CAPACITY, ['free', 'later', 'never', 'soon']);
  assert.equal(source, 'capacity');
  assert.ok(ms < AT_ONCE_MS, `woke after ${ms} ms`);

  // resets_at: null adds no timer, and an entry with no has_capacity() call adds none either.
  for (const [failing, agents] of [
    [CAPACITY, ['never', 'free']],
    [PLAIN, ['soon']],
  ]) {
    assert.equal((await wake(failing, agents, 0.02)).source, 'timer', agents.join(', '));
  }
});

test('waitForWake starts the capacity timer from the reset deadline after slow capacity queries', async () => {
  // Ten profiles, so the capacity queries take a part of the time to the reset that a timer started
  // after them would show. The reset is far enough away that the queries end before it under load.
  const script = capacityScript('{ available: true }');
  const names = Array.from({ length: 10 }, (_, i) => `slow${i}`);
  const agents = [
    fixtureText('agents.yaml'),
    ...names.map((name) => `${name}: { adapter: replay, env: { REPLAY_SCRIPT: '${script}' } }`),
    '',
  ].join('\n');
  const ctx = engineBacklog({}, 'repos: {}\n', undefined, { 'config/agents.yaml': agents });
  const deadline = Date.now() + 5000;
  writeFileSync(
    script,
    `capacity: { available: false, resets_at: '${new Date(deadline).toISOString()}' }\nentries: []\n`,
  );
  const source = await withEnv(replayEnv(script), () => waitForWake(ctx, { failing: CAPACITY, agents: names }));
  const late = Date.now() - deadline;
  assert.equal(source, 'capacity');
  assert.ok(late >= -50 && late < 500, `woke ${late} ms after the reset`);
});
