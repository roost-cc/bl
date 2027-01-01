/**
 * lock-announcement.js — wait until code of this process announces that it waits for a lock,
 * and change the state while it waits.
 *
 * Every lock wait of bl announces itself once on stderr (`awaitLock`, `waitingForLock`), through
 * `process.stderr.write` or `console.error`. That line is the event at which a test knows that
 * the code under test has done its work before the lock and now waits: the test changes the state
 * then, as another process would, and releases the lock.
 */

import { holdLock } from './hold-lock.js';
import { waitUntil } from './wait-until.js';
import { waitingForLock } from '../../lib/lock-wait.js';

/** The start of each announcement of a lock wait. */
const ANNOUNCEMENT = waitingForLock('\0', 0).split('\0')[0];

/**
 * Catch what this process writes to stderr, through `process.stderr.write` and `console.error`,
 * until the test `t` ends. Nothing of it reaches the terminal.
 * @param {import('node:test').TestContext} t
 * @returns {{ stderr: () => string, announced: (pending?: Promise<unknown>, count?: number) => Promise<true> }}
 *   `stderr`: the text so far. `announced`: resolves once stderr holds `count` announcements of a
 *   lock wait; rejects after the time limit of `waitUntil`, or when `pending` settles first.
 */
export function lockWaits(t) {
  /** @type {string[]} */
  const chunks = [];
  t.mock.method(process.stderr, 'write', (/** @type {unknown} */ chunk) => chunks.push(String(chunk)) > 0);
  t.mock.method(console, 'error', (/** @type {unknown[]} */ ...args) => chunks.push(`${args.join(' ')}\n`));
  const stderr = () => chunks.join('');
  const announced = (/** @type {Promise<unknown> | undefined} */ pending, count = 1) => {
    let settled = false;
    const end = () => (settled = true);
    pending?.then(end, end);
    return waitUntil(() => {
      if (stderr().split(ANNOUNCEMENT).length > count) return true;
      if (settled) throw new Error(`it ended before it announced a lock wait; stderr: ${stderr()}`);
      return undefined;
    }, `${count} announcement(s) of a lock wait on stderr`);
  };
  return { stderr, announced };
}

/**
 * Hold the lock `lockPath` from this test, as another process would, and call `start`. Once the
 * code that `start` runs announces its wait for the lock, call `change`, then release the lock.
 * @template T
 * @param {import('node:test').TestContext} t
 * @param {string} lockPath
 * @param {() => Promise<T>} start
 * @param {() => unknown} change  what another holder of the lock changes before it lets go
 * @returns {Promise<T>}  what the promise of `start` gives, once the lock is free
 */
export async function changeWhileWaiting(t, lockPath, start, change) {
  const lock = holdLock(lockPath);
  t.after(lock.release);
  const { announced } = lockWaits(t);
  const pending = start();
  try {
    await announced(pending);
    await change();
  } finally {
    lock.release();
  }
  return pending;
}
