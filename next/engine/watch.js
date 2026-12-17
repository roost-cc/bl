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
 *   it after it took the lock (the run id names its pid and starts with the
 *   time it was made); else the watch goes on from where its search read the
 *   newest day file, and starts with the next record. A read ends with a pass
 *   over the day files that finds nothing new, and a command's end line comes
 *   before the `box_end` of its box. The watch reads each day file from that run's day on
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
 *   again until its box starts again. When the same read holds a later visit
 *   to that box, the session is that visit's, and is given after its start. With `verbose` 1 or more, the follow
 *   gives each tool call's `call` id and a `result` record for each tool
 *   call's result (F-225 Decision A6).
 * - **Output** (`verbose` 1 or more; F-225 D6). For each command start that it
 *   gives, the watch follows the command's `.out` and `.err` files
 *   (`followLines`) and gives an `output` record for each line. A command
 *   whose start the first read gives starts with the last `FOLLOW_LAST` lines
 *   of each file, unless `fromStart`; every later one is followed from its
 *   start. The command's end, its box's end or the end of the watch ends the
 *   follow, once its last lines, an unended one too, are given: they come
 *   before the end. A file that is missing or empty gives nothing.
 * - **Held.** Each time the run state changes to `waiting`, `gated` or
 *   `gated before`, the watch gives one `held` record with it, once no box is
 *   open: after the `box_end` before it. A box that starts in between gives
 *   the next hold again, also the same one. A box still open after
 *   `LOST_BOX_END_POLLS` polls of a held run state lost its `box_end`, and
 *   the hold is given (F-225 D13).
 * - **The end.** When no process holds the item lock or the item's session
 *   lock, the watch ends the follow, gives the events and records still in the
 *   files, and gives the `end` record with the run state, which is
 *   `interrupted: <box>` for a killed holder. An item that no process holds at
 *   the start gives only the `end` record.
 *
 * Each record has `kind`, `level` (1 for `box_start`, `box_end`, `held`,
 * `child_start`, `child_end` and `end`, 3 for `output` and `result`, 2 for the rest) and
 * one key that only its kind has (F-225 D10). The watch takes no lock and
 * writes nothing.
 */

import { historyDays, idPid, outputBase, outputFiles } from '../lib/command-history.js';
import { FOLLOW_LAST, followLines, jsonlTail } from '../lib/follow.js';
import { holderFileOf } from '../lib/kernel-lock.js';
import { itemLockPath, liveHolder } from '../lib/lock.js';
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
 *   | (Exclude<import('../adapters/index.js').FollowEvent, { kind: 'result' }> & { level: 2 })
 *   | (Extract<import('../adapters/index.js').FollowEvent, { kind: 'result' }> & { level: 3 })
 *   | { kind: 'command_start', level: 2, command: string, at: string, id: string, cwd: string }
 *   | { kind: 'command_end', level: 2, exited: string, at: string, id: string, command_line: string,
 *       exit: number|null, signal: string|null, ms: number, took: string }
 *   | { kind: 'message', level: 2, message: string, at: string }
 *   | { kind: 'output', level: 3, output: { id: string, stream: 'stdout'|'stderr', text: string } }} WatchRecord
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
 * A recorded command as one line, never empty: the line of `sh -c <line>`, else each word of
 * `argv` as the shell reads it (`shellWord`), also for an empty line.
 * @param {string[]} argv
 */
export const commandLine = (argv) =>
  argv.length === 3 && argv[0] === 'sh' && argv[1] === '-c' && argv[2] !== '' ? argv[2] : argv.map(shellWord).join(' ');

/**
 * How a recorded command ended, never empty: `exit 0`, `signal SIGTERM`, or `did not start`.
 * @param {{ exit: number|null, signal: string|null }} end
 */
const exitText = ({ exit, signal }) =>
  signal !== null ? `signal ${signal}` : exit !== null ? `exit ${exit}` : 'did not start';

/**
 * The records of a chunk of the day file `path` that pass `history-line.schema.json`
 * (`historyLineFaults`), the check of `readHistory`. Stderr says how many lines of the chunk
 * were left out because they are not JSON or fail the schema (`warnSkipped`, F-225 D13).
 * @param {string} path
 * @param {{ records: unknown[], skipped: number } | null} chunk
 * @returns {any[]}
 */
function goodRecords(path, chunk) {
  if (chunk === null) return [];
  const good = chunk.records.filter((r) => historyLineFaults(r).length === 0);
  warnSkipped(path, chunk.skipped);
  warnSkipped(path, chunk.records.length - good.length, 'not valid by history-line.schema.json');
  return good;
}

/**
 * How many polls in a row the run state may be held while a box is open, before the watch takes
 * the box's `box_end` as lost (F-225 D13).
 */
const LOST_BOX_END_POLLS = 20;

/**
 * The records of the item's current run in the command history (F-225 D11, Decision A5): each
 * `read()` gives the watch records of what was appended since the last one. The current run is
 * the one of the newest `run_start` of the item when the process that holds its item lock wrote
 * it after it took the lock (`idPid` of the run is the holder's pid, and the run id, which starts
 * with the time it was made, is not older than the lock), and then each later `run_start` of the
 * item. With no such run, for example before the holder writes its `run_start` or when it could
 * not, the reader goes on from where the start search read the newest day file to, and takes the
 * run of the first record of the item (F-225 D13). `boxOpen()` says whether a box of the run has
 * started and not ended, as far as the reads went; a record of a box opens it, also when its
 * `box_start` is missing. `closeBox()` takes the open box as ended, when its `box_end` is lost.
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
  const holder = holderFileOf(itemLockPath(backlogDir, item));
  /**
   * The day files that the start search read, newest first.
   * @type {{ path: string, tail: ReturnType<typeof jsonlTail>, chunk: ReturnType<ReturnType<typeof jsonlTail>['read']> }[]}
   */
  const searched = [];
  for (const { day, path } of holder === null ? [] : [...days].reverse()) {
    const tail = jsonlTail(path);
    const chunk = tail.read();
    searched.push({ path, tail, chunk });
    const start = (chunk?.records ?? []).findLast(
      (/** @type {any} */ r) => historyLineFaults(r).length === 0 && r.kind === 'run_start' && r.item === item,
    );
    if (start === undefined) continue;
    // The holder's run only: a run_start of another process, or of this pid before it took the
    // lock, is of an earlier run. A run id starts with its time, so it sorts as that time.
    const pid = holder !== null && idPid(start.run) === holder.pid;
    if (pid && holder.since !== null && start.run >= holder.since)
      [run, skipTo, firstDay] = [start.run, start.run, day];
    break;
  }
  if (run === null && days.length > 0) {
    // No run to start from: the newest day file is followed from where the search read it to, so a
    // record appended after that read is not lost. The lines that the search read are not read
    // again, so stderr counts their faults now.
    const { day, path } = /** @type {{ day: string, path: string }} */ (days.at(-1));
    if (searched.length === 0) {
      const tail = jsonlTail(path);
      searched.push({ path, tail, chunk: tail.read() });
    }
    tails.set(path, searched[0].tail);
    firstDay = day;
    for (const { path: read, chunk } of searched) goodRecords(read, chunk);
  }

  /** @type {string|null} the box of the run that has started and not ended */
  let openBox = null;
  /** @type {Map<string, any>} each command start of the run, by `id`, until its end line */
  const starts = new Map();
  /** @type {Set<string>} the ids of the command starts that the watch gave */
  const given = new Set();
  let firstRead = true;

  /** The box of the run's history record `r`: an end line's is the box of its command start. */
  const boxOf = (/** @type {any} */ r) => (r.kind === undefined ? starts.get(r.id)?.box : r.box);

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
    // A record of a box opens it, also when its box_start could not be written (F-225 D13).
    openBox = r.kind === 'box_end' ? null : r.box;
    if (r.kind === 'command_start') starts.set(r.id, r);
    return r;
  };

  /**
   * The run's records `got` of one read, with each command's end line before the `box_end` of
   * its box: a command that started on an earlier day writes its end line to that day's file,
   * which the read may reach after the newer file that holds the `box_end` (F-225 D11).
   * @param {any[]} got
   */
  const endsFirst = (got) => {
    const moved = new Set();
    return got.flatMap((r, i) => {
      if (moved.has(r)) return [];
      if (r.kind !== 'box_end') return [r];
      const ends = got.slice(i + 1).filter((e) => e.kind === undefined && !moved.has(e) && boxOf(e) === r.box);
      for (const e of ends) moved.add(e);
      return [...ends, r];
    });
  };

  /** The watch record of the run's history record `r`, or none for an end line whose start it did not give. */
  const toRecord = (/** @type {any} */ r) => {
    /** @type {WatchRecord[]} */
    const out = [];
    if (r.kind === undefined) {
      const start = starts.get(r.id);
      starts.delete(r.id);
      // The schema bounds `ms` only from below: an end past the last time a Date holds is left out.
      const end = new Date(Date.parse(start.at) + r.ms);
      if (Number.isNaN(end.getTime())) {
        if (given.delete(r.id)) warn(`the command history: the end line of ${r.id} has no valid time; left out`);
      } else if (given.delete(r.id)) {
        out.push({
          kind: 'command_end',
          level: 2,
          exited: exitText(r),
          at: end.toISOString(),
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
    closeBox: () => {
      openBox = null;
    },
    /** @returns {WatchRecord[]} */
    read: () => {
      /** @type {any[]} */
      const got = [];
      // Each pass reads every day file; the read ends with a pass that finds nothing new, so
      // every file was read as it was at one instant: no record of an older file is missed
      // while a later record of a newer file is given (F-225 D11).
      for (let fresh = true; fresh;) {
        fresh = false;
        for (const { day, path } of historyDays(backlogDir)) {
          if (day >= firstDay && !tails.has(path)) tails.set(path, jsonlTail(path));
        }
        // In date order: a Map keeps the order of its keys, and each new day file comes after the others.
        for (const [path, tail] of tails) {
          const chunk = tail.read();
          if (chunk === null || chunk.records.length + chunk.skipped === 0) continue;
          fresh = true;
          for (const r of goodRecords(path, chunk)) {
            const own = accept(r);
            if (own !== null) got.push(own);
          }
        }
      }
      const ordered = endsFirst(got);
      let from = 0;
      if (firstRead && !fromStart) {
        // The open box from its box_start, or, when that is missing, from its first record.
        from = ordered.length;
        while (openBox !== null && from > 0) {
          const r = ordered[from - 1];
          if (r.kind === 'box_end' || boxOf(r) !== openBox) break;
          from -= 1;
          if (r.kind === 'box_start') break;
        }
      }
      firstRead = false;
      return ordered.slice(from).flatMap(toRecord);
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
 * session's `text` and `tool` events, with `verbose` the `output` records of each command and the
 * `result` records of each tool call, a
 * `held` record for each time the run is held, and, last,
 * `{ kind: 'end', level: 1, run }` with the run state as `readRunState` reads it. An item that no
 * process holds at the start gives only the `end` record. A follow that throws prints one warning
 * line on stderr, and the watch goes on.
 * @param {{ config: import('../config/load.js').Configuration, backlogDir: string }} ctx
 * @param {string} id  the item, as typed
 * @param {{ fromStart?: boolean, verbose?: number, pollMs?: number }} [options]  `fromStart`: the run
 *   from its first box, and the first session from its start, not its last `FOLLOW_LAST` events;
 *   `verbose`: how many times `-v` was given, and from 1 on the `output` and `result` records
 * @returns {AsyncGenerator<WatchRecord>}
 * @throws {Error} when the backlog has no item `id`
 */
export async function* watchItem(ctx, id, { fromStart = false, verbose = 0, pollMs = WATCH_POLL_MS } = {}) {
  const item = existingItem(ctx, id);
  const step = /** @type {any} */ ({ ...ctx, id: item.id, repos: repoContexts({ ...ctx, id: item.id }) });
  const queue = recordQueue();
  /** @type {{ session: Session, stop: () => Promise<void> }|null} */
  let current = null;
  /** @type {Session[]} the sessions whose box ended, which are not followed again until it starts again */
  let ended = [];
  /** @type {string|null} the held run state that the watch gave last, until it is no longer held or a box starts */
  let heldGiven = null;
  // How many polls in a row the run state was held while a box was open.
  let heldOpen = 0;
  // Whether the watch followed a session already: every later one is followed from its start.
  let followedOne = false;
  /** @type {Map<string, () => Promise<void>>} each followed command's id → the stop of its output follow */
  const outputs = new Map();

  /**
   * Push each record of `records(signal)` into the queue until the returned stop, which resolves
   * once the last one is in. A follow that throws gives one warning line about `what`.
   * @param {(signal: AbortSignal) => AsyncIterable<WatchRecord>} records
   * @param {string} what
   */
  const into = (records, what) => {
    const controller = new AbortController();
    const done = (async () => {
      try {
        for await (const record of records(controller.signal)) queue.push(record);
      } catch (e) {
        warn(`cannot follow ${what}: ${/** @type {Error} */ (e).message}`);
      }
    })();
    return async () => {
      controller.abort();
      await done;
    };
  };

  /** Follow `session` into the queue until `stop()`, which resolves once its last events are in. */
  const follow = (/** @type {Session} */ session) => {
    const opts = { fromStart: followedOne || fromStart, results: verbose > 0 };
    followedOne = true;
    return {
      session,
      stop: into(async function* (signal) {
        for await (const event of followSession(step, session, { ...opts, signal })) {
          yield /** @type {WatchRecord} */ ({ kind: event.kind, level: event.kind === 'result' ? 3 : 2, ...event });
        }
      }, `the ${session.profile} session ${session.id}`),
    };
  };
  /** End the follow of the current session, once its last events are in the queue. */
  const stop = async () => {
    if (current !== null) await current.stop();
    current = null;
  };

  /**
   * Follow both output files of the recorded command `command` into the queue, as `output`
   * records, each file from its last `last` lines (F-225 D6, Decision A5).
   * @param {string} command  the command's id
   * @param {number} last
   */
  const followOutput = (command, last) => {
    const files = Object.entries(outputFiles(outputBase(ctx.backlogDir, command)));
    const stops = files.map(([stream, path]) =>
      into(async function* (signal) {
        for await (const text of followLines(path, { last, signal, intervalMs: pollMs })) {
          yield { kind: 'output', level: 3, output: { id: command, stream, text } };
        }
      }, path),
    );
    outputs.set(command, async () => {
      await Promise.all(stops.map((s) => s()));
    });
  };
  /**
   * End the output follow of the command `command`, or of every command, once the last lines are in the queue.
   * @param {string} [command]
   */
  const stopOutput = async (command) => {
    for (const [id, stopOne] of outputs) {
      if (command !== undefined && id !== command) continue;
      outputs.delete(id);
      await stopOne();
    }
  };

  if (liveHolder(ctx.backlogDir, item.id) === null) {
    yield { kind: 'end', level: 1, run: readRunState(ctx, item.id, readState(ctx, item)) };
    return;
  }
  const history = runHistory(ctx.backlogDir, item.id, fromStart);
  try {
    for (let firstRead = true; ; firstRead = false) {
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
      for (const [i, record] of records.entries()) {
        // A command's last lines of output come before its end, and the end of its box ends the follow.
        if (record.kind === 'command_end' || record.kind === 'box_end') {
          await stopOutput(record.kind === 'command_end' ? record.id : undefined);
          yield* queue.take();
        }
        if (record.kind === 'box_end') {
          // The session of the box gives its last events before the box's end, also one not followed
          // yet. A later visit to the box in this read owns the session: a flow can go back to a box.
          const visitedAgain = records.slice(i + 1).some((r) => r.kind === 'box_start' && r.entered === record.left);
          if (current === null && named?.box === record.left && !visitedAgain) {
            yield { kind: 'box', level: 2, box: named.box, profile: named.profile, session: named.id };
            current = follow(named);
          }
          if (current?.session.box === record.left) {
            ended.push(current.session);
            await stop();
          }
          yield* queue.take();
        }
        if (record.kind === 'box_start') {
          ended = ended.filter((s) => s.box !== record.entered);
          // A box that starts proves that the run went on: the next hold is given again, also the same one.
          heldGiven = null;
        }
        yield record;
        // A command that the watch joins in its first read starts with its last lines (Decision A5).
        if (record.kind === 'command_start' && verbose > 0) {
          followOutput(record.id, firstRead && !fromStart ? FOLLOW_LAST : Infinity);
        }
      }
      const held = HELD_KINDS.has(parseRun(state.run).kind) ? state.run : null;
      // The box commit writes the held run state just before the box_end. A box still open after
      // many polls of a held run state lost its box_end (F-225 D13), and the hold is given.
      heldOpen = held !== null && history.boxOpen() ? heldOpen + 1 : 0;
      if (heldOpen >= LOST_BOX_END_POLLS) history.closeBox();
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
        await stopOutput();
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
    await stopOutput();
    await stop();
  }
}
