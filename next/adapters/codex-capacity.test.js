/**
 * The quota read of `next/adapters/codex-capacity.js` (F-154 D6; carried from
 * `test/unit/codex-capacity.test.js` and `test/integration/codex-capacity.test.js`):
 * the mapping of an `account/rateLimits/read` result, and the read over a fake
 * `codex app-server` that never outlives it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { fakeCodexAppServer } from '../test/helpers/fake-codex.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { codexWindows, readCodexRateLimits } from './codex-capacity.js';

/** A window of a bucket. */
const w = (
  /** @type {unknown} */ usedPercent,
  /** @type {unknown} */ windowDurationMins,
  /** @type {unknown} */ resetsAt,
) => ({
  usedPercent,
  windowDurationMins,
  resetsAt,
});

test('codexWindows maps buckets, windows and resets', () => {
  const two = codexWindows({
    rateLimitsByLimitId: {
      codex: { primary: w(100, 300, 100), secondary: w(10, 10080, 900) },
      other: { limitName: 'Other', primary: w(120, 60, 200), secondary: null, spendControlReached: true },
    },
  });
  assert.deepEqual(two, {
    windows: [
      { name: 'codex 5h', remaining_percent: 0, resets_at: new Date(100_000).toISOString() },
      { name: 'codex 7d', remaining_percent: 90, resets_at: new Date(900_000).toISOString() },
      { name: 'Other 1h', remaining_percent: 0, resets_at: new Date(200_000).toISOString() },
    ],
    spent: ['Other'],
  });
  // A window with no usedPercent is not read; an odd length keeps its minutes, none its key.
  const odd = codexWindows({ rateLimits: { primary: w(null, 300, 1), secondary: w(50, 90, null) } });
  assert.deepEqual(odd, { windows: [{ name: 'codex 90m', remaining_percent: 50, resets_at: null }], spent: [] });
  assert.equal(
    /** @type {any} */ (codexWindows({ rateLimits: { primary: { usedPercent: 5 } } })).windows[0].name,
    'codex primary',
  );
});

// [usedPercent, remaining_percent]: a used part out of range gives a remaining part within 0 to 100.
const BOUNDS = [
  [-10, 100],
  [0, 100],
  [40, 60],
  [100, 0],
  [150, 0],
];

for (const [used, remaining] of BOUNDS) {
  test(`codexWindowsBoundsPercent: usedPercent ${used} in either window of any bucket gives ${remaining}`, () => {
    for (const key of ['primary', 'secondary']) {
      const bucket = { [key]: w(used, 300, null) };
      for (const result of [{ rateLimits: bucket }, { rateLimitsByLimitId: { a: bucket, b: bucket } }]) {
        const quota = /** @type {any} */ (codexWindows(result));
        assert.ok(quota.windows.length > 0, JSON.stringify(result));
        for (const window of quota.windows) assert.equal(window.remaining_percent, remaining, JSON.stringify(result));
      }
    }
  });
}

test('codexWindows gives why for an answer with nothing to read, or a reset that is not a time', () => {
  for (const r of [null, 'x', [], {}, { rateLimitsByLimitId: {} }, { rateLimits: { primary: null } }]) {
    assert.ok('why' in codexWindows(r), JSON.stringify(r));
  }
  for (const bad of [1e20, -1e20, 1e308]) {
    const quota = codexWindows({ rateLimits: { primary: w(10, 300, 1793260374), secondary: w(100, 60, bad) } });
    assert.deepEqual(quota, { why: `codex app-server reported a reset that is not a time (codex secondary: ${bad})` });
  }
});

/** The read over the fake in `mode`, or its error, and whether the fake still runs. */
async function readFake(/** @type {string} */ mode, { timeoutMs = 5_000 } = {}) {
  const pidFile = join(mkTempDir('bl-codex-capacity-'), 'pid');
  const program = join(fakeCodexAppServer(), 'codex');
  let result;
  let error;
  try {
    result = await readCodexRateLimits({
      program,
      env: { ...process.env, FAKE_CODEX_MODE: mode, FAKE_CODEX_PIDFILE: pidFile },
      timeoutMs,
    });
  } catch (e) {
    error = /** @type {Error} */ (e).message;
  }
  let running = false;
  if (existsSync(pidFile)) {
    try {
      process.kill(Number(readFileSync(pidFile, 'utf8')), 0);
      running = true;
    } catch {
      running = false;
    }
  }
  return { result, error, running, started: existsSync(pidFile) };
}

test('readCodexRateLimits gives the result of account/rateLimits/read, and stops app-server', async () => {
  const { result, running, started } = await readFake('legacy');
  assert.deepEqual(Object.keys(/** @type {object} */ (result)), ['rateLimits']);
  assert.equal(started, true);
  assert.equal(running, false, 'app-server is stopped after the read');
});

test('readCodexRateLimits rejects at its deadline and kills a hung app-server', async () => {
  const at = Date.now();
  const { error, running } = await readFake('hang', { timeoutMs: 400 });
  assert.equal(error, 'codex app-server did not answer within 0.4s');
  assert.equal(running, false, 'the hung app-server is killed');
  assert.ok(Date.now() - at < 4_000, 'the read ends at its deadline');
});

test('readCodexRateLimits rejects with the reason of a JSON-RPC error, an early exit, or a program that cannot start', async () => {
  const failed = await readFake('error');
  assert.equal(failed.error, 'codex app-server: not logged in');
  assert.equal(failed.running, false);
  const exited = await readFake('exit');
  assert.match(String(exited.error), /^codex app-server exited before returning usage \(exit 3\)/);
  await assert.rejects(
    readCodexRateLimits({ program: join(mkTempDir('bl-no-codex-'), 'codex'), env: process.env }),
    /^Error: codex app-server could not start: /,
  );
});
