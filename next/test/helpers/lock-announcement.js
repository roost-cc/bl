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
 * @typedef {{
 *   stderr: () => string,
 *   start: <T>(run: () => Promise<T>) => { pending: Promise<T>, announced: Promise<true> },
 * }} LockWaits
 */

/** @type {WeakMap<import('node:test').TestContext, LockWaits>} */
const CAUGHT = new WeakMap();

/**
 * Catch what this process writes to stderr, through `process.stderr.write` and `console.error`,
 * until the test `t` ends. Nothing of it reaches the terminal. A second call in the same test
 * gives the same catch.
 * @param {import('node:test').TestContext} t
 * @returns {LockWaits}  `stderr`: the text so far. `start(run)`: call `run`, and give its promise
 *   and `announced`, which resolves once stderr holds one more announcement of a lock wait than
 *   before the call. `announced` rejects after the time limit of `waitUntil`, or when `pending`
 *   settles first.
 */
export function lockWaits(t) {
  const caught = CAUGHT.get(t);
  if (caught !== undefined) return caught;
  /** @type {string[]} */
  const chunks = [];
  t.mock.method(process.stderr, 'write', (/** @type {unknown} */ chunk) => chunks.push(String(chunk)) > 0);
  t.mock.method(console, 'error', (/** @type {unknown[]} */ ...args) => chunks.push(`${args.join(' ')}\n`));
  const stderr = () => chunks.join('');
  const count = () => stderr().split(ANNOUNCEMENT).length - 1;
  /** @type {LockWaits['start']} */
  const start = (run) => {
    const before = count();
    const pending = run();
    let settled = false;
    const end = () => (settled = true);
    pending.then(end, end);
    const announced = waitUntil(() => {
      if (count() > before) return /** @type {const} */ (true);
      if (settled) throw new Error(`it ended before it announced a lock wait; stderr: ${stderr()}`);
      return undefined;
    }, 'the announcement of a lock wait on stderr');
    return { pending, announced };
  };
  const made = { stderr, start };
  CAUGHT.set(t, made);
  return made;
}

/**
 * Hold the lock `lockPath` from this test, as another process would, and call `run`. Once the
 * code that `run` runs announces its wait for the lock, call `change`, then release the lock.
 * @template T
 * @param {import('node:test').TestContext} t
 * @param {string} lockPath
 * @param {() => Promise<T>} run
 * @param {() => unknown} change  what another holder of the lock changes before it lets go
 * @returns {Promise<T>}  what the promise of `run` gives, once the lock is free
 */
export async function changeWhileWaiting(t, lockPath, run, change) {
  const lock = holdLock(lockPath);
  t.after(lock.release);
  const { pending, announced } = lockWaits(t).start(run);
  try {
    await announced;
    await change();
  } finally {
    lock.release();
  }
  return pending;
}

/**
 * Hold the lock `lockPath` from this test until it ends, as another process would, and call
 * `run`. Once the code that `run` runs announces its wait for the lock, move `Date.now` a day on,
 * past every lock wait, so that its next try of the lock times out. `Date.now` is real again once
 * `run` settles; stderr stays caught (`lockWaits(t).stderr()`) until the test ends.
 * @template T
 * @param {import('node:test').TestContext} t
 * @param {string} lockPath
 * @param {() => Promise<T>} run
 * @returns {Promise<T>}  what the promise of `run` gives
 */
export async function pastLockWait(t, lockPath, run) {
  const lock = holdLock(lockPath);
  t.after(lock.release);
  let skew = 0;
  const now = Date.now;
  const clock = t.mock.method(Date, 'now', () => now() + skew);
  try {
    const { pending, announced } = lockWaits(t).start(run);
    await announced;
    skew = 24 * 60 * 60 * 1000;
    return await pending;
  } finally {
    clock.mock.restore();
  }
}
