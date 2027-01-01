/**
 * sigusr2.js — send SIGUSR2 to the test process, the wake of a suspended
 * flow.
 *
 * `node --test` starts each test file with `reportOnSignal` on, and the
 * report signal is SIGUSR2, so each SIGUSR2 would write a diagnostic report
 * file into the working directory. `bl` runs with it off. The report's
 * handler is a SIGUSR2 listener, so the module turns it off when a test file
 * imports it: the test then counts only the listeners of `bl`.
 */

import { waitUntil } from './wait-until.js';

process.report.reportOnSignal = false;

/** Send SIGUSR2 to this process. */
export function sendUsr2() {
  process.kill(process.pid, 'SIGUSR2');
}

/**
 * Count the passes of a step that runs in this process and waits with `waitForWake` between two
 * passes, as `run_children` does, until the test `t` ends. Each wait adds a SIGUSR2 listener, so
 * the count is the number of waits that started. A listener of the test's own stays while the
 * test runs, so a SIGUSR2 that comes between two waits does not end the process.
 *
 * Call it after the step's flow has started: `runFlow` keeps a SIGUSR2 listener of its own for
 * the whole run, and the step waits only while a listener that came after this call is there.
 * @param {import('node:test').TestContext} t
 * @returns {{ another: () => Promise<true> }}  `another()` waits until the step waits, wakes it
 *   with SIGUSR2, and resolves once its next pass has run and it waits again
 * @throws {Error} when no SIGUSR2 listener is there yet: the flow has not started
 */
export function stepPasses(t) {
  if (process.listenerCount('SIGUSR2') === 0) throw new Error('stepPasses: start the flow first');
  const nothing = () => {};
  process.on('SIGUSR2', nothing);
  t.after(() => process.off('SIGUSR2', nothing));
  const present = new Set(process.listeners('SIGUSR2'));
  const waiting = () => process.listeners('SIGUSR2').some((listener) => !present.has(listener));
  const on = process.on;
  let waits = 0;
  t.mock.method(process, 'on', (/** @type {string} */ event, /** @type {(...args: any[]) => void} */ listener) => {
    if (event === 'SIGUSR2') waits += 1;
    return on.call(process, event, listener);
  });
  return {
    another: async () => {
      await waitUntil(() => (waiting() ? true : undefined), 'a wait of the step');
      const before = waits;
      sendUsr2();
      return waitUntil(() => (waits > before ? true : undefined), 'one more pass of the step');
    },
  };
}
