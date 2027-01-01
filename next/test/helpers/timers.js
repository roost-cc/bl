/**
 * timers.js — record the timers that the code under test sets: a mock of
 * `globalThis.setTimeout` for one test, which calls the real `setTimeout`.
 */

/**
 * Record each `setTimeout` call while the test `t` runs, and pass it on to the real `setTimeout`
 * with the delay that `delayOf` gives for the delay asked for. Give the list of the calls: the
 * delay asked for, and the time at which it is due, in ms since the epoch.
 * @param {import('node:test').TestContext} t
 * @param {(ms: number) => number} [delayOf]
 * @returns {{ ms: number, due: number }[]}
 */
export function recordTimers(t, delayOf = (ms) => ms) {
  const realSetTimeout = globalThis.setTimeout;
  /** @type {{ ms: number, due: number }[]} */
  const timers = [];
  t.mock.method(
    globalThis,
    'setTimeout',
    (/** @type {(...args: unknown[]) => void} */ fn, /** @type {number} */ ms, /** @type {unknown[]} */ ...args) => {
      timers.push({ ms, due: Date.now() + ms });
      return realSetTimeout(fn, delayOf(ms), ...args);
    },
  );
  return timers;
}
