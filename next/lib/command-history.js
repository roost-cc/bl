/**
 * command-history.js — the command history recorder (F-175 D2, D5;
 * `docs/bl-refactor/history.md`, "Command history" to "Reading the history").
 *
 * `bl` records each child process it starts that changes the state of the
 * system: a start record and an end line per child, and the child's output in
 * files of its own. Beside them, the history holds the records of a run, its
 * boxes, their progress messages and their child runs (F-225 D9). Agents, the
 * operator and `bl watch` read them to see what `bl` did and does.
 *
 * **Where it lives.** The history is under the gitignored `.bl/` of the
 * backlog clone, one file per UTC day, next to that day's output files:
 *
 * ```
 * <backlog>/.bl/history/
 *   2026-11-13.jsonl          that day's history lines (mode 0600)
 *   2026-11-13/<id>.out       stdout of one recorded command (mode 0600)
 *   2026-11-13/<id>.err       stderr of one recorded command (mode 0600)
 *   .swept                    the time of the last sweep (mode 0600)
 * ```
 *
 * The history directory and the day directories have mode 0700. Each path
 * gets its mode also when it already exists with another. An empty output
 * file is deleted after the child exits.
 *
 * **The id** is `<start time, ISO 8601 UTC>-<bl pid>-<nn>`, for example
 * `2026-11-13T22:41:07.123Z-48211-00`. `nn` counts the commands and runs that
 * this process started in the same millisecond, from `00` (a run id, `runId`,
 * has the same form); at `99` the next id waits for
 * the next millisecond (D-803). The child's output goes to the files of its
 * id from the moment it starts, so an agent can watch a running command.
 *
 * **The records.** Each line of a day file is one JSON object, written in one
 * append, so several processes can append to one day file at once. An append
 * that fails or writes only part of the line is not repaired (D-806): a torn
 * line joins the line appended after it, and a reader skips the joined line
 * and says on stderr how many it skipped. A line with no `kind` is a
 * command's end line (below). Every other line has a `kind` and `at` (the UTC
 * time of the write), and `history-line.schema.json` defines the fields of
 * each kind (F-225 D9):
 *
 * | `kind`          | written by                       | fields beside `kind` and `at`                     |
 * | --------------- | -------------------------------- | ------------------------------------------------- |
 * | `run_start`     | the runner, holding the lock     | `run`, `item`                                     |
 * | `box_start`     | the runner, before the step      | `run`, `item`, `box`                              |
 * | `box_end`       | the runner, after the box commit | `run`, `item`, `box`, `outcome`, `ms`, `note`?    |
 * | `command_start` | `recorded`, before the child     | `id`, `cwd`, `argv`; in a box `run`, `item`, `box` |
 * | `message`       | `progress`, in a box             | `run`, `item`, `box`, `text`                      |
 * | `child_start`   | `run_children`                   | `run`, `item`, `box`, `child`                     |
 * | `child_end`     | `run_children`                   | as `child_start`; `status`, `run_state`, `exit`,  |
 * |                 |                                  | `signal`                                          |
 *
 * The runner writes its records through `historyRecord`, and `run_children`
 * writes its records through `boxRecord`.
 * Each write goes through one append, which first checks the line with the
 * recorder's `check`, the reader's check. If the check fails, `bl` writes
 * nothing; if the append fails, it writes nothing or a part of the line (a
 * torn line, above). In both cases `bl` says so on stderr, and the caller
 * goes on.
 *
 * **The end line** is written after the child exits. A reader joins it to
 * the child's `command_start` by `id`. Its fields, in this order: `id`,
 * `bl` (the top-level `bl` argv), `cwd`, `argv`
 * (a shell line is `["sh", "-c", "<line>"]`), `exit` (the status, `null`
 * when the child could not start or a signal ended it), `signal`, `ms` (the
 * wall time, from the monotonic clock), and `items` (the items the command worked for, F-175 Decision
 * A1) only when there are any. A `spawn` that throws or rejects gets a line
 * with `exit` `null` too. If the line cannot be written, `bl` says so on
 * stderr, with the output files' base path, and the child's result is
 * returned as it is, also when that warning cannot be written. The order of
 * lines in a file is not defined: `sort` of the command lines on the id gives
 * one process's start order. The records of a run, its boxes and its messages
 * have no command id, so a sort of a whole day file does not order them. A child that outlives a killed `bl` has
 * a start record, output files and no end line.
 *
 * **The context.** One `AsyncLocalStorage` holds the recorder of the running
 * command, its current items and its current box:
 *
 * - `withRecorder({ backlogDir, keepDays, bl, check }, fn)` runs `fn` with recording
 *   on. `check` is the store's `historyLineFaults`, and it must be given. Outside it nothing is recorded, so a test that calls the store or the
 *   runner directly writes no history. The state is per call: an in-process
 *   test of `main` leaves none behind.
 * - `recorderKeepDays()` gives the current recorder's `keepDays`, or undefined
 *   outside `withRecorder`.
 * - `recordingFor(items, fn)` runs `fn` with `items` added to the current
 *   items, without repeats. It keeps the current box.
 * - `inBox({ run, item, box }, fn)` runs `fn` with that box as the current
 *   box; `outsideBox(fn)` runs `fn` with no box. Both keep the items. A
 *   command's start record names the current box, if there is one.
 * - `recorded(argv, cwd, spawn)` records one child: `spawn(base)` starts it,
 *   with `base` the path of its output files without the extension (the
 *   `keep` option of `child-stdio.js`). Outside `withRecorder` it calls
 *   `spawn(undefined)`.
 * - `historyRecord(record)` appends one record with `at` added. Outside
 *   `withRecorder` it writes nothing.
 * - `boxRecord(record)` appends `record` with the current box's `run`, `item`
 *   and `box`. With no box it writes nothing.
 * - `progress(text)` appends a `message` record of the current box
 *   (`boxRecord`). It prints nothing on the terminal.
 * - `runId()` gives a new run id, from the same counter as the command ids.
 *
 * **The sweep** runs in the first write of a `withRecorder`, at most once in
 * 24 hours (the `.swept` stamp); a sweep that throws stops a `recorded` call
 * before the child starts, and the next write tries it again. It deletes
 * whole day files and day directories more than `keepDays` days before today
 * (UTC), never today's. `keepDays` is `backlog.yaml`'s `history.keep_days`,
 * which has no fallback in the code: without it `recorded` stops the command
 * before the child starts, and `historyRecord` warns and writes nothing.
 *
 * **Reading the history.** There is no verb for the whole history (D-804);
 * `historyFiles` serves `bl history <id> --commands`, through `readHistory`
 * of `store/history.js`, which skips a line that is not JSON and checks
 * each other line; `bl history --commands` shows only the end lines. A
 * reader opens the files
 * with `jq`, `grep` and `cat`:
 *
 * - `jq -c 'select(.kind == null and .exit != 0)' .bl/history/2026-11-13.jsonl` lists failed commands;
 * - `grep -h -- '-48211-' .bl/history/*.jsonl` lists every record of one `bl`
 *   invocation: each command's start record and end line, and each record of
 *   its runs, whose `run` id names the same pid;
 * - `cat .bl/history/2026-11-13/<id>.err` prints one command's stderr.
 *
 * **What to record** (`history.md`, "What is recorded"): a child that changes
 * state, never an agent session or a pure query. The call sites decide; this
 * module records what it is given.
 */

import { AsyncLocalStorage } from 'async_hooks';
import {
  chmodSync,
  closeSync,
  fchmodSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeSync,
} from 'fs';
import { join } from 'path';

/** The history's directory, relative to the backlog clone. */
const HISTORY_DIR = join('.bl', 'history');

const DAY_MS = 24 * 60 * 60 * 1000;

/** A day file (`2026-11-13.jsonl`) or day directory (`2026-11-13`) of the history. */
const DAY_ENTRY = /^(\d{4}-\d{2}-\d{2})(\.jsonl)?$/;

/**
 * @typedef {(line: unknown) => Array<{ path: string, rule: string, message: string }>} LineCheck
 *   the faults of a history line, as the reader finds them (`historyLineFaults` in `store/history.js`)
 * @typedef {{ backlogDir: string, keepDays: unknown, bl: string[], check: LineCheck, swept: boolean }} Recorder
 * @typedef {{ run: string, item: string, box: string }} Box
 *   `run` is the run's id, in the form of a command id; `box` is the box's path in the item's flow,
 *   for example `prepare` or `merge_unit/merge`
 * @typedef {{ recorder: Recorder, items: string[], box?: Box }} RecordingContext
 * @typedef {{ id: string, bl: string[], cwd: string, argv: string[], exit: number | null,
 *   signal: string | null, ms: number, items?: string[] }} HistoryLine
 *   a command's end line
 * @typedef {{ kind: 'run_start' | 'box_start' | 'box_end' | 'command_start' | 'message' |
 *   'child_start' | 'child_end', [field: string]: unknown }} NewRecord
 *   a record as a writer gives it, without `at`
 * @typedef {NewRecord & { at: string }} HistoryRecord  a record with a `kind`, as the history holds it
 */

/** @type {AsyncLocalStorage<RecordingContext>} */
const context = new AsyncLocalStorage();

/** The millisecond of the last id, and how many ids this process made in it. */
let lastMs = -1;
let countInMs = 0;

/**
 * The fault of `history.keep_days` as the configuration gives it, or null: a
 * value that is not a whole number of at least 1 is not set. `recorded`
 * throws it, and `bl-validate` reports it (`history.md`, "Sweep").
 * @param {unknown} keepDays
 * @returns {string|null}
 */
export const keepDaysFault = (keepDays) =>
  Number.isInteger(keepDays) && /** @type {number} */ (keepDays) >= 1
    ? null
    : 'backlog.yaml: history.keep_days is not set';

/**
 * Run `fn` with recording on, for the backlog `backlogDir`.
 * @template T
 * @param {{ backlogDir: string, keepDays: unknown, bl: string[], check: LineCheck }} recorder
 *   `keepDays` is `history.keep_days` as the configuration gives it, checked
 *   when a child is recorded; `bl` is the top-level `bl` argv; `check` gives
 *   the faults of a line, and a line with a fault is not written (this layer
 *   may not import the schema, so the caller gives the store's check,
 *   `historyLineFaults`)
 * @param {() => T} fn
 * @returns {T}
 * @throws {TypeError} when `check` is not a function: every record goes through the reader's check
 */
export function withRecorder({ backlogDir, keepDays, bl, check }, fn) {
  if (typeof check !== 'function') throw new TypeError('withRecorder needs the check of a history line');
  return context.run({ recorder: { backlogDir, keepDays, bl, check, swept: false }, items: [] }, fn);
}

/**
 * The `keepDays` of the current recorder, as `withRecorder` got it, or
 * undefined outside `withRecorder`. `startPush` gives it to `bl-push`, so the
 * detached push records when its parent records (F-227 D4).
 * @returns {unknown}
 */
export const recorderKeepDays = () => context.getStore()?.recorder.keepDays;

/**
 * Run `fn` with `items` added to the current items, without repeats, and the
 * current box kept. Outside `withRecorder` it only runs `fn`.
 * @template T
 * @param {readonly string[]} items
 * @param {() => T} fn
 * @returns {T}
 */
export function recordingFor(items, fn) {
  const store = context.getStore();
  if (!store) return fn();
  return context.run({ ...store, items: [...new Set([...store.items, ...items])] }, fn);
}

/**
 * Run `fn` with `{ run, item, box }` as the current box: each command start
 * record and each progress message names it. The items stay. Outside
 * `withRecorder` it only runs `fn`.
 * @template T
 * @param {Box} box
 * @param {() => T} fn
 * @returns {T}
 */
export function inBox({ run, item, box }, fn) {
  const store = context.getStore();
  if (!store) return fn();
  return context.run({ ...store, box: { run, item, box } }, fn);
}

/**
 * Run `fn` with no current box, for the commands that `bl` runs for its own
 * bookkeeping (F-225 Decision A2). The items stay.
 * @template T
 * @param {() => T} fn
 * @returns {T}
 */
export function outsideBox(fn) {
  const store = context.getStore();
  if (!store?.box) return fn();
  const { box: _box, ...outside } = store;
  return context.run(outside, fn);
}

/**
 * Append `record` to today's day file, with `at`, the time of the write, after
 * its `kind`. Outside `withRecorder` it writes nothing. A record that cannot
 * be written gives a warning on stderr; it never throws.
 * @param {NewRecord} record
 */
export function historyRecord(record) {
  const store = context.getStore();
  if (!store) return;
  const now = Date.now();
  const what = `${record.kind} record`;
  let file;
  try {
    ({ file } = prepared(store.recorder, now));
  } catch (e) {
    warn(what, e);
    return;
  }
  // The time of the write wins over an `at` that the caller gives.
  const { at: _at, ...fields } = record;
  append(store.recorder, file, { kind: record.kind, at: new Date(now).toISOString(), ...fields }, what);
}

/**
 * Append `record` with the current box's `run`, `item` and `box`
 * (`historyRecord`). With no box, or outside `withRecorder`, it writes
 * nothing.
 * @param {NewRecord} record
 */
export function boxRecord(record) {
  const box = context.getStore()?.box;
  if (box) historyRecord({ ...record, ...box });
}

/**
 * Report a progress message of the current box (F-225 D3): a `message`
 * record (`boxRecord`). It prints nothing on the terminal.
 * @param {string} text
 */
export const progress = (text) => boxRecord({ kind: 'message', text });

/**
 * Record one child. Its `command_start` record is appended first, with the
 * current box if there is one. `spawn(base)` starts it and returns its result,
 * or a promise of it; `base` is the path of its output files without
 * extension. After the result comes, an empty output file is deleted and the
 * end line is appended. Outside `withRecorder`, `spawn(undefined)` runs and
 * nothing is written.
 * @template {{ status?: number | null, signal?: string | null, error?: Error } | Promise<{ status?: number | null, signal?: string | null, error?: Error }>} R
 * @param {readonly string[]} argv  the command as an argument list
 * @param {string} cwd  the child's working directory
 * @param {(base: string | undefined) => R} spawn
 * @returns {R}
 */
export function recorded(argv, cwd, spawn) {
  const store = context.getStore();
  if (!store) return spawn(undefined);
  const { recorder, items, box } = store;
  const { id, started } = nextId();
  const { file } = prepared(recorder, started);
  const base = outputBase(recorder.backlogDir, id);
  const start = { kind: 'command_start', at: new Date(started).toISOString(), id, cwd, argv: argv.map(String) };
  append(recorder, file, { ...start, ...box }, `start record for ${base}`);
  // The wall time comes from the monotonic clock: a system clock set back
  // during the child would give a negative `ms`, which the reader rejects.
  const t0 = performance.now();

  const finish = (r) => {
    dropEmpty(base);
    /** @type {HistoryLine} */
    const line = {
      id,
      bl: recorder.bl,
      cwd,
      argv: argv.map(String),
      ...exitFields(r),
      ms: Math.round(performance.now() - t0),
    };
    if (items.length > 0) line.items = items;
    // The child ran: a lost line must not change its result, or a caller
    // would undo after a `git add` or report a commit that was made as failed.
    append(recorder, file, line, `line for ${base}`);
    return r;
  };
  // A spawn that throws may have started the child or written output: its
  // line has exit null, as a child that could not start has.
  const failed = (e) => {
    finish({ error: e });
    throw e;
  };

  let result;
  try {
    result = spawn(base);
  } catch (e) {
    failed(e);
  }
  if (result instanceof Promise) return /** @type {R} */ (result.then(finish, failed));
  return finish(result);
}

/**
 * How a child process ended, as a history record holds it: `exit`, the status,
 * is null when the child could not start or a signal ended it; `signal` is the
 * signal, or null. A command's end line and a `child_end` record use it.
 * @param {{ status?: number | null, signal?: string | null, error?: Error }} result  a spawn's result
 * @returns {{ exit: number | null, signal: string | null }}
 */
export const exitFields = (result) => ({
  exit: result.error || result.signal ? null : (result.status ?? null),
  signal: result.signal ?? null,
});

/**
 * Make the history ready for a write at `now` (ms since the epoch): check
 * `keepDays`, make the history directory and the day directory, and sweep in
 * the first write of the recorder. A sweep that throws runs again in the next
 * write. It throws when `keepDays` is not set or a step fails.
 * @param {Recorder} recorder
 * @param {number} now
 * @returns {{ file: string }}  the day file of `now`
 */
function prepared(recorder, now) {
  const { keepDays } = recorder;
  const unset = keepDaysFault(keepDays);
  if (unset !== null) throw new Error(unset);
  const root = join(recorder.backlogDir, HISTORY_DIR);
  ownerOnlyDir(root);
  if (!recorder.swept) {
    // Set after the sweep, so a sweep that throws runs again in the next write.
    sweep(root, /** @type {number} */ (keepDays), now);
    recorder.swept = true;
  }
  const day = new Date(now).toISOString().slice(0, 10);
  ownerOnlyDir(dayDir(recorder.backlogDir, day));
  return { file: join(root, `${day}.jsonl`) };
}

/**
 * Append `record` to the day file `file` as one line. The line must first
 * pass the recorder's `check`, the check that the reader makes
 * (`historyLineFaults` in `store/history.js`): a line that fails is not
 * written, so one bad value of a caller cannot stop every reader. If the check
 * or the append fails, say on stderr that the history has no `what`, and go
 * on: the caller's work stands without its record (F-225 D13).
 * @param {Recorder} recorder
 * @param {string} file
 * @param {object} record
 * @param {string} what  the lost record, for example `line for <base>`
 */
function append(recorder, file, record, what) {
  try {
    const line = JSON.stringify(record);
    // The reader checks the parsed line, so the writer checks the same value.
    const faults = recorder.check(JSON.parse(line));
    if (faults.length > 0) {
      throw new Error(faults.map((f) => `${f.path || '/'}: ${f.rule}: ${f.message}`).join('; '));
    }
    writeOwnerOnly(file, 'a', `${line}\n`);
  } catch (e) {
    warn(what, e);
  }
}

/**
 * Say on stderr that the command history has no `what`. A warning that cannot
 * be written is lost too.
 * @param {string} what
 * @param {Error} e
 */
function warn(what, e) {
  try {
    process.stderr.write(`bl: the command history has no ${what}: ${e.message}\n`);
  } catch {
    // stderr is closed or broken: the caller's work still stands
  }
}

/**
 * The day files of the history of `backlogDir`, in date order: each one's
 * path and text. No history directory gives `[]`, and a day file that the sweep
 * of another process deletes after the listing is left out. The store parses
 * and checks the lines (`readHistory` in `store/history.js`).
 * @param {string} backlogDir
 * @returns {{ path: string, text: string }[]}
 */
export const historyFiles = (backlogDir) =>
  historyDays(backlogDir).flatMap(({ path }) => {
    try {
      return [{ path, text: readFileSync(path, 'utf8') }];
    } catch (e) {
      if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return [];
      throw e;
    }
  });

/**
 * The day files of the history of `backlogDir`, in date order: each one's
 * UTC day (`2026-11-13`) and path. No history directory gives `[]`. `bl watch`
 * follows them (F-225 D11).
 * @param {string} backlogDir
 * @returns {{ day: string, path: string }[]}
 */
export function historyDays(backlogDir) {
  const root = join(backlogDir, HISTORY_DIR);
  let names;
  try {
    names = readdirSync(root);
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  return names
    .sort()
    .map((name) => DAY_ENTRY.exec(name))
    .filter((match) => match?.[2])
    .map((match) => ({ day: match[1], path: join(root, match[0]) }));
}

/**
 * A new run id (F-225 D9): the next id, so a run's id has the form of a
 * command id and names this process.
 * @returns {string}
 */
export const runId = () => nextId().id;

/**
 * The next id and its start time. At the 101st id in one millisecond, it
 * waits for the next millisecond.
 * @returns {{ id: string, started: number }}
 */
function nextId() {
  let now = Date.now();
  if (now === lastMs && countInMs === 100) {
    while (now === lastMs) now = Date.now();
  }
  if (now !== lastMs) {
    lastMs = now;
    countInMs = 0;
  }
  const nn = String(countInMs++).padStart(2, '0');
  return { id: `${new Date(now).toISOString()}-${process.pid}-${nn}`, started: now };
}

/**
 * The base path of the output files of the recorded command `id`, without
 * extension: `<backlog>/.bl/history/<day>/<id>`, in the day directory of its
 * start time, which `id` begins with. The recorder gives it to the child as
 * its `keep`.
 * @param {string} backlogDir
 * @param {string} id
 */
export const outputBase = (backlogDir, id) => join(dayDir(backlogDir, id.slice(0, 10)), id);

/**
 * The day directory of `day` (`2026-11-13`) in the history of `backlogDir`:
 * it holds the output files of the commands that started that UTC day.
 * @param {string} backlogDir
 * @param {string} day
 */
const dayDir = (backlogDir, day) => join(backlogDir, HISTORY_DIR, day);

/**
 * The output files of a recorded command whose base path is `base`, by
 * stream: `<base>.out` and `<base>.err`. `child-stdio.js` writes them for its
 * `keep`, and `bl watch -v` follows them (F-225 D6).
 * @param {string} base
 * @returns {{ stdout: string, stderr: string }}
 */
export const outputFiles = (base) => ({ stdout: `${base}.out`, stderr: `${base}.err` });

/** Delete the output files of `base` when they are empty. A missing file is skipped. */
function dropEmpty(base) {
  for (const path of Object.values(outputFiles(base))) {
    try {
      if (statSync(path).size === 0) rmSync(path, { force: true });
    } catch {
      // not made: the stream was not captured, or the child did not start
    }
  }
}

/**
 * Delete the day files and day directories of `root` more than `keepDays`
 * days before the UTC day of `now`, unless the stamp says a sweep ran less
 * than 24 hours before `now`. Then write the stamp.
 * @param {string} root  `<backlog>/.bl/history`
 * @param {number} keepDays
 * @param {number} now  ms since the epoch
 */
function sweep(root, keepDays, now) {
  const stamp = join(root, '.swept');
  let last = NaN;
  try {
    last = Date.parse(readFileSync(stamp, 'utf8').trim());
  } catch {
    // no stamp: no sweep ran yet
  }
  // A stamp in the future (a clock set back) does not hold the sweep off.
  if (now - last >= 0 && now - last < DAY_MS) return;
  const today = Date.parse(new Date(now).toISOString().slice(0, 10));
  for (const name of readdirSync(root)) {
    const date = DAY_ENTRY.exec(name)?.[1];
    if (date && (today - Date.parse(date)) / DAY_MS > keepDays) {
      rmSync(join(root, name), { recursive: true, force: true });
    }
  }
  writeOwnerOnly(stamp, 'w', `${new Date(now).toISOString()}\n`);
}

/**
 * Open `path` with `flags` and give it mode 0600, also when it already
 * existed with another mode (history.md, "Secrets"). The kept output files of
 * `child-stdio.js` are opened through it too.
 * @param {string} path
 * @param {string} flags  `openSync`'s flags
 * @returns {number}  the descriptor
 */
export function openOwnerOnly(path, flags) {
  const fd = openSync(path, flags, 0o600);
  try {
    fchmodSync(fd, 0o600);
  } catch (e) {
    closeSync(fd);
    throw e;
  }
  return fd;
}

/** Make the directory `path` and its parents, and give it mode 0700, also when it existed. */
function ownerOnlyDir(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

/**
 * Write `text` to `path` in one write, with mode 0600, also when the file
 * existed with another mode: `flags` `'a'` appends, `'w'` replaces.
 *
 * A write that throws or writes only part of `text` throws. The part that it
 * wrote stays (D-806): a second write for the rest, or a cut of the part,
 * could hit a line that another process appended in between. A reader skips
 * the torn line.
 * @param {string} path
 * @param {'a' | 'w'} flags
 * @param {string} text
 */
function writeOwnerOnly(path, flags, text) {
  const fd = openOwnerOnly(path, flags);
  try {
    const bytes = Buffer.from(text);
    const written = writeSync(fd, bytes);
    if (written < bytes.length) throw new Error(`${path}: wrote ${written} of ${bytes.length} bytes`);
  } finally {
    closeSync(fd);
  }
}
