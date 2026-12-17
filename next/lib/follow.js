/**
 * follow.js — the file tail of a JSON Lines file that another process
 * appends to, carried from `src/agents/follow.js` (S-1272; F-154 D6). The
 * `codex` adapter follows the event stream that bl writes for a headless
 * session, and each adapter's `follow` a session's transcript or stream for
 * `watch` (F-157 D5).
 */

import { closeSync, openSync, readSync, statSync } from 'fs';

/** How many events a follow starts with when it does not start from the beginning. */
export const FOLLOW_LAST = 30;

/** How often a follow reads its file again, in ms. */
const FOLLOW_INTERVAL_MS = 500;

/** A promise that resolves after `ms`, or at once when `signal` aborts. */
function pause(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** The bytes of `path` from `offset` to its end; null when the file does not exist. */
function readFrom(path, offset) {
  let size;
  try {
    size = statSync(path).size;
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  // A file rewritten from the start (a new run reuses the name) is read again.
  const from = size < offset ? 0 : offset;
  const buf = Buffer.alloc(size - from);
  if (buf.length === 0) return { from, bytes: buf };
  const fd = openSync(path, 'r');
  try {
    let read = 0;
    while (read < buf.length) {
      const n = readSync(fd, buf, read, buf.length - read, from + read);
      if (n === 0) break;
      read += n;
    }
    return { from, bytes: buf.subarray(0, read) };
  } finally {
    closeSync(fd);
  }
}

/**
 * The tail of the JSON Lines file `path`, from the byte offset `from`: each
 * `read()` gives the records of the complete lines appended since the last
 * one, and how many lines it left out because they are not JSON. A line not
 * yet ended waits for its end. `read()` gives null while the file does not
 * exist. A file that shrank (a new run reuses the name) is read again from its
 * start. `followJsonl` reads through it, and `bl watch` reads the command
 * history through it, at its own poll (F-225 D11).
 * @param {string} path
 * @param {{ from?: number }} [opts]
 * @returns {{ read: () => { records: unknown[], skipped: number } | null }}
 */
export function jsonlTail(path, { from = 0 } = {}) {
  let offset = from;
  let pending = Buffer.alloc(0);
  return {
    read: () => {
      const chunk = readFrom(path, offset);
      if (!chunk) return null;
      if (chunk.from < offset) pending = Buffer.alloc(0);
      offset = chunk.from + chunk.bytes.length;
      const bytes = Buffer.concat([pending, chunk.bytes]);
      const end = bytes.lastIndexOf(0x0a);
      pending = end < 0 ? bytes : bytes.subarray(end + 1);
      const lines = end < 0 ? [] : bytes.subarray(0, end).toString('utf8').split('\n');
      const records = [];
      let skipped = 0;
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          records.push(JSON.parse(line));
        } catch {
          skipped += 1;
        }
      }
      return { records, skipped };
    },
  };
}

/**
 * Follow the JSON Lines file `path` as it grows: each complete line is parsed
 * and handed to `toEvents(record)`, which returns the events it holds (for
 * example the `thread.started` id of a `codex` stream). An event without `at`
 * gets the time it was read. A line that is not JSON is left out, and a line not yet ended waits
 * for its end (`jsonlTail`).
 *
 * The first read of a file that already exists yields only its last
 * FOLLOW_LAST events, unless `fromStart`. A file that does not exist yet is
 * waited for, and everything in it is new. The file is read again every
 * FOLLOW_INTERVAL_MS. When `signal` aborts, the file is read once more, so
 * the session's last events are not lost, and the iteration ends. `from` is
 * the byte offset where the follow starts: the `codex` adapter appends each
 * session of an item to one file, and a session's own events start where the
 * file ended at its start.
 *
 * @param {string} path
 * @param {(record: any) => object[]} toEvents
 * @param {{ fromStart?: boolean, signal?: AbortSignal, intervalMs?: number, from?: number }} [opts]
 * @returns {AsyncGenerator<object>}
 */
export async function* followJsonl(
  path,
  toEvents,
  { fromStart = false, signal, intervalMs = FOLLOW_INTERVAL_MS, from = 0 } = {},
) {
  const tail = jsonlTail(path, { from });
  let first = true;
  for (;;) {
    const stopping = signal?.aborted === true;
    const chunk = tail.read();
    if (chunk) {
      const now = new Date().toISOString();
      let events = [];
      for (const record of chunk.records) {
        for (const ev of toEvents(record)) events.push({ ...ev, at: ev.at ?? now });
      }
      if (first && !fromStart) events = events.slice(-FOLLOW_LAST);
      first = false;
      yield* events;
    } else {
      // Nothing to skip in a file that appears later: all of it is new.
      first = false;
    }
    if (stopping) return;
    await pause(intervalMs, signal);
  }
}

/**
 * A follow with nothing to read: it ends at once. An adapter's `follow` gives
 * it for a session it cannot read (F-157 D5).
 * @returns {AsyncGenerator<never>}
 */
export async function* noEvents() {}

/**
 * `text` on one line: every run of whitespace (newlines included) is one
 * space, and the ends are trimmed. Each adapter's `follow` gives its `text`
 * and `summary` through it (F-157 D5). The result kinds and `bl defer` pass
 * through it each outside text (an agent's or a finding's) that they write
 * into a bullet, a title or a `change.md` line, so it stays one line (F-142).
 * @param {unknown} text
 */
export function oneLine(text) {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}
