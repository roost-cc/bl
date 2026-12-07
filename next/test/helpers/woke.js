/**
 * woke.js — the check of a wake in the wake tests (`wake.test.js`, `runner.test.js`): the
 * expected source won, well before the timer that it races. A wake under the test gate's load
 * can come some hundred ms late, so a fixed limit near `BURST_MS` fails at random (S-1870).
 */

import assert from 'node:assert/strict';

/**
 * Assert that the wake `{ source, ms }` came from `expected` and, when `expected` is not the
 * timer, in less than half of `timerMs`, the time of the timer that it races.
 * @param {{ source: unknown, ms: number }} wake
 * @param {string} expected
 * @param {number} timerMs
 * @param {string} [what]  the case, for the messages
 */
export function assertWoke({ source, ms }, expected, timerMs, what = expected) {
  assert.equal(source, expected, what);
  if (expected !== 'timer') assert.ok(ms < timerMs / 2, `${what}: woke after ${ms} ms, the timer is at ${timerMs} ms`);
}
