/**
 * woke.js — the check of a wake in the wake tests (`wake.test.js`, `runner.test.js`): the
 * expected source won. The source is the cause of the wake; a bound on its time would fail on a
 * loaded machine and tell nothing more.
 */

import assert from 'node:assert/strict';

/**
 * Assert that the wake came from the source `expected`.
 * @param {unknown} source  the source that the wait resolved with
 * @param {string} expected
 * @param {string} [what]  the case, for the message
 */
export function assertWoke(source, expected, what = expected) {
  assert.equal(source, expected, what);
}
