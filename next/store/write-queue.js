/**
 * write-queue.js — the store writes of this process, by backlog: which ones
 * are queued or run (`queues`), and which one the current async call runs
 * inside (`running`). The store write (`write.js`) keeps both. A listing view
 * (`listingView` in `graphs.js`, S-2108) reads them through `pendingWrite`:
 * the backlog lock lets a process that holds it take it again, so the lock
 * alone does not keep a view of this process out of the middle of a store
 * write of this process.
 */

import { AsyncLocalStorage } from 'async_hooks';
import { canonical } from '../lib/lock.js';

/**
 * The canonical backlog roots whose store write the current async call runs inside.
 * @type {AsyncLocalStorage<string[]>}
 */
export const running = new AsyncLocalStorage();

/**
 * Each backlog root → the end of the last store write of this process queued for it.
 * @type {Map<string, Promise<void>>}
 */
export const queues = new Map();

/**
 * The end of the last store write of this process that is queued or runs for
 * the backlog at `backlogDir`, or `undefined` when there is none. It is
 * `undefined` too for a caller inside the `fn` of that store write: the write
 * has written no file yet, and a wait for its end would never end.
 *
 * @param {string} backlogDir
 * @returns {Promise<void> | undefined}
 */
export function pendingWrite(backlogDir) {
  const root = canonical(backlogDir);
  return (running.getStore() ?? []).includes(root) ? undefined : queues.get(root);
}
