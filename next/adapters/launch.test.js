/**
 * The shared launch of `next/adapters/launch.js` (F-154 D4), against a fake
 * program on the `PATH` that records its environment and writes a result.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, openSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { delimiter, join } from 'path';
import { withEnv } from '../test/helpers/env.js';
import { recording } from '../test/helpers/recording.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { agentEnv, launchOf, notStarted, runSession, startWith } from './launch.js';

const NAME = 'fake-agent';

/**
 * A fake program that writes its environment to `$FAKE_ENV_OUT`, `{"ok":true}` to its first
 * argument, and `printed` to stdout.
 */
const FAKE = '#!/bin/sh\nenv > "$FAKE_ENV_OUT"\nprintf \'{"ok":true}\' > "$1"\nprintf printed\n';

/** A directory with the fake program, a working directory, and an AgentRun of it. */
function setup(extra = {}) {
  const dir = mkTempDir('bl-launch-');
  const bin = mkTempDir('bl-launch-bin-', dir);
  const program = join(bin, NAME);
  writeFileSync(program, FAKE, { mode: 0o755 });
  const envOut = join(dir, 'env.txt');
  /** @type {(string|null)[]} */
  const ids = [];
  const run = {
    profile: { adapter: /** @type {const} */ ('claude'), env: { PATH: `${bin}${delimiter}${process.env.PATH}` } },
    prompt: 'p',
    mode: /** @type {const} */ ('headless'),
    schemaPath: join(dir, 'schema.json'),
    resultPath: join(dir, 'result.json'),
    cwd: dir,
    backlogDir: join(dir, 'backlog'),
    session: null,
    unit: 'T-launch',
    onSession: async (/** @type {string|null} */ id) => {
      ids.push(id);
    },
    ...extra,
  };
  return { dir, program, envOut, ids, run };
}

/** The `KEY=value` lines of `path` as an object. */
const envOf = (/** @type {string} */ path) =>
  Object.fromEntries(
    readFileSync(path, 'utf8')
      .split('\n')
      .filter((line) => line.includes('='))
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );

test("a session's child gets the agent environment, under the adapter's env and the profile's", async () => {
  const s = setup();
  s.run.profile.env = { ...s.run.profile.env, FAKE_ENV_OUT: s.envOut, LAYER_A: 'profile' };
  await withEnv({ LAYER_A: 'process', LAYER_B: 'process', LAYER_C: 'process', BL_HEADLESS: undefined }, async () => {
    const launch = launchOf(NAME, s.run);
    assert.ok(!('why' in launch));
    const session = await runSession(NAME, s.run, launch, {
      args: [s.run.resultPath],
      env: { LAYER_A: 'adapter', LAYER_B: 'adapter' },
    });
    assert.equal(session.launched, true);
    assert.deepEqual(session.ended, {
      result: { ok: true },
      error: null,
      usage: { input: 0, output: 0, cache_creation: 0, cache_read: 0 },
    });
    const env = envOf(s.envOut);
    assert.equal(env.BL_TAB_TITLE, '');
    assert.equal(env.BL_BACKLOG_DIR, s.run.backlogDir);
    assert.equal(env.BL_HEADLESS, '1');
    assert.equal(env.LAYER_A, 'profile', "the profile's env wins over the adapter's");
    assert.equal(env.LAYER_B, 'adapter', "the adapter's env wins over process.env");
    assert.equal(env.LAYER_C, 'process');
  });
});

test("a session given a stdout file writes its stdout there; without one, the child's stdout is kept", async () => {
  const s = setup();
  s.run.profile.env = { ...s.run.profile.env, FAKE_ENV_OUT: s.envOut };
  const file = join(s.dir, 'events.jsonl');
  const stdout = openSync(file, 'w');
  try {
    const launch = /** @type {import('./launch.js').Launch} */ (launchOf(NAME, s.run));
    const session = await runSession(NAME, s.run, launch, { args: [s.run.resultPath], stdout });
    assert.equal(session.launched, true);
    assert.equal(session.ended.error, null);
  } finally {
    closeSync(stdout);
  }
  assert.equal(readFileSync(file, 'utf8'), 'printed');
  const launch = /** @type {import('./launch.js').Launch} */ (launchOf(NAME, s.run));
  const kept = await runSession(NAME, s.run, launch, { args: [s.run.resultPath] });
  assert.equal(kept.launched && String(kept.child.stdout), 'printed');
});

test('the history records no agent session (F-175 D3)', async () => {
  const s = setup();
  s.run.profile.env = { ...s.run.profile.env, FAKE_ENV_OUT: s.envOut };
  const launch = /** @type {import('./launch.js').Launch} */ (launchOf(NAME, s.run));
  const { result, lines } = await recording(() => runSession(NAME, s.run, launch, { args: [s.run.resultPath] }));
  assert.equal(result.launched, true);
  // A scope's `systemctl stop` may be recorded; the session's own child is not.
  assert.deepEqual(
    lines.filter((l) => l.argv.includes(s.program)),
    [],
  );
});

test('a session with no result path reads no result: exit 0 gives no result and no error, another exit its error', async () => {
  const s = setup({ resultPath: null });
  s.run.profile.env = { ...s.run.profile.env, FAKE_ENV_OUT: s.envOut };
  const launch = /** @type {import('./launch.js').Launch} */ (launchOf(NAME, s.run));
  const ok = await runSession(NAME, s.run, launch, { args: [join(s.dir, 'ignored.json')] });
  assert.deepEqual(ok.ended, {
    result: null,
    error: null,
    usage: { input: 0, output: 0, cache_creation: 0, cache_read: 0 },
  });
  writeFileSync(s.program, '#!/bin/sh\necho broke >&2\nexit 3\n', { mode: 0o755 });
  const failed = await runSession(NAME, s.run, launch, { args: [] });
  assert.equal(failed.ended.error, 'fake-agent exited 3: broke');
});

for (const mode of /** @type {const} */ (['headless', 'interactive'])) {
  test(`a ${mode} session that writes no result file: exit 0 and exit 3 (S-2136)`, async () => {
    const s = setup({ mode });
    const launch = { program: s.program, tty: null };
    writeFileSync(s.program, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const ok = await runSession(NAME, s.run, launch, { args: [] });
    if (mode === 'interactive') assert.deepEqual(ok.ended, { result: null, error: null, usage: ok.ended.usage });
    else {
      assert.equal(ok.ended.result, null);
      assert.match(/** @type {string} */ (ok.ended.error), /^could not read the result .*result\.json: ENOENT/);
    }
    writeFileSync(s.program, '#!/bin/sh\necho broke >&2\nexit 3\n', { mode: 0o755 });
    const failed = await runSession(NAME, s.run, launch, { args: [] });
    assert.equal(failed.ended.error, 'fake-agent exited 3: broke');
  });

  test(`a ${mode} session whose result file holds null gives an error that says so`, async () => {
    const s = setup({ mode });
    writeFileSync(s.program, '#!/bin/sh\nprintf null > "$1"\n', { mode: 0o755 });
    const ended = (await runSession(NAME, s.run, { program: s.program, tty: null }, { args: [s.run.resultPath] }))
      .ended;
    assert.equal(ended.result, null);
    assert.equal(ended.error, `the result ${s.run.resultPath} holds null`);
  });
}

test("launchOf opens the run's terminal in interactive mode, and names it when it cannot", () => {
  const s = setup({ mode: 'interactive' });
  const tty = join(s.dir, 'tty');
  writeFileSync(tty, '');
  const launch = launchOf(NAME, { ...s.run, tty });
  assert.ok(!('why' in launch) && launch.tty !== null);
  closeSync(/** @type {number} */ (launch.tty));
  const gone = join(s.dir, 'no-tty');
  assert.match(
    /** @type {{ why: string }} */ (launchOf(NAME, { ...s.run, tty: gone })).why,
    /^cannot open \S+\/no-tty: ENOENT/,
  );
});

test('agentEnv gives BL_HEADLESS=1 in headless mode only, and BL_ITEM and BL_BOX in a session with an item', () => {
  const { run } = setup();
  const env = { BL_TAB_TITLE: '', BL_BACKLOG_DIR: run.backlogDir, BL_ITEM: undefined, BL_BOX: undefined };
  assert.deepEqual(agentEnv(run), { ...env, BL_HEADLESS: '1' });
  assert.deepEqual(agentEnv({ ...run, mode: 'interactive' }), { ...env, BL_HEADLESS: undefined });
  const works = { ...run, item: 'F-1', box: 'deliver/fix' };
  assert.deepEqual(agentEnv(works), { ...env, BL_HEADLESS: '1', BL_ITEM: 'F-1', BL_BOX: 'deliver/fix' });
});

// A session of one item can start bl, and that bl a session with no item (`bl agent`). A profile's
// env does not change the two variables that name the session.
for (const [what, works, expected] of /** @type {const} */ ([
  ['a session with no item has neither', { item: null, box: null }, [undefined, undefined]],
  ['a session with an item has its own', { item: 'S-2', box: 'implement' }, ['S-2', 'implement']],
])) {
  test(`with an inherited BL_ITEM and BL_BOX, and a profile that sets them, ${what}`, async () => {
    const s = setup({ mode: 'headless' });
    s.run.profile.env = { ...s.run.profile.env, FAKE_ENV_OUT: s.envOut, BL_ITEM: 'S-1', BL_BOX: 'deliver/fix' };
    await withEnv({ BL_ITEM: 'F-1', BL_BOX: 'refine' }, async () => {
      const run = { ...s.run, ...works };
      await runSession(NAME, run, { program: s.program, tty: null }, { args: [s.run.resultPath] });
    });
    const { BL_ITEM, BL_BOX } = envOf(s.envOut);
    assert.deepEqual([BL_ITEM, BL_BOX], expected);
  });
}

// Every adapter (claude, codex, local, replay) builds its child's environment in runSession.
for (const [mode, expected] of /** @type {const} */ ([
  ['interactive', undefined],
  ['headless', '1'],
])) {
  test(`interactiveSessionDropsInheritedHeadless: a ${mode} session under BL_HEADLESS=1 gives ${expected}`, async () => {
    const s = setup({ mode });
    s.run.profile.env = { ...s.run.profile.env, FAKE_ENV_OUT: s.envOut };
    await withEnv({ BL_HEADLESS: '1' }, async () => {
      const session = await runSession(NAME, s.run, { program: s.program, tty: null }, { args: [s.run.resultPath] });
      assert.equal(session.launched, true);
    });
    assert.equal(envOf(s.envOut).BL_HEADLESS, expected);
  });
}

test('launchOf names a program that is not on the PATH, and a working directory that does not exist', () => {
  const s = setup();
  assert.deepEqual(launchOf('no-such-agent', s.run), { why: 'no-such-agent is not on the PATH' });
  const gone = join(s.dir, 'gone');
  assert.deepEqual(launchOf(NAME, { ...s.run, cwd: gone }), { why: `the working directory ${gone} does not exist` });
});

test('a spawn that fails after onSession(id) calls onSession(null)', async () => {
  const s = setup();
  // A PATH of the fake alone holds no systemd-run, so a process scope cannot spawn its launcher
  // either; without scopes, the program itself goes away between the check and the spawn.
  s.run.profile.env = { PATH: join(s.program, '..'), FAKE_ENV_OUT: s.envOut };
  const launch = launchOf(NAME, s.run);
  assert.ok(!('why' in launch));
  const run = {
    ...s.run,
    onSession: async (/** @type {string|null} */ id) => {
      s.ids.push(id);
      if (id !== null) rmSync(s.program);
    },
  };
  const session = await startWith(run, launch, 'id-1', () => runSession(NAME, run, launch, { args: [run.resultPath] }));
  assert.equal(session.launched, false);
  assert.match(String(session.ended.error), /^fake-agent could not start: /);
  assert.deepEqual(s.ids, ['id-1', null]);
});

// [case, what launchSession does, whether onSession(id) and onSession(null) fail, the stored id, the rejection]
const START_CASES = [
  ['launched', 'launch', [false, false], 'id-1', null],
  ['spawn failed, rollback', 'not-launched', [false, false], null, null],
  ['launch rejected: the id stays', 'reject', [false, false], 'id-1', /^launch failed$/],
  ['initial record failed', 'launch', [true, false], null, /^record failed$/],
  [
    'spawn failed, rollback failed',
    'not-launched',
    [false, true],
    'id-1',
    /^the session id-1 did not start, and its id/,
  ],
  ['launch rejected, a drop would fail: no drop is tried', 'reject', [false, true], 'id-1', /^launch failed$/],
];

for (const [name, launches, [recordFails, dropFails], stored, rejection] of START_CASES) {
  test(`startWith_clears_id_after_launch_and_rollback_failures: ${name}`, async () => {
    const s = setup();
    /** @type {string|null} */
    let kept = null;
    const run = {
      ...s.run,
      onSession: async (/** @type {string|null} */ id) => {
        if (id !== null && recordFails) throw new Error('record failed');
        if (id === null && dropFails) throw new Error('rollback failed');
        kept = id;
      },
    };
    let calls = 0;
    const launchError = new Error('launch failed');
    const started = startWith(run, { program: s.program, tty: null }, 'id-1', async () => {
      calls++;
      if (launches === 'reject') throw launchError;
      return launches === 'launch'
        ? { launched: true, ended: notStarted(NAME, 'x'), child: /** @type {any} */ ({}) }
        : { launched: false, ended: notStarted(NAME, 'the spawn failed') };
    });
    if (rejection === null) assert.equal((await started).launched, launches === 'launch');
    else {
      const error = await started.then(
        () => assert.fail('startWith resolved'),
        (/** @type {Error} */ e) => e,
      );
      assert.match(error.message, rejection);
      // A rejected launch is thrown as it is.
      if (launches === 'reject') assert.equal(error, launchError);
    }
    assert.equal(kept, stored, 'the id that the next invocation would resume');
    assert.equal(calls, recordFails ? 0 : 1, 'a failed record launches nothing');
  });
}

// A failure after the child started keeps the id; only a failed spawn (`launched: false`) drops it.
for (const [name, after] of /** @type {const} */ ([
  ['the child ran, then the launch threw (a scope that cannot be stopped)', 'ran'],
  ['the launch threw with no session', 'threw'],
])) {
  test(`startWith_keeps_id_after_post_spawn_failure: ${name}`, async () => {
    const s = setup();
    s.run.profile.env = { ...s.run.profile.env, FAKE_ENV_OUT: s.envOut };
    const launch = /** @type {import('./launch.js').Launch} */ (launchOf(NAME, s.run));
    const failure = new Error('could not stop what fake-agent left in x.scope');
    await assert.rejects(
      startWith(s.run, launch, 'id-1', async () => {
        if (after === 'ran') {
          const session = await runSession(NAME, s.run, launch, { args: [s.run.resultPath] });
          assert.equal(session.launched, true);
        }
        throw failure;
      }),
      (e) => e === failure,
    );
    assert.deepEqual(s.ids, ['id-1'], 'onSession(null) is never called');
  });
}

test('a session that launches keeps its id, and one whose onSession throws does not launch', async () => {
  const s = setup();
  s.run.profile.env = { ...s.run.profile.env, FAKE_ENV_OUT: s.envOut };
  const launch = /** @type {import('./launch.js').Launch} */ (launchOf(NAME, s.run));
  const session = await startWith(s.run, launch, 'id-2', () =>
    runSession(NAME, s.run, launch, { args: [s.run.resultPath] }),
  );
  assert.equal(session.launched, true);
  assert.deepEqual(s.ids, ['id-2']);

  let launched = false;
  const failing = { ...s.run, onSession: async () => Promise.reject(new Error('no state')) };
  await assert.rejects(
    startWith(failing, launch, 'id-3', async () => {
      launched = true;
      return runSession(NAME, failing, launch, { args: [s.run.resultPath] });
    }),
    { message: 'no state' },
  );
  assert.equal(launched, false);
});
