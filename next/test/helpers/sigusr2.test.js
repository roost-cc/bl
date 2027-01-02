import { test } from 'node:test';
import assert from 'node:assert/strict';

import { stepPasses } from './sigusr2.js';

test('stepPasses refuses before the flow has its SIGUSR2 listener', (t) => {
  assert.throws(() => stepPasses(t), /start the flow first/);
});

test("another() sends SIGUSR2 only while the step waits, not while only the flow's own listener is there", async (t) => {
  // The flow's own listener, which stays for the whole run.
  const flow = () => {};
  process.on('SIGUSR2', flow);
  t.after(() => process.off('SIGUSR2', flow));
  const step = stepPasses(t);
  /** A wait of the step: a signal ends it, and the next pass ends in a new wait. */
  const wait = () => {
    const onSignal = () => {
      process.off('SIGUSR2', onSignal);
      wait();
    };
    process.on('SIGUSR2', onSignal);
    t.after(() => process.off('SIGUSR2', onSignal));
  };
  /** For each SIGUSR2 sent: whether the step waited then. */
  const sends = [];
  const kill = process.kill;
  t.mock.method(process, 'kill', (/** @type {number} */ pid, /** @type {string} */ signal) => {
    sends.push(process.listenerCount('SIGUSR2') > 2);
    return kill.call(process, pid, signal);
  });
  // The step is in a pass until the next turn of the event loop, after another() has checked.
  const another = step.another();
  setImmediate(wait);
  assert.equal(await another, true);
  assert.deepEqual(sends, [true]);
});
