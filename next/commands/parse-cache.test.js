// The parse cache (`store/parse-cache.js`) in the reads of the commands. How often bl parses an
// item document: the count of the calls of the Markdown parse
// (`countParses`), and of the openings of the parse cache's file. The modules that reach
// `document.js` are imported after `countParses`, so that their parse is counted. And a command
// whose selection throws after a selection inside it parsed writes no rows (`bl list`, `bl next`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { appendFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { countParses, parses } from '../test/helpers/counted-parse.js';

countParses();
const { candidates } = await import('./complete.js');
const { OPS } = await import('./ops/index.js');
const { replaceBuiltin } = await import('../test/helpers/dir-reads.js');
const { copies, createItems } = await import('../test/helpers/engine-backlog.js');
const { cacheFile, writtenRows } = await import('../test/helpers/parse-cache.js');
const { signatureEntry } = await import('../test/helpers/signatures.js');
const { utopBacklog } = await import('../test/helpers/utop-backlog.js');
const { documentPath } = await import('../store/document.js');
const { listingView, onListingView } = await import('../store/graphs.js');
const { existingItem } = await import('../store/items.js');
const { LOG } = await import('../store/jsonl.js');
const { record, recordReader } = await import('../store/record.js');
const { digest, signedText } = await import('../store/signatures.js');

/** A backlog with the stories S-1 and S-2, whose commands complete an item. */
async function buildBacklog() {
  const ctx = utopBacklog({ commands: 'state: { op: list, args: [--id], help: the items given }\n' });
  await createItems(ctx, [
    { type: 'story', state: { status: 'draft', run: 'idle' } },
    { type: 'story', state: { status: 'draft', run: 'idle' } },
  ]);
  return { ...ctx, ops: OPS };
}

/** A copy of its own of the backlog of `buildBacklog`, which the file builds once. */
const backlog = copies(buildBacklog);

/** The number of parses that `run` makes. */
async function parsesOf(/** @type {() => unknown} */ run) {
  const before = parses.count;
  await run();
  return parses.count - before;
}

/** The records of `ids`, built in one selection on a listing view of `ctx`. */
const selected = (ctx, ids) => onListingView(ctx, (view) => ids.map(recordReader(view)));

test('a record parses its document once, with two signatures, and not at all when the cache holds the document', async () => {
  const ctx = await backlog();
  const text = '# signed\n\n## Summary\n\nOne.\n\n## Plan\n\nTwo.\n';
  const item = existingItem(ctx, 'S-1');
  writeFileSync(join(ctx.backlogDir, documentPath(item)), text);
  const lines = ['Summary', 'Plan'].map((section) =>
    JSON.stringify(signatureEntry(section, 'ann', '2026-11-02T00:00:00Z', digest(String(signedText(text, section))))),
  );
  appendFileSync(join(ctx.backlogDir, item.path, LOG), `${lines.join('\n')}\n`);
  const current = async () => (await selected(ctx, ['S-1']))[0].signatures.map((s) => s.current);
  assert.equal(await parsesOf(async () => assert.deepEqual(await current(), [true, true])), 1, 'the first read');
  assert.equal(await parsesOf(async () => assert.deepEqual(await current(), [true, true])), 0, 'the cache holds it');
});

test('a view parses a document once for two readers', async () => {
  const ctx = await backlog();
  const view = await listingView(ctx);
  assert.equal(await parsesOf(() => onListingView(view, (v) => [recordReader(v)('S-1'), recordReader(v)('S-1')])), 1);
});

test('bl-complete parses each candidate whose row the cache does not hold, and no other', async () => {
  const ctx = await backlog();
  const titles = () => candidates(['state'], 'S-', ctx).map(({ description }) => description);
  assert.equal(await parsesOf(() => assert.deepEqual(titles(), ['story 1', 'story 2'])), 2);
  assert.equal(await parsesOf(() => assert.deepEqual(titles(), ['story 1', 'story 2'])), 0);
});

test('a record on a context that is no listing view parses its document, and does not open the parse cache that a view wrote', async (t) => {
  const ctx = await backlog();
  await selected(ctx, ['S-1']);
  const file = cacheFile(ctx);
  let opened = 0;
  replaceBuiltin(t, fs, 'lstatSync', (original, path, ...rest) => {
    if (String(path) === file) opened += 1;
    return original(path, ...rest);
  });
  assert.equal(await parsesOf(() => [record(ctx, 'S-1'), recordReader(ctx)('S-1')]), 2);
  assert.equal(opened, 0);
});

test('a command whose selection throws after a selection inside it parsed writes no rows', async () => {
  const cases = {
    'bl next, and the bl list that it runs, in a selection that throws': (view) =>
      assert.rejects(
        onListingView(view, async (v) => {
          await OPS.next.run({}, v);
          throw new Error('the selection fails');
        }),
        { message: 'the selection fails' },
      ),
    'bl list, whose sort fails after its selection parsed': (view) =>
      assert.rejects(
        OPS.list.run(
          { all: true, no_gate_check: true, sort: ['item_id == "S-1" ? 0.0 / 0.0 : double(id_number)'] },
          view,
        ),
        { message: /cannot order a number that is NaN/ },
      ),
  };
  for (const [name, run] of Object.entries(cases)) {
    const ctx = await backlog();
    assert.ok((await parsesOf(async () => run(await listingView(ctx)))) > 0, `${name}: it parses`);
    assert.deepEqual(writtenRows(ctx), {}, name);
  }
});
