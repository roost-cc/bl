/**
 * watch.js — the engine side of `bl watch <id>`: follow the run of an item, its
 * boxes, the commands and progress messages of its code steps, and its agent
 * sessions (F-157 D5, Decisions A2 and A4; F-225 D1, D10, D11, D13, Decisions
 * A5 and A8; commands.md, the `watch` line). Carried from `watchRun` in
 * `src/watch.js`, which followed a run's state file.
 *
 * `watchItem` reads, every `pollMs` (500 ms), first `state.json` and then the
 * command history, so the history holds each record written before that state:
 *
 * - **The history** (`runHistory`). The current run is the one of the newest
 *   `run_start` of the item, when the process that holds the item lock wrote
 *   it (the run id names its pid); else the watch starts with the next
 *   record. The watch reads each day file from that run's day on
 *   (`jsonlTail`), and each later one as it appears: a command
 *   that starts before midnight UTC writes its end line to the file of its
 *   start day. It gives the item's `box_start`, `box_end`, `message`,
 *   `command_start`, `child_start` and `child_end` records of the run, and the end line of each command whose
 *   start it gave, joined by `id`. A command with no box, or with a box of
 *   another item, is not given. Without `fromStart`, the watch starts at the
 *   box that is open: its start, its commands and messages so far, then each
 *   later record. With `fromStart`, it starts at the run's first box. A line
 *   that is not JSON, or that fails `history-line.schema.json`, is left out,
 *   and stderr says how many (`warnSkipped`).
 * - **Agent sessions.** When `state.json` names a session (`box`, `profile`,
 *   `id`) other than the one it follows, or none, the watch ends that follow
 *   once its last events are given. For a new session, it gives a `box` record
 *   and follows the session through `followSession` (`steps/agent.js`). Only
 *   the first session can have started before the watch, so only it starts
 *   with the last `FOLLOW_LAST` events; every later one is followed from its
 *   start. A `box_end` first ends the follow of its box's session, so the
 *   session's last events come before it, and that session is not followed
 *   again until its box starts again.
 * - **Held.** Each time the run state changes to `waiting`, `gated` or
 *   `gated before`, the watch gives one `held` record with it, once no box is
 *   open: after the `box_end` before it.
 * - **The end.** When no process holds the item lock or the item's session
 *   lock, the watch ends the follow, gives the events and records still in the
 *   files, and gives the `end` record with the run state, which is
 *   `interrupted: <box>` for a killed holder. An item that no process holds at
 *   the start gives only the `end` record.
 *
 * Each record has `kind`, `level` (1 for `box_start`, `box_end`, `held`,
 * `child_start`, `child_end` and `end`, 2 for the rest) and one key that only its kind has (F-225 D10). The
 * watch takes no lock and writes nothing.
 */

import { historyDays, idPid } from '../lib/command-history.js';
import { jsonlTail } from '../lib/follow.js';
import { itemHolder, liveHolder } from '../lib/lock.js';
import { shellWord } from '../lib/shell-word.js';
import { warn } from '../lib/stderr.js';
import { followSession } from '../steps/agent.js';
import { repoContexts } from '../steps/worktrees.js';
import { historyLineFaults, warnSkipped } from '../store/history.js';
import { readState } from '../store/item-json.js';
import { existingItem } from '../store/items.js';
import { HELD_KINDS, parseRun, readRunState } from './run-state.js';

/** How often `watch` reads `state.json` and the command history again, in ms (F-225 D11). */
export const WATCH_POLL_MS = 500;

/** The kinds of history record of a box that the watch gives (F-225 D9, D10). */
const BOX_KINDS = new Set(['box_start', 'box_end', 'message', 'command_start', 'child_start', 'child_end']);

/**
 * @typedef {{ kind: 'box_start', level: 1, entered: string, at: string }
 *   | { kind: 'box_end', level: 1, left: string, at: string, outcome: string, ms: number, took: string,
 *       note?: string }
 *   | { kind: 'held', level: 1, held: string }
 *   | { kind: 'child_start', level: 1, started: string, at: string, child: string }
 *   | { kind: 'child_end', level: 1, ended: string, at: string, child: string, status: string,
 *       run_state: string, exit: number|null, signal: string|null }
 *   | { kind: 'end', level: 1, run: string }
 *   | { kind: 'box', level: 2, box: string, profile: string, session: string }
 *   | (import('../adapters/index.js').FollowEvent & { level: 2 })
 *   | { kind: 'command_start', level: 2, command: string, at: string, id: string, cwd: string }
 *   | { kind: 'command_end', level: 2, exited: string, at: string, id: string, command_line: string,
 *       exit: number|null, signal: string|null, ms: number, took: string }
 *   | { kind: 'message', level: 2, message: string, at: string }} WatchRecord
 */

/** @typedef {NonNullable<import('./run-state.js').State['session']>} Session */

/**
 * A wall time as text: `0.4s` and `12.3s` under a minute, then `4m 51s` and `1h 2m 3s`.
 * @param {number} ms
 */
export function took(ms) {
  if (ms < 60_000) return `${Math.round(ms / 100) / 10}s`;
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  return `${h > 0 ? `${h}h ` : ''}${Math.floor((s % 3600) / 60)}m ${s % 60}s`;
}

/**
 * A recorded command as one line: the line of `sh -c <line>`, else each word of `argv` as the
 * shell reads it (`shellWord`).
 * @param {string[]} argv
 */
export const commandLine = (argv) =>
  argv.length === 3 && argv[0] === 'sh' && argv[1] === '-c' ? argv[2] : argv.map(shellWord).join(' ');

/**
 * How a recorded command ended, never empty: `exit 0`, `signal SIGTERM`, or `did not start`.
 * @param {{ exit: number|null, signal: string|null }} end
 */
const exitText = ({ exit, signal }) =>
  signal !== null ? `signal ${signal}` : exit !== null ? `exit ${exit}` : 'did not start';

/**
 * The records of a chunk of a day file's tail that pass `history-line.schema.json`
 * (`historyLineFaults`), the check of `readHistory`; `bad` counts the others.
 * @param {{ records: unknown[] }} chunk
 */
function fitting({ records }) {
  const good = /** @type {any[]} */ (records.filter((r) => historyLineFaults(r).length === 0));
  return { good, bad: records.length - good.length };
}

/**
 * The records of the item's current run in the command history (F-225 D11, Decision A5): each
 * `read()` gives the watch records of what was appended since the last one. The current run is
 * the one of the newest `run_start` of the item when the process that holds its item lock wrote
 * it (`idPid` of the run is the holder's pid), and then each later `run_start` of the item. With
 * no such run, for example before the holder writes its `run_start` or when it could not, the
 * reader starts at the end of the newest day file and takes the run of the first record of the
 * item (F-225 D13). `boxOpen()` says whether a box of the run has started and not ended, as far
 * as the reads went.
 * @param {string} backlogDir
 * @param {string} item  the item's id
 * @param {boolean} fromStart  the first `read()` gives the run from its start, not from the open box
 */
function runHistory(backlogDir, item, fromStart) {
  /** @type {Map<string, ReturnType<typeof jsonlTail>>} each followed day file's path → its tail */
  const tails = new Map();
  /** @type {string|null} the current run */
  let run = null;
  /** @type {string|null} a run whose `run_start` the reader passes over records to reach */
  let skipTo = null;
  /** The first day file that the reader follows. */
  let firstDay = '';
  const days = historyDays(backlogDir);
  const holder = itemHolder(backlogDir, item);
  if (holder !== null) {
    for (const { day, path } of [...days].reverse()) {
      const chunk = jsonlTail(path).read();
      const records = chunk === null ? [] : fitting(chunk).good;
      const start = records.findLast((r) => r.kind === 'run_start' && r.item === item);
      if (start === undefined) continue;
      // The holder's run only: the run_start of another process is of an earlier run.
      if (idPid(start.run) === holder) [run, skipTo, firstDay] = [start.run, start.run, day];
      break;
    }
  }
  if (run === null && days.length > 0) {
    // No run to start from: the newest day file is followed from its end.
    const { day, path } = /** @type {{ day: string, path: string }} */ (days.at(-1));
    const tail = jsonlTail(path);
    tail.read();
    tails.set(path, tail);
    firstDay = day;
  }

  /** @type {string|null} the box of the run that has started and not ended */
  let openBox = null;
  /** @type {Map<string, any>} each command start of the run, by `id`, until its end line */
  const starts = new Map();
  /** @type {Set<string>} the ids of the command starts that the watch gave */
  const given = new Set();
  let firstRead = true;

  /** The history record `r` when it is one of the run, else null. It follows the run and its open box. */
  const accept = (/** @type {any} */ r) => {
    if (skipTo !== null) {
      if (r.kind === 'run_start' && r.run === skipTo) skipTo = null;
      return null;
    }
    if (r.kind === undefined) return starts.has(r.id) ? r : null;
    if (r.item !== item) return null;
    if (r.kind === 'run_start') {
      if (r.run !== run) [run, openBox] = [r.run, null];
      return null;
    }
    if (!BOX_KINDS.has(r.kind)) return null;
    run ??= r.run;
    if (r.run !== run) return null;
    if (r.kind === 'box_start') openBox = r.box;
    if (r.kind === 'box_end') openBox = null;
    if (r.kind === 'command_start') starts.set(r.id, r);
    return r;
  };

  /** The watch record of the run's history record `r`, or none for an end line whose start it did not give. */
  const toRecord = (/** @type {any} */ r) => {
    /** @type {WatchRecord[]} */
    const out = [];
    if (r.kind === undefined) {
      const start = starts.get(r.id);
      starts.delete(r.id);
      if (given.delete(r.id)) {
        out.push({
          kind: 'command_end',
          level: 2,
          exited: exitText(r),
          at: new Date(Date.parse(start.at) + r.ms).toISOString(),
          id: r.id,
          command_line: commandLine(r.argv),
          exit: r.exit,
          signal: r.signal,
          ms: r.ms,
          took: took(r.ms),
        });
      }
    } else if (r.kind === 'command_start') {
      given.add(r.id);
      out.push({ kind: 'command_start', level: 2, command: commandLine(r.argv), at: r.at, id: r.id, cwd: r.cwd });
    } else if (r.kind === 'message') {
      out.push({ kind: 'message', level: 2, message: r.text, at: r.at });
    } else if (r.kind === 'box_start') {
      out.push({ kind: 'box_start', level: 1, entered: r.box, at: r.at });
    } else if (r.kind === 'child_start') {
      out.push({ kind: 'child_start', level: 1, started: r.child, at: r.at, child: r.child });
    } else if (r.kind === 'child_end') {
      const { child, at, status, run_state, exit, signal } = r;
      out.push({ kind: 'child_end', level: 1, ended: child, at, child, status, run_state, exit, signal });
    } else {
      const { box: left, at, outcome, ms, note } = r;
      out.push({ kind: 'box_end', level: 1, left, at, outcome, ms, took: took(ms), ...(note && { note }) });
    }
    return out;
  };

  return {
    boxOpen: () => openBox !== null,
    /** @returns {WatchRecord[]} */
    read: () => {
      for (const { day, path } of historyDays(backlogDir)) {
        if (day >= firstDay && !tails.has(path)) tails.set(path, jsonlTail(path));
      }
      const got = [];
      // In date order: a Map keeps the order of its keys, and each new day file comes after the others.
      for (const [path, tail] of tails) {
        const chunk = tail.read();
        if (chunk === null) continue;
        const { good, bad } = fitting(chunk);
        warnSkipped(path, chunk.skipped);
        warnSkipped(path, bad, 'not valid by history-line.schema.json');
        for (const r of good) {
          const own = accept(r);
          if (own !== null) got.push(own);
        }
      }
      let from = 0;
      if (firstRead && !fromStart) {
        from = openBox === null ? got.length : got.findLastIndex((r) => r.kind === 'box_start');
      }
      firstRead = false;
      return got.slice(from).flatMap(toRecord);
    },
  };
}

/**
 * The records that the session follows give, until the watch yields them. `wait(ms)`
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
 * Follow the run of the item `id` until no process holds it (F-157 D5; F-225 D11). It gives the
 * history records of the run, a `box` record for each session that `state.json` names, the
 * session's `text` and `tool` events, a `held` record for each time the run is held, and, last,
 * `{ kind: 'end', level: 1, run }` with the run state as `readRunState` reads it. An item that no
 * process holds at the start gives only the `end` record. A follow that throws prints one warning
 * line on stderr, and the watch goes on.
 * @param {{ config: import('../config/load.js').Configuration, backlogDir: string }} ctx
 * @param {string} id  the item, as typed
 * @param {{ fromStart?: boolean, pollMs?: number }} [options]  `fromStart`: the run from its first
 *   box, and the first session from its start, not its last `FOLLOW_LAST` events
 * @returns {AsyncGenerator<WatchRecord>}
 * @throws {Error} when the backlog has no item `id`
 */
export async function* watchItem(ctx, id, { fromStart = false, pollMs = WATCH_POLL_MS } = {}) {
  const item = existingItem(ctx, id);
  const step = /** @type {any} */ ({ ...ctx, id: item.id, repos: repoContexts({ ...ctx, id: item.id }) });
  const queue = recordQueue();
  /** @type {{ session: Session, stop: () => Promise<void> }|null} */
  let current = null;
  /** @type {Session[]} the sessions whose box ended, which are not followed again until it starts again */
  let ended = [];
  /** @type {string|null} the held run state that the watch gave last, until the run state is no longer held */
  let heldGiven = null;
  // Whether the watch followed a session already: every later one is followed from its start.
  let followedOne = false;

  /** Follow `session` into the queue until `stop()`, which resolves once its last events are in. */
  const follow = (/** @type {Session} */ session) => {
    const controller = new AbortController();
    const done = (async () => {
      try {
        const events = followSession(step, session, {
          fromStart: followedOne || fromStart,
          signal: controller.signal,
        });
        for await (const event of events) queue.push({ kind: event.kind, level: 2, ...event });
      } catch (e) {
        warn(`cannot follow the ${session.profile} session ${session.id}: ${/** @type {Error} */ (e).message}`);
      }
    })();
    followedOne = true;
    return {
      session,
      stop: async () => {
        controller.abort();
        await done;
      },
    };
  };
  /** End the follow of the current session, once its last events are in the queue. */
  const stop = async () => {
    if (current !== null) await current.stop();
    current = null;
  };

  if (liveHolder(ctx.backlogDir, item.id) === null) {
    yield { kind: 'end', level: 1, run: readRunState(ctx, item.id, readState(ctx, item)) };
    return;
  }
  const history = runHistory(ctx.backlogDir, item.id, fromStart);
  try {
    for (;;) {
      const holding = liveHolder(ctx.backlogDir, item.id) !== null;
      const state = /** @type {import('./run-state.js').State} */ (readState(ctx, item));
      // Read after the state, so the history holds each record written before it.
      const records = history.read();
      const named = state.session && !ended.some((s) => sameSession(s, state.session)) ? state.session : undefined;
      // A session that `state.json` replaced or cleared ends its follow, once its last events are given.
      if (current !== null && !sameSession(current.session, named)) {
        await stop();
        yield* queue.take();
      }
      for (const record of records) {
        if (record.kind === 'box_end') {
          // The session of the box gives its last events before the box's end, also one not followed yet.
          if (current === null && named?.box === record.left) {
            yield { kind: 'box', level: 2, box: named.box, profile: named.profile, session: named.id };
            current = follow(named);
          }
          if (current?.session.box === record.left) {
            ended.push(current.session);
            await stop();
          }
          yield* queue.take();
        }
        if (record.kind === 'box_start') ended = ended.filter((s) => s.box !== record.entered);
        yield record;
      }
      const held = HELD_KINDS.has(parseRun(state.run).kind) ? state.run : null;
      if (held === null) heldGiven = null;
      else if (held !== heldGiven && !history.boxOpen()) {
        heldGiven = held;
        yield { kind: 'held', level: 1, held };
      }
      if (named !== undefined && current === null && !ended.some((s) => sameSession(s, named))) {
        yield { kind: 'box', level: 2, box: named.box, profile: named.profile, session: named.id };
        current = follow(named);
      }
      if (!holding) {
        await stop();
        yield* queue.take();
        yield { kind: 'end', level: 1, run: readRunState(ctx, item.id, state) };
        return;
      }
      const until = Date.now() + pollMs;
      for (let left = pollMs; left > 0; left = until - Date.now()) {
        await queue.wait(left);
        yield* queue.take();
      }
    }
  } finally {
    await stop();
  }
}
