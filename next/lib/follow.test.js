/**
 * The file tail of `next/lib/follow.js` (F-154 D6), carried from the follow
 * tests of `test/unit/watch.test.js`, which reach `src/agents/follow.js`
 * through a provider's `followSession`. Here each line's record is its event.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { appendFileSync, unlinkSync, writeFileSync } from 'fs';
import { syncBuiltinESMExports } from 'module';
import { join } from 'path';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { FOLLOW_LAST, followJsonl, followLines, jsonlTail, oneLine } from './follow.js';

/** Each record as one event. */
const asEvent = (/** @type {any} */ record) => [record];

/** Every event a follow of `path` yields, read once (the signal is already aborted). */
async function readAll(path, opts = {}) {
  const controller = new AbortController();
  controller.abort();
  const events = [];
  for await (const ev of followJsonl(path, asEvent, { fromStart: true, ...opts, signal: controller.signal }))
    events.push(ev);
  return events;
}

test('a follow starts with the last 30 events, or all of them from the start', async () => {
  const path = join(mkTempDir('bl-follow-'), 'many.jsonl');
  const lines = Array.from({ length: FOLLOW_LAST + 10 }, (_, i) => JSON.stringify({ text: `m${i}` }));
  writeFileSync(path, `${lines.join('\n')}\n`);
  const tail = await readAll(path, { fromStart: false });
  assert.equal(tail.length, FOLLOW_LAST);
  assert.equal(tail[0].text, 'm10');
  assert.equal((await readAll(path)).length, FOLLOW_LAST + 10);
});

test('a line that is not JSON is left out, and an event with no time gets the read time', async () => {
  const path = join(mkTempDir('bl-follow-'), 'mixed.jsonl');
  writeFileSync(
    path,
    `${JSON.stringify({ text: 'a', at: '2026-11-12T01:17:34.000Z' })}\nnot json\n\n${JSON.stringify({ text: 'b' })}\n`,
  );
  const events = await readAll(path);
  assert.deepEqual(
    events.map((e) => e.text),
    ['a', 'b'],
  );
  assert.equal(events[0].at, '2026-11-12T01:17:34.000Z');
  assert.ok(Number.isFinite(Date.parse(events[1].at)));
});

test('a follow waits for its file, yields lines as they are written and reads once more when stopped', async () => {
  const path = join(mkTempDir('bl-follow-'), 'live.jsonl');
  const controller = new AbortController();
  const seen = [];
  const msg = (/** @type {string} */ text) => `${JSON.stringify({ text })}\n`;
  const loop = (async () => {
    for await (const ev of followJsonl(path, asEvent, { signal: controller.signal, intervalMs: 10 }))
      seen.push(ev.text);
  })();
  const until = async (/** @type {number} */ n) => {
    for (let i = 0; i < 500 && seen.length < n; i++) await new Promise((r) => setTimeout(r, 10));
  };
  // The file appears after the follow started: all of it is new.
  writeFileSync(path, msg('one'));
  await until(1);
  // Half a line waits for its end.
  const two = msg('two');
  appendFileSync(path, two.slice(0, 5));
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(seen, ['one']);
  appendFileSync(path, two.slice(5));
  await until(2);
  // A line written just before the stop is still read.
  appendFileSync(path, msg('three'));
  controller.abort();
  await loop;
  assert.deepEqual(seen, ['one', 'two', 'three']);
});

test('a file rewritten from the start is read again', async () => {
  const path = join(mkTempDir('bl-follow-'), 'rewritten.jsonl');
  const controller = new AbortController();
  const seen = [];
  writeFileSync(path, `${JSON.stringify({ text: 'first run, long line' })}\n`);
  const loop = (async () => {
    for await (const ev of followJsonl(path, asEvent, { fromStart: true, signal: controller.signal, intervalMs: 10 }))
      seen.push(ev.text);
  })();
  const until = async (/** @type {number} */ n) => {
    for (let i = 0; i < 500 && seen.length < n; i++) await new Promise((r) => setTimeout(r, 10));
  };
  await until(1);
  writeFileSync(path, `${JSON.stringify({ text: 'new' })}\n`);
  await until(2);
  controller.abort();
  await loop;
  assert.deepEqual(seen, ['first run, long line', 'new']);
});

test('oneLine puts text on one line: each run of whitespace is one space, and the ends are trimmed', () => {
  assert.equal(oneLine('  Done.\n\n  All\ttests pass. '), 'Done. All tests pass.');
  assert.equal(oneLine(undefined), '');
  assert.equal(oneLine(42), '42');
});

test('a tail gives null while the file is missing, then the records of each complete line since its last read, and how many lines were not JSON', () => {
  const path = join(mkTempDir('bl-tail-'), 'day.jsonl');
  const tail = jsonlTail(path);
  assert.equal(tail.read(), null);
  writeFileSync(path, '{"a":1}\n{"torn":\nnot json\n{"b"');
  assert.deepEqual(tail.read(), { records: [{ a: 1 }], skipped: 2 });
  assert.deepEqual(tail.read(), { records: [], skipped: 0 });
  // The unended line waits for its end.
  appendFileSync(path, ':2}\n');
  assert.deepEqual(tail.read(), { records: [{ b: 2 }], skipped: 0 });
});

test('a tail starts at the byte offset from', () => {
  const path = join(mkTempDir('bl-tail-'), 'day.jsonl');
  writeFileSync(path, '{"a":1}\n');
  appendFileSync(path, '{"b":2}\n');
  assert.deepEqual(jsonlTail(path, { from: 8 }).read(), { records: [{ b: 2 }], skipped: 0 });
});

/** Every line a follow of `path` gives, read once (the signal is already aborted). */
async function linesOf(/** @type {string} */ path, opts = {}) {
  const controller = new AbortController();
  controller.abort();
  return Array.fromAsync(followLines(path, { ...opts, signal: controller.signal }));
}

test('followLines gives nothing and no error for a file that is missing or empty', async () => {
  const dir = mkTempDir('bl-lines-');
  assert.deepEqual(await linesOf(join(dir, 'missing.out')), []);
  writeFileSync(join(dir, 'empty.out'), '');
  assert.deepEqual(await linesOf(join(dir, 'empty.out')), []);
});

test('a file that another process deletes between the stat and the open gives nothing and no error, as a missing one does (F-225 D13)', async () => {
  const dir = mkTempDir('bl-lines-');
  const out = join(dir, 'gone.out');
  const day = join(dir, 'gone.jsonl');
  const original = fs.statSync;
  // The stat sees the file, and the file is gone before the open: a sweep, or an empty output file deleted.
  fs.statSync = /** @type {typeof fs.statSync} */ (
    (/** @type {any[]} */ ...args) => {
      const stat = /** @type {any} */ (original)(...args);
      if (args[0] === out || args[0] === day) unlinkSync(args[0]);
      return stat;
    }
  );
  syncBuiltinESMExports();
  try {
    writeFileSync(out, 'lost\n');
    assert.deepEqual(await linesOf(out), []);
    writeFileSync(day, '{"a":1}\n');
    assert.equal(jsonlTail(day).read(), null);
  } finally {
    fs.statSync = original;
    syncBuiltinESMExports();
  }
});

test('followLines starts with the last lines of a file that exists, or all of them, and keeps empty lines', async () => {
  const path = join(mkTempDir('bl-lines-'), 'cmd.out');
  const lines = Array.from({ length: FOLLOW_LAST + 5 }, (_, i) => `line ${i + 1}`);
  writeFileSync(path, `${lines.join('\n')}\n\nend\n`);
  assert.deepEqual(await linesOf(path, { last: FOLLOW_LAST }), [...lines.slice(-FOLLOW_LAST + 2), '', 'end']);
  assert.deepEqual(await linesOf(path), [...lines, '', 'end']);
});

test('followLines waits for a late file, gives all of it, and gives an unended last line when it stops', async () => {
  const path = join(mkTempDir('bl-lines-'), 'late.err');
  const controller = new AbortController();
  /** @type {string[]} */
  const seen = [];
  const loop = (async () => {
    for await (const line of followLines(path, { last: 1, signal: controller.signal, intervalMs: 10 })) seen.push(line);
  })();
  const until = async (/** @type {number} */ n) => {
    for (let i = 0; i < 500 && seen.length < n; i++) await new Promise((r) => setTimeout(r, 10));
  };
  await new Promise((r) => setTimeout(r, 30));
  // The file appears after the follow started: all of it is new, not only its last line.
  writeFileSync(path, 'one\ntwo\nthr');
  await until(2);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(seen, ['one', 'two']);
  appendFileSync(path, 'ee\nfour, no newline');
  controller.abort();
  await loop;
  assert.deepEqual(seen, ['one', 'two', 'three', 'four, no newline']);
});
