/**
 * command-history.js — the command history recorder (F-175 D2, D5;
 * `docs/bl-refactor/history.md`, "Command history" to "Reading the history").
 *
 * `bl` records each child process it starts that changes the state of the
 * system: one history line per child, and the child's output in files of its
 * own. Agents and the operator read them to see what `bl` did.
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
 * `2026-11-13T22:41:07.123Z-48211-00`. `nn` counts the commands this process
 * started in the same millisecond, from `00`; at `99` the next id waits for
 * the next millisecond (D-803). The child's output goes to the files of its
 * id from the moment it starts, so an agent can watch a running command.
 *
 * **The line** is one JSON object, written in one append after the child
 * exits, so several processes can append to one day file at once. An append
 * that fails or writes only part of the line cuts that part off again
 * (`writeOwnerOnly`), so the next append starts a whole line. Its
 * fields, in this order: `id`, `bl` (the top-level `bl` argv), `cwd`, `argv`
 * (a shell line is `["sh", "-c", "<line>"]`), `exit` (the status, `null`
 * when the child could not start or a signal ended it), `signal`, `ms` (the
 * wall time, from the monotonic clock), and `items` (the items the command worked for, F-175 Decision
 * A1) only when there are any. A `spawn` that throws or rejects gets a line
 * with `exit` `null` too. If the line cannot be written, `bl` says so on
 * stderr, with the output files' base path, and the child's result is
 * returned as it is, also when that warning cannot be written. The order of lines in a file is not defined:
 * `sort` on the id gives start order. A child that outlives a killed `bl` has
 * output files and no line.
 *
 * **The context.** One `AsyncLocalStorage` holds the recorder of the running
 * command and its current items:
 *
 * - `withRecorder({ backlogDir, keepDays, bl }, fn)` runs `fn` with recording
 *   on. Outside it nothing is recorded, so a test that calls the store or the
 *   runner directly writes no history. The state is per call: an in-process
 *   test of `main` leaves none behind.
 * - `recordingFor(items, fn)` runs `fn` with `items` added to the current
 *   items, without repeats.
 * - `recorded(argv, cwd, spawn)` records one child: `spawn(base)` starts it,
 *   with `base` the path of its output files without the extension (the
 *   `keep` option of `child-stdio.js`). Outside `withRecorder` it calls
 *   `spawn(undefined)`.
 *
 * **The sweep** runs in the first `recorded` call of a `withRecorder`, at
 * most once in 24 hours (the `.swept` stamp); a sweep that throws stops that
 * call before the child starts, and the next call tries it again. It deletes whole day files and
 * day directories more than `keepDays` days before today (UTC), never
 * today's. `keepDays` is `backlog.yaml`'s `history.keep_days`, which has no
 * fallback in the code: without it `recorded` stops the command before the
 * child starts.
 *
 * **Reading the history.** There is no verb for the whole history (D-804);
 * `historyFiles` serves `bl history <id> --commands`, through `readHistory`
 * of `store/history.js`, which checks each line. A reader opens the files
 * with `jq`, `grep` and `cat`:
 *
 * - `jq -c 'select(.exit != 0)' .bl/history/2026-11-13.jsonl` lists failed commands;
 * - `grep -h -- '-48211-' .bl/history/*.jsonl` lists one `bl` invocation's commands;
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
  fstatSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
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
 * @typedef {{ backlogDir: string, keepDays: unknown, bl: string[], swept: boolean }} Recorder
 * @typedef {{ recorder: Recorder, items: string[] }} RecordingContext
 * @typedef {{ id: string, bl: string[], cwd: string, argv: string[], exit: number | null,
 *   signal: string | null, ms: number, items?: string[] }} HistoryLine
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
 * @param {{ backlogDir: string, keepDays: unknown, bl: string[] }} recorder
 *   `keepDays` is `history.keep_days` as the configuration gives it, checked
 *   when a child is recorded; `bl` is the top-level `bl` argv
 * @param {() => T} fn
 * @returns {T}
 */
export function withRecorder({ backlogDir, keepDays, bl }, fn) {
  return context.run({ recorder: { backlogDir, keepDays, bl, swept: false }, items: [] }, fn);
}

/**
 * Run `fn` with `items` added to the current items, without repeats. Outside
 * `withRecorder` it only runs `fn`.
 * @template T
 * @param {readonly string[]} items
 * @param {() => T} fn
 * @returns {T}
 */
export function recordingFor(items, fn) {
  const store = context.getStore();
  if (!store) return fn();
  return context.run({ recorder: store.recorder, items: [...new Set([...store.items, ...items])] }, fn);
}

/**
 * Record one child. `spawn(base)` starts it and returns its result, or a
 * promise of it; `base` is the path of its output files without extension.
 * After the result comes, an empty output file is deleted and the line is
 * appended. Outside `withRecorder`, `spawn(undefined)` runs and nothing is
 * written.
 * @template {{ status?: number | null, signal?: string | null, error?: Error } | Promise<{ status?: number | null, signal?: string | null, error?: Error }>} R
 * @param {readonly string[]} argv  the command as an argument list
 * @param {string} cwd  the child's working directory
 * @param {(base: string | undefined) => R} spawn
 * @returns {R}
 */
export function recorded(argv, cwd, spawn) {
  const store = context.getStore();
  if (!store) return spawn(undefined);
  const { recorder, items } = store;
  const { keepDays } = recorder;
  const unset = keepDaysFault(keepDays);
  if (unset !== null) throw new Error(unset);
  const root = join(recorder.backlogDir, HISTORY_DIR);
  ownerOnlyDir(root);
  const { id, started } = nextId();
  if (!recorder.swept) {
    // Set after the sweep, so a sweep that throws runs again in the next call.
    sweep(root, /** @type {number} */ (keepDays), started);
    recorder.swept = true;
  }
  const day = id.slice(0, 10);
  const dir = join(root, day);
  ownerOnlyDir(dir);
  const base = join(dir, id);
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
      exit: r.error || r.signal ? null : (r.status ?? null),
      signal: r.signal ?? null,
      ms: Math.round(performance.now() - t0),
    };
    if (items.length > 0) line.items = items;
    try {
      writeOwnerOnly(join(root, `${day}.jsonl`), 'a', `${JSON.stringify(line)}\n`);
    } catch (e) {
      // The child ran: a lost line must not change its result, or a caller
      // would undo after a `git add` or report a commit that was made as failed.
      // A warning that cannot be written is lost too.
      try {
        process.stderr.write(`bl: the command history has no line for ${base}: ${e.message}\n`);
      } catch {
        // stderr is closed or broken: the child's result still stands
      }
    }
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
 * The day files of the history of `backlogDir`, in date order: each one's
 * path and text. No history directory gives `[]`. The store parses and
 * checks the lines (`readHistory` in `store/history.js`).
 * @param {string} backlogDir
 * @returns {{ path: string, text: string }[]}
 */
export function historyFiles(backlogDir) {
  const root = join(backlogDir, HISTORY_DIR);
  let names;
  try {
    names = readdirSync(root);
  } catch (e) {
    if (e.code === 'ENOENT') return [];
    throw e;
  }
  return names
    .filter((n) => DAY_ENTRY.exec(n)?.[2])
    .sort()
    .map((name) => {
      const path = join(root, name);
      return { path, text: readFileSync(path, 'utf8') };
    });
}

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

/** Delete `<base>.out` and `<base>.err` when they are empty. A missing file is skipped. */
function dropEmpty(base) {
  for (const path of [`${base}.out`, `${base}.err`]) {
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
 * A write that throws or writes only part of `text` throws, and first cuts
 * off the part it wrote: a torn line would make the day file unreadable, and
 * the next append would join it. A second write for the rest is not made,
 * because another process's line could land between the two. The cut is made
 * only when the bytes after the file's old end are the start of `text`, so a
 * line that another process appended stays.
 * @param {string} path
 * @param {'a' | 'w'} flags
 * @param {string} text
 */
function writeOwnerOnly(path, flags, text) {
  const fd = openOwnerOnly(path, `${flags}+`);
  try {
    const bytes = Buffer.from(text);
    const start = fstatSync(fd).size;
    let written;
    try {
      written = writeSync(fd, bytes);
    } catch (e) {
      cutOwnPart(fd, start, bytes);
      throw e;
    }
    if (written < bytes.length) {
      cutOwnPart(fd, start, bytes);
      throw new Error(`${path}: wrote ${written} of ${bytes.length} bytes`);
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * Cut the file `fd` back to `start` when the bytes after `start` are a part
 * of `bytes` from its start, the part a failed write left.
 * @param {number} fd  opened for reading and writing
 * @param {number} start  the file's size before the write
 * @param {Buffer} bytes  what the write was given
 */
function cutOwnPart(fd, start, bytes) {
  const size = fstatSync(fd).size;
  const length = size - start;
  if (length <= 0 || length >= bytes.length) return;
  const part = Buffer.alloc(length);
  readSync(fd, part, 0, length, start);
  if (part.equals(bytes.subarray(0, length))) ftruncateSync(fd, start);
}
