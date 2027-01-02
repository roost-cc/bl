/**
 * timers.js — record the timers that the code under test sets: a mock of
 * `globalThis.setTimeout` for one test, which calls the real `setTimeout`.
 */

/**
 * Record each `setTimeout` call while the test `t` runs, and pass it on to the real `setTimeout`
 * with the delay that `delayOf` gives for the delay asked for. Give the list of the calls: the
 * delay asked for, the time at which it is due, in ms since the epoch, and whether it has fired.
 * @param {import('node:test').TestContext} t
 * @param {(ms: number) => number} [delayOf]
 * @returns {{ ms: number, due: number, fired: boolean }[]}
 */
export function recordTimers(t, delayOf = (ms) => ms) {
  const realSetTimeout = globalThis.setTimeout;
  /** @type {{ ms: number, due: number, fired: boolean }[]} */
  const timers = [];
  t.mock.method(
    globalThis,
    'setTimeout',
    (/** @type {(...args: unknown[]) => void} */ fn, /** @type {number} */ ms, /** @type {unknown[]} */ ...args) => {
      const timer = { ms, due: Date.now() + ms, fired: false };
      timers.push(timer);
      const fire = (/** @type {unknown[]} */ ...a) => {
        timer.fired = true;
        fn(...a);
      };
      return realSetTimeout(fire, delayOf(ms), ...args);
    },
  );
  return timers;
}
