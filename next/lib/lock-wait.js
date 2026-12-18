/**
 * lock-wait.js — the one wait for a held lock (F-105 W1).
 *
 * Every lock wait in bl goes through `awaitLock`: it tries the lock, and while
 * a live process holds it, awaits a timer and tries again. The wait never
 * blocks the event loop, so the SIGINT and SIGTERM listeners (`signal-exit.js`)
 * run during it, and one Ctrl+C ends `bl` at once. Each caller keeps its own
 * deadline (F-105 A3) and its own outcome on a timeout. The announced line is
 * also the progress message of the current box (F-225 D12), so a watch shows
 * a step that waits for a lock; a store write waits outside any box, so its
 * wait gives no message.
 */

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { progress } from './command-history.js';
import { release, tryLock, tryLockOnce } from './kernel-lock.js';
import { warn } from './stderr.js';

/** How long the backlog lock and the spec lock wait for a live holder (F-104 D2). */
export const LOCK_WAIT_MS = 60_000;

/**
 * The line a lock wait prints once, when it first finds a live holder, so a
 * person (or a test) can tell a process blocked on a lock from one still
 * doing its pre-lock work.
 *
 * @param {string} lock  the lock's name or path, as the reader should see it
 * @param {number | 'unknown'} pid   the live holder
 */
export function waitingForLock(lock, pid) {
  return `Waiting for lock (${lock}) held by pid ${pid}…`;
}

/** A lock wait passed its deadline while a live process held the lock. */
export class LockWaitTimeout extends Error {
  /**
   * @param {string} lock  the lock's name or path, as `awaitLock` got it
   * @param {number | 'unknown'} holder  the live holder at the last try
   * @param {number} waitedMs  the deadline that passed
   */
  constructor(lock, holder, waitedMs) {
    super(`Timed out after ${waitedMs} ms waiting for lock (${lock}) held by pid ${holder}.`);
    this.name = 'LockWaitTimeout';
    this.lock = lock;
    this.holder = holder;
  }
}

/**
 * How often every lock wait tries again, in ms (F-227 L4). `awaitLock` is the only reader, and no caller
 * chooses another interval, so a waiter takes a released lock within about this time. A try is one
 * non-blocking `flock` call, so a short interval costs little.
 */
export const FILE_LOCK_POLL_MS = 20;

/**
 * Take a lock, waiting for a live holder. `take()` tries once and returns
 * `{ holder: number | 'unknown' }` while a live process holds the lock, and
 * `{ taken: handle }` once it took it (`tryLock`, `kernel-lock.js`). On the
 * first holder it calls `announce(waitingForLock(name, holder))` once, and
 * reports the same line through `progress` (`command-history.js`), then awaits
 * `FILE_LOCK_POLL_MS` (at most the time left to the deadline) and tries
 * again, until it takes the lock or `deadlineMs` (null: none) has passed.
 * Resolves what the taking `take()` returned; rejects with a LockWaitTimeout
 * naming the lock and the live holder. The message never tells anyone to
 * remove the file. An error that `take` throws rejects the wait as it is.
 * `sleep` is a test seam.
 *
 * @template T
 * @param {string} name  the lock's name or path, as the reader should see it
 * @param {() => T | { holder: number | 'unknown' }} take
 * @param {{ deadlineMs: number | null, announce: (line: string) => void,
 *   sleep?: (ms: number) => Promise<unknown> }} opts
 * @returns {Promise<T>}
 */
export async function awaitLock(name, take, { deadlineMs, announce, sleep = delay }) {
  const start = Date.now();
  let announced = false;
  for (;;) {
    const got = take();
    if (!('holder' in got)) return got;
    if (!announced) {
      announced = true;
      const line = waitingForLock(name, got.holder);
      announce(line);
      progress(line);
    }
    // Never sleeps past the deadline (`withMainSyncLock` before F-105 did the same).
    const left = deadlineMs == null ? FILE_LOCK_POLL_MS : deadlineMs - (Date.now() - start);
    if (left <= 0) throw new LockWaitTimeout(name, got.holder, deadlineMs);
    await sleep(Math.min(FILE_LOCK_POLL_MS, left));
  }
}

/**
 * Run `fn` under the lock file `lock` (`tryLock`; its directory is made
 * when missing), and release the lock when `fn` returns or throws, or when
 * the promise that it returns settles. A caller that
 * reads a shared file, changes it and writes it back runs those steps in
 * `fn`, so two callers in two processes never change it at the same time
 * (F-157 review 2). A backlog push runs under the push lock in the same way
 * (`pushIfAhead`, F-227 A1). A wait for another holder prints one line on stderr and
 * ends after `LOCK_WAIT_MS` with a `LockWaitTimeout`. The lock is re-entrant in one
 * process (`tryLock`); with `reentrant: false` (`tryLockOnce`), a second call
 * in this process waits for the first one as a call in another process does,
 * so two async callers in one process never run their `fn` at the same time.
 * @template T
 * @param {string} lock  the lock file's path
 * @param {string} info  one line that says what the lock guards
 * @param {() => T | Promise<T>} fn
 * @param {{ reentrant?: boolean }} [options]
 * @returns {Promise<T>}
 */
export async function withFileLock(lock, info, fn, { reentrant = true } = {}) {
  mkdirSync(dirname(lock), { recursive: true });
  const take = reentrant ? tryLock : tryLockOnce;
  const { taken } = await awaitLock(lock, () => take(lock, info), {
    deadlineMs: LOCK_WAIT_MS,
    announce: warn,
  });
  try {
    return await fn();
  } finally {
    release(taken);
  }
}
