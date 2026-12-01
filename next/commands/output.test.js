/**
 * The structured output of an op's records (F-138 D4), written to a stream
 * that records each chunk.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { withEnv } from '../test/helpers/env.js';
import { fakePager } from '../test/helpers/fake-pager.js';
import { recorder } from '../test/helpers/streams.js';
import { markdownForm, writeOutput } from './output.js';

/** The color scheme `mocha` of every fake configuration. */
const MOCHA = Object.freeze({ match: ['bold'] });

/**
 * A configuration with `views` as its views.yaml and the color scheme
 * `mocha`; `kinds` records each kind that `file` is asked for.
 * @param {Record<string, unknown>|undefined} views
 */
function configWith(views) {
  const kinds = [];
  return {
    kinds,
    scope: () => ({ color_scheme: 'mocha', language: 'en', repos: {} }),
    file: (kind, name) => {
      kinds.push(kind);
      if (kind === 'color-schemes') return name === 'mocha.yaml' ? MOCHA : undefined;
      return kind === 'views' ? views : undefined;
    },
  };
}

const op = { args: {}, schema: { type: 'object' }, run: () => ({}) };

/** Run `writeOutput` for the command `list`; resolve with the chunks and the kinds read. */
async function output(result, { json = true, views } = {}) {
  const { stream, chunks } = recorder();
  const config = configWith(views);
  await writeOutput({ command: 'list', op, args: { json }, result, config, stdout: stream });
  return { chunks, kinds: config.kinds };
}

test('--json prints one record as one JSON document and a newline', async () => {
  const { chunks } = await output({ id: 'S-1', title: 'A story', points: 3 });
  assert.deepEqual(chunks, ['{"id":"S-1","title":"A story","points":3}\n']);
});

test('--json prints a record set as JSON Lines, one record per line', async () => {
  const { chunks } = await output([{ id: 'S-1' }, { id: 'S-2' }]);
  assert.deepEqual(chunks, ['{"id":"S-1"}\n', '{"id":"S-2"}\n']);
  assert.deepEqual((await output([])).chunks, []);
});

test('a record set from an async iterable is written line by line, before the iterable ends', async () => {
  const { stream, chunks } = recorder();
  let release;
  const released = new Promise((resolve) => (release = resolve));
  async function* records() {
    yield { id: 'S-1' };
    await released;
    yield { id: 'S-2' };
  }
  const written = writeOutput({
    command: 'list',
    op,
    args: { json: true },
    result: records(),
    config: configWith(undefined),
    stdout: stream,
  });
  while (chunks.length === 0) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(chunks, ['{"id":"S-1"}\n']);
  release();
  await written;
  assert.deepEqual(chunks, ['{"id":"S-1"}\n', '{"id":"S-2"}\n']);
});

test('without --json, a command with no view prints the structured form', async () => {
  for (const views of [undefined, { other: { template: '{{id}}' } }]) {
    assert.deepEqual((await output({ id: 'S-1' }, { json: false, views })).chunks, ['{"id":"S-1"}\n']);
    assert.deepEqual((await output([{ id: 'S-1' }, { id: 'S-2' }], { json: false, views })).chunks, [
      '{"id":"S-1"}\n',
      '{"id":"S-2"}\n',
    ]);
  }
});

test('write_output_settles_when_stream_closes_before_drain: a full stream that closes or drains ends the wait', async () => {
  for (const [label, json, event, writes] of [
    ['--json, close', true, 'close', 1],
    ['no view, close', false, 'close', 1],
    ['--json, drain', true, 'drain', 2],
    ['no view, drain', false, 'drain', 2],
  ]) {
    const sink = new EventEmitter();
    const chunks = [];
    sink.write = (chunk) => (chunks.push(chunk), false);
    const written = writeOutput({
      command: 'list',
      op,
      args: { json },
      result: [{ n: 1 }, { n: 2 }],
      config: configWith(undefined),
      stdout: /** @type {any} */ (sink),
    });
    await new Promise((resolve) => setImmediate(resolve));
    sink.emit(event);
    if (event === 'drain') {
      await new Promise((resolve) => setImmediate(resolve));
      sink.emit('drain');
    }
    const timeout = new Promise((resolve) => setTimeout(() => resolve('pending'), 200));
    assert.equal(await Promise.race([written.then(() => 'settled'), timeout]), 'settled', label);
    assert.equal(chunks.length, writes, label);
    assert.deepEqual([sink.listenerCount('drain'), sink.listenerCount('close')], [0, 0], label);
  }
});

// ---------------------------------------------------------------------------
// the pager (D8)
// ---------------------------------------------------------------------------

const TABLE_VIEW = { list: { columns: [{ field: 'record.id', header: 'ID', justify: 'left', truncate: false }] } };
/** Records whose table is `n` lines: a header and `n - 1` rows. */
const recordsFor = (n) => Array.from({ length: n - 1 }, (_v, i) => ({ id: `S-${i + 1}` }));

/** `writeOutput` of `records` through `TABLE_VIEW` to a 5-row terminal, under a fake `PAGER`. */
async function paged(records, { json = false, views = TABLE_VIEW } = {}) {
  const pager = fakePager('pager');
  const { stream, chunks } = recorder({ terminal: { rows: 5, columns: 80 } });
  await withEnv({ PAGER: pager.script, LESS: undefined }, () =>
    writeOutput({ command: 'list', op, args: { json }, result: records, config: configWith(views), stdout: stream }),
  );
  return { written: chunks.join(''), input: pager.input(), less: pager.less() };
}

test('a 10-line table on a 5-row terminal goes to $PAGER on its stdin, with LESS=FRX', async () => {
  const { written, input, less } = await paged(recordsFor(10));
  assert.equal(written, '');
  assert.equal(
    input,
    `ID\n${recordsFor(10)
      .map((r) => `${r.id}\n`)
      .join('')}`,
  );
  assert.equal(less, 'FRX');
});

test('a 10-line template view on a 5-row terminal goes to $PAGER too', async () => {
  const { written, input } = await paged(recordsFor(11), { views: { list: { template: '{{id}}' } } });
  assert.equal(written, '');
  assert.equal(input.split('\n').length - 1, 10);
});

test('writeOutput gives 0, or the status of a pager that ran and failed, for a table and a template view', async () => {
  for (const views of [TABLE_VIEW, { list: { template: '{{id}}' } }]) {
    const failing = fakePager('pager', { status: 3 });
    const { stream, chunks } = recorder({ terminal: { rows: 5, columns: 80 } });
    const status = await withEnv({ PAGER: failing.script }, () =>
      writeOutput({ command: 'list', op, args: {}, result: recordsFor(10), config: configWith(views), stdout: stream }),
    );
    assert.deepEqual([status, chunks], [3, []]);
  }
  const { stream } = recorder();
  assert.equal(
    await writeOutput({ command: 'list', op, args: { json: true }, result: [], config: configWith(), stdout: stream }),
    0,
  );
});

test('a template view of an async iterable prints each record as it arrives, with no pager (F-157 D6)', async () => {
  const pager = fakePager('pager');
  const { stream, chunks } = recorder({ terminal: { rows: 5, columns: 80 } });
  let release;
  const released = new Promise((resolve) => (release = resolve));
  async function* records() {
    yield { id: 'S-1' };
    await released;
    yield* recordsFor(10);
  }
  const written = withEnv({ PAGER: pager.script, LESS: undefined }, () =>
    writeOutput({
      command: 'list',
      op,
      args: {},
      result: records(),
      config: configWith({ list: { template: '{{id}}' } }),
      stdout: stream,
    }),
  );
  while (chunks.length === 0) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(chunks, ['S-1\n']);
  release();
  assert.equal(await written, 0);
  assert.deepEqual(chunks, ['S-1\n', ...recordsFor(10).map((r) => `${r.id}\n`)]);
  assert.equal(pager.input(), null);
});

test('a 3-line table, or --json, on a 5-row terminal runs no pager', async () => {
  const short = await paged(recordsFor(3));
  assert.equal(short.written, 'ID\nS-1\nS-2\n');
  assert.equal(short.input, null);
  const json = await paged(recordsFor(10), { json: true });
  assert.equal(json.written.split('\n').length - 1, 9);
  assert.equal(json.input, null);
});

// ---------------------------------------------------------------------------
// the search pattern (F-150 D6)
// ---------------------------------------------------------------------------

test('the search pattern keeps the records whose printed line matches: in the table, with --json and in the Markdown form', async () => {
  const searched = { ...op, pattern: 'p' };
  const views = {
    list: {
      columns: [
        { field: 'record.id', header: 'ID', justify: 'left', truncate: false },
        { field: 'record.title', header: 'Title', justify: 'left', truncate: false },
      ],
    },
  };
  const records = [
    { id: 'S-1', title: 'one' },
    { id: 'S-2', title: 'two' },
    { id: 'S-12', title: 'twelve' },
  ];
  const written = async (result, args) => {
    const { stream, chunks } = recorder();
    const config = configWith(views);
    await writeOutput({ command: 'list', op: searched, args, result, config, stdout: stream });
    return chunks.join('');
  };
  // `2  t` spans the gap between two cells.
  assert.equal(await written(records, { p: '2  t' }), 'ID    Title\nS-2   two\nS-12  twelve\n');
  assert.equal(
    await written(records, { p: '2  t', json: true }),
    '{"id":"S-2","title":"two"}\n{"id":"S-12","title":"twelve"}\n',
  );
  // An async iterable is filtered too; a pattern that matches nothing leaves the header.
  async function* stream() {
    yield* records;
  }
  assert.equal(
    await written(stream(), { p: 'w', json: true }),
    '{"id":"S-2","title":"two"}\n{"id":"S-12","title":"twelve"}\n',
  );
  assert.equal(await written(records, { p: 'nothing' }), 'ID  Title\n');
  const markdown = await markdownForm({
    command: 'list',
    op: searched,
    args: { p: 'S-1\\b' },
    result: records,
    config: configWith(views),
  });
  assert.equal(markdown, '| ID | Title |\n| :-- | :-- |\n| S-1 | one |\n');
  const json = await markdownForm({
    command: 'list',
    op: searched,
    args: { p: 'S-1\\b', json: true },
    result: records,
    config: configWith(views),
  });
  assert.equal(json, '{"id":"S-1","title":"one"}\n');
  // With no pattern, or an empty one, every record.
  assert.equal(await written(records, { p: '' }), 'ID    Title\nS-1   one\nS-2   two\nS-12  twelve\n');
  assert.equal(await written(records, {}), 'ID    Title\nS-1   one\nS-2   two\nS-12  twelve\n');
});

test('--json reads no view: a view that would fail to render does not change the output', async () => {
  // The configuration has no partials, so this view fails to render.
  const views = { list: { template: '{{> nope}}' } };
  await assert.rejects(output({ id: 'S-1' }, { json: false, views }), /no partial: nope/);
  const { chunks, kinds } = await output({ id: 'S-1' }, { views });
  assert.deepEqual(chunks, ['{"id":"S-1"}\n']);
  assert.deepEqual(kinds, []);
});
