/**
 * watch.js — the engine side of `bl watch <id>`: follow the agent sessions of
 * an item as its `state.json` names them (F-157 D5, Decisions A2 and A4; commands.md,
 * the `watch` line). Carried from `watchRun` in `src/watch.js`, which followed
 * a run's state file.
 *
 * `watchItem` reads `state.json` every `pollMs`. When its `session` (`box`,
 * `profile`, `id`) is another one than the session it follows, or is gone,
 * it ends that follow once its last events are given. For a new session, it
 * gives a `box` record and follows the session through `followSession`
 * (`steps/agent.js`). Only the first
 * session can have started before the watch, so only it starts with the last
 * `FOLLOW_LAST` events; every later one is followed from its start. When no
 * process holds the item lock or the item's session lock, the watch ends the
 * follow, gives the events still in the file, and gives the `end` record.
 * It takes no lock and writes nothing.
 */

import { holderOf } from '../lib/kernel-lock.js';
import { itemHolder, sessionLockPath } from '../lib/lock.js';
import { warn } from '../lib/stderr.js';
import { followSession } from '../steps/agent.js';
import { repoContexts } from '../steps/worktrees.js';
import { readState } from '../store/item-json.js';
import { existingItem } from '../store/items.js';
import { readRunState } from './run-state.js';

/** How often `watch` reads `state.json` again, in ms, as today's `bl watch` (S-1272). */
export const WATCH_POLL_MS = 2000;

/**
 * @typedef {{ kind: 'box', box: string, profile: string, session: string }
 *   | import('../adapters/index.js').FollowEvent
 *   | { kind: 'end', run: string }} WatchRecord
 */

/** @typedef {NonNullable<import('./run-state.js').State['session']>} Session */

/**
 * The records that the follows give, until the watch yields them. `wait(ms)`
 * resolves when a record arrives, or after `ms`.
 */
function recordQueue() {
  /** @type {WatchRecord[]} */
  const records = [];
  let wake = () => {};
  return {
    push: (/** @type {WatchRecord} */ record) => {
      records.push(record);
      wake();
    },
    take: () => records.splice(0),
    wait: (/** @type {number} */ ms) =>
      new Promise((resolve) => {
        if (records.length > 0) return resolve(undefined);
        const done = () => {
          clearTimeout(timer);
          wake = () => {};
          resolve(undefined);
        };
        const timer = setTimeout(done, ms);
        wake = done;
      }),
  };
}

/** Whether `a` and `b` are the same agent session of `state.json`. */
const sameSession = (/** @type {Session} */ a, /** @type {Session|undefined} */ b) =>
  b !== undefined && a.box === b.box && a.profile === b.profile && a.id === b.id;

/**
 * Follow the agent sessions of the item `id` until no process holds it (F-157
 * D5). It gives a `box` record for each session that `state.json` names, the
 * session's `text` and `tool` events, and, last, `{ kind: 'end', run }` with
 * the run state as `readRunState` reads it. An item that no process holds at
 * the start gives only the `end` record. A follow that throws prints one
 * warning line on stderr, and the watch goes on.
 * @param {{ config: import('../config/load.js').Configuration, backlogDir: string }} ctx
 * @param {string} id  the item, as typed
 * @param {{ fromStart?: boolean, pollMs?: number }} [options]  `fromStart`: the first session from
 *   its start, not its last `FOLLOW_LAST` events
 * @returns {AsyncGenerator<WatchRecord>}
 * @throws {Error} when the backlog has no item `id`
 */
export async function* watchItem(ctx, id, { fromStart = false, pollMs = WATCH_POLL_MS } = {}) {
  const item = existingItem(ctx, id);
  const step = /** @type {any} */ ({ ...ctx, id: item.id, repos: repoContexts({ ...ctx, id: item.id }) });
  const held = () =>
    itemHolder(ctx.backlogDir, item.id) !== null || holderOf(sessionLockPath(ctx.backlogDir, item.id)) !== null;
  const queue = recordQueue();
  /** @type {{ session: Session, stop: () => Promise<void> }|null} */
  let current = null;

  /** Follow `session` into the queue until `stop()`, which resolves once its last events are in. */
  const follow = (/** @type {Session} */ session, /** @type {boolean} */ fromStartOfSession) => {
    const controller = new AbortController();
    const done = (async () => {
      try {
        const events = followSession(step, session, { fromStart: fromStartOfSession, signal: controller.signal });
        for await (const event of events) queue.push(event);
      } catch (e) {
        warn(`cannot follow the ${session.profile} session ${session.id}: ${/** @type {Error} */ (e).message}`);
      }
    })();
    return {
      session,
      stop: async () => {
        controller.abort();
        await done;
      },
    };
  };

  // Whether the watch followed a session already: every later one is followed from its start.
  let followedOne = false;
  try {
    for (let first = true; ; first = false) {
      const holding = held();
      const state = /** @type {import('./run-state.js').State} */ (readState(ctx, item));
      const { session } = state;
      // A session that `state.json` replaced or cleared ends its follow, once its last events are given.
      if (current !== null && (session === undefined || !sameSession(session, current.session))) {
        await current.stop();
        current = null;
        yield* queue.take();
      }
      // At the start, an item that no process holds gives only the end record.
      if ((holding || !first) && session !== undefined && current === null) {
        yield { kind: 'box', box: session.box, profile: session.profile, session: session.id };
        current = follow(session, followedOne || fromStart);
        followedOne = true;
      }
      if (!holding) {
        if (current !== null) await current.stop();
        current = null;
        yield* queue.take();
        yield { kind: 'end', run: readRunState(ctx, item.id, state) };
        return;
      }
      const until = Date.now() + pollMs;
      for (let left = pollMs; left > 0; left = until - Date.now()) {
        await queue.wait(left);
        yield* queue.take();
      }
    }
  } finally {
    if (current !== null) await current.stop();
  }
}
