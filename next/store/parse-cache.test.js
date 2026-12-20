// The parse cache (`parse-cache.js`, S-2172): a read over many items takes the parse of a document
// from the row of its text, parses only a document with no such row, and keeps what it parsed.
// A test proves that a document was not parsed with a row of the document's own SHA-256 that
// holds another title: the record then has the row's title.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { DatabaseSync } from 'node:sqlite';
import { createItems, engineBacklog } from '../test/helpers/engine-backlog.js';
import { cacheFile, raiseVersion, withConnection } from '../test/helpers/parse-cache.js';
import { parseSource } from '../test/helpers/source-ast.js';
import { commitView } from './commit-view.js';
import { DOCUMENT, outlineOf, parseDocument } from './document.js';
import { listingView, onListingView } from './graphs.js';
import { existingItem } from './items.js';
import { APPLICATION_ID, PARSER_PACKAGES, VERSION } from './parse-cache.js';
import { record, recordReader } from './record.js';
import { digest, signedText } from './signatures.js';

const DRAFT = { status: 'draft', run: 'idle' };

/** A committed backlog with the stories S-1 and S-2. */
async function backlog() {
  const ctx = engineBacklog();
  await createItems(ctx, [
    { type: 'story', state: DRAFT },
    { type: 'story', state: DRAFT },
  ]);
  return ctx;
}

/** The backlog path of the document of the item `id`. */
const documentOf = (ctx, id) => `${existingItem(ctx, id).path}/${DOCUMENT}`;

/** The text of the document of the item `id`, on disk. */
const textOf = (ctx, id) => readFileSync(join(ctx.backlogDir, documentOf(ctx, id)), 'utf8');

/** The records of `ids`, built in one selection on a listing view of `ctx`. */
const selected = (ctx, ids) => onListingView(ctx, (view) => ids.map(recordReader(view)));

/** Each row of the cache, by path. */
const rowsOf = (ctx) =>
  withConnection(ctx, (db) =>
    Object.fromEntries(
      db
        .prepare('SELECT path, sha, outline FROM documents ORDER BY path')
        .all()
        .map(({ path, sha, outline }) => [path, { sha, outline }]),
    ),
  );

/** The row that the cache keeps for `text`. */
const rowOf = (text) => ({ sha: digest(text), outline: JSON.stringify(outlineOf(parseDocument(text))) });

/** Give the row of the item `id` the title `title`, and keep its SHA-256: the mark of a record that was not parsed. */
function markRow(ctx, id, title) {
  const path = documentOf(ctx, id);
  withConnection(ctx, (db) => {
    const { outline } = db.prepare('SELECT outline FROM documents WHERE path = ?').get(path);
    db.prepare('UPDATE documents SET outline = ? WHERE path = ?').run(
      JSON.stringify({ ...JSON.parse(String(outline)), title }),
      path,
    );
  });
}

test('a selection keeps the outline of each document that it parsed, one row for each, with the SHA-256 of its text', async () => {
  const ctx = await backlog();
  const [one, two] = await selected(ctx, ['S-1', 'S-2']);
  assert.deepEqual([one.title, two.title], ['story 1', 'story 2']);
  assert.deepEqual(rowsOf(ctx), {
    [documentOf(ctx, 'S-1')]: rowOf(textOf(ctx, 'S-1')),
    [documentOf(ctx, 'S-2')]: rowOf(textOf(ctx, 'S-2')),
  });
  withConnection(ctx, (db) => {
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, VERSION);
    assert.equal(db.prepare('PRAGMA application_id').get().application_id, APPLICATION_ID);
  });
});

test('a record on a listing view comes from the row of its document and is the record of a parse; the document is not parsed', async () => {
  const ctx = await backlog();
  const path = join(ctx.backlogDir, documentOf(ctx, 'S-1'));
  writeFileSync(path, `${textOf(ctx, 'S-1')}\n## Notes\n\n- [x] one\n  - [ ]   two **bold**\n\n    more\n`);
  const parsed = record(ctx, 'S-1');
  assert.deepEqual(await selected(ctx, ['S-1']), [parsed]);
  // The second selection builds the same record from the row.
  assert.deepEqual(await selected(ctx, ['S-1']), [parsed]);
  markRow(ctx, 'S-1', 'from the cache');
  assert.deepEqual(await selected(ctx, ['S-1']), [{ ...parsed, title: 'from the cache' }]);
});

test("the record's signatures read the sections of the row: a signed document is not parsed for them", async () => {
  const ctx = await backlog();
  const text = '# signed\n\n## Summary\n\nOne.\n\n## Plan\n\nTwo.\n';
  writeFileSync(join(ctx.backlogDir, documentOf(ctx, 'S-1')), text);
  const entry = {
    at: '2026-11-02T00:00:00Z',
    event: 'signature',
    section: 'Plan',
    principal: 'ann',
    sha256: digest(/** @type {string} */ (signedText(text, 'Plan'))),
    sig: '-----BEGIN SSH SIGNATURE-----\nU1NIU0lHAAAAAQ==\n-----END SSH SIGNATURE-----\n',
  };
  appendFileSync(join(ctx.backlogDir, existingItem(ctx, 'S-1').path, 'log.jsonl'), `${JSON.stringify(entry)}\n`);
  const current = async () => (await selected(ctx, ['S-1']))[0].signatures.map((s) => s.current);
  assert.deepEqual(await current(), [true]);
  assert.deepEqual(await current(), [true]);
  // The row now gives the section Plan the range of Summary: the signed text is another one.
  const path = documentOf(ctx, 'S-1');
  withConnection(ctx, (db) => {
    const outline = JSON.parse(String(db.prepare('SELECT outline FROM documents WHERE path = ?').get(path).outline));
    const [summary, plan] = outline.sections;
    outline.sections = [summary, { ...summary, name: plan.name }];
    db.prepare('UPDATE documents SET outline = ? WHERE path = ?').run(JSON.stringify(outline), path);
  });
  assert.deepEqual(await current(), [false]);
});

test('a document whose text changed is parsed, and the selection replaces its row; the row of another document stays', async () => {
  const ctx = await backlog();
  await selected(ctx, ['S-1', 'S-2']);
  markRow(ctx, 'S-1', 'from the cache');
  markRow(ctx, 'S-2', 'from the cache');
  const text = '# changed\n\n## Summary\n\nNew text.\n';
  writeFileSync(join(ctx.backlogDir, documentOf(ctx, 'S-1')), text);
  const [one, two] = await selected(ctx, ['S-1', 'S-2']);
  assert.deepEqual([one.title, one.sections, two.title], ['changed', { Summary: 'New text.' }, 'from the cache']);
  assert.deepEqual(rowsOf(ctx)[documentOf(ctx, 'S-1')], rowOf(text));
  assert.equal(JSON.parse(rowsOf(ctx)[documentOf(ctx, 'S-2')].outline).title, 'from the cache');
});

test('a row whose outline is not JSON, or is not an outline, is not used: the document is parsed, and the selection replaces the row', async () => {
  const ctx = await backlog();
  const path = documentOf(ctx, 'S-1');
  const good = rowOf(textOf(ctx, 'S-1'));
  for (const damaged of ['{', '{"title":"x"}', JSON.stringify({ title: 'x', sections: [{ name: 'Summary' }] }), '7']) {
    await selected(ctx, ['S-1']);
    withConnection(ctx, (db) => db.prepare('UPDATE documents SET outline = ? WHERE path = ?').run(damaged, path));
    assert.equal((await selected(ctx, ['S-1']))[0].title, 'story 1', damaged);
    assert.deepEqual(rowsOf(ctx)[path], good, damaged);
  }
});

test('a record on a context that is no listing view is parsed, and makes and reads no cache file', async () => {
  const ctx = await backlog();
  assert.equal(record(ctx, 'S-1').title, 'story 1');
  assert.equal(existsSync(cacheFile(ctx)), false);
  await selected(ctx, ['S-1']);
  markRow(ctx, 'S-1', 'from the cache');
  assert.equal(record(ctx, 'S-1').title, 'story 1');
  assert.equal(recordReader(ctx)('S-1').title, 'story 1');
});

test('a commit view and a listing view take their parses from the one cache, each for the text that it reads', async () => {
  const ctx = await backlog();
  const committed = textOf(ctx, 'S-1');
  const view = await commitView(ctx);
  assert.equal((await onListingView(view, (v) => recordReader(v)('S-1'))).title, 'story 1');
  assert.deepEqual(rowsOf(ctx)[documentOf(ctx, 'S-1')], rowOf(committed));
  markRow(ctx, 'S-1', 'from the cache');
  assert.equal((await selected(ctx, ['S-1']))[0].title, 'from the cache');
  assert.equal((await onListingView(await commitView(ctx), (v) => recordReader(v)('S-1'))).title, 'from the cache');
  // A change on disk that is not committed: the listing view parses it, and the commit view then parses the commit's text.
  const edited = '# edited on disk\n';
  writeFileSync(join(ctx.backlogDir, documentOf(ctx, 'S-1')), edited);
  assert.equal((await selected(ctx, ['S-1']))[0].title, 'edited on disk');
  assert.deepEqual(rowsOf(ctx)[documentOf(ctx, 'S-1')], rowOf(edited));
  assert.equal((await onListingView(await commitView(ctx), (v) => recordReader(v)('S-1'))).title, 'story 1');
  assert.deepEqual(rowsOf(ctx)[documentOf(ctx, 'S-1')], rowOf(committed));
});

test('a view parses a document once, also for two readers, and a selection that parsed nothing does not write the cache', async () => {
  const ctx = await backlog();
  await selected(ctx, ['S-1']);
  const view = await listingView(ctx);
  recordReader(view)('S-2');
  recordReader(view)('S-2');
  assert.deepEqual([...view.parses.fresh.keys()], [documentOf(ctx, 'S-2')]);
  // Another process has started a write, which a second write would end with an error of SQLite:
  // a selection that made no row starts no write, so the other write commits.
  const other = new DatabaseSync(cacheFile(ctx));
  try {
    other.exec('BEGIN IMMEDIATE');
    other.prepare('UPDATE documents SET sha = sha').run();
    assert.equal((await selected(ctx, ['S-1']))[0].title, 'story 1');
    other.exec('COMMIT');
  } finally {
    other.close();
  }
});

test('a parse cache of a higher schema version is not used and not changed: the selection parses each document and gives the right records, and the file stays as it is', async () => {
  const ctx = await backlog();
  await selected(ctx, ['S-1']);
  markRow(ctx, 'S-1', 'from the cache');
  raiseVersion(ctx);
  const before = readFileSync(cacheFile(ctx));
  assert.deepEqual(
    (await selected(ctx, ['S-1', 'S-2'])).map(({ title }) => title),
    ['story 1', 'story 2'],
  );
  assert.deepEqual(readFileSync(cacheFile(ctx)), before);
});

test('a parse cache of a lower schema version is emptied and built again with this schema', async () => {
  const ctx = await backlog();
  await selected(ctx, ['S-1', 'S-2']);
  markRow(ctx, 'S-1', 'from the cache');
  withConnection(ctx, (db) => db.exec(`PRAGMA user_version = ${VERSION - 1}`));
  assert.equal((await selected(ctx, ['S-1']))[0].title, 'story 1');
  assert.deepEqual(rowsOf(ctx), { [documentOf(ctx, 'S-1')]: rowOf(textOf(ctx, 'S-1')) });
  withConnection(ctx, (db) => assert.equal(db.prepare('PRAGMA user_version').get().user_version, VERSION));
});

test('a parse cache file that is not a database is removed and built again', async () => {
  const ctx = await backlog();
  await selected(ctx, ['S-1']);
  writeFileSync(cacheFile(ctx), 'not a database, and longer than the header of one: ' + 'x'.repeat(200));
  assert.equal((await selected(ctx, ['S-1']))[0].title, 'story 1');
  assert.deepEqual(rowsOf(ctx), { [documentOf(ctx, 'S-1')]: rowOf(textOf(ctx, 'S-1')) });
});

test('a parse cache that another process is writing: the selection does not wait, gives the right records and leaves the cache as it is', async () => {
  const ctx = await backlog();
  await selected(ctx, ['S-1']);
  markRow(ctx, 'S-1', 'from the cache');
  const before = rowsOf(ctx);
  const other = new DatabaseSync(cacheFile(ctx));
  try {
    // The other process is at the end of its write: this selection gets nothing from the cache, and writes nothing.
    other.exec('BEGIN EXCLUSIVE');
    const [one, two] = await selected(ctx, ['S-1', 'S-2']);
    assert.deepEqual([one.title, two.title], ['story 1', 'story 2']);
    other.exec('ROLLBACK');
  } finally {
    other.close();
  }
  assert.deepEqual(rowsOf(ctx), before);
});

test('PARSER_PACKAGES holds each package that the Markdown parse of document.js runs, at the version of package-lock.json', () => {
  const lock = JSON.parse(readFileSync(new URL('../../package-lock.json', import.meta.url), 'utf8')).packages;
  /** The lockfile key of the package `name` as the package at `from` loads it: the nearest `node_modules` up from it. */
  const resolved = (from, name) => {
    for (let dir = from; ; dir = dir.slice(0, dir.lastIndexOf('node_modules/')).replace(/\/$/, '')) {
      const key = `${dir === '' ? '' : `${dir}/`}node_modules/${name}`;
      if (Object.hasOwn(lock, key)) return key;
      if (dir === '') throw new Error(`package-lock.json has no ${name} for ${from}`);
    }
  };
  const source = readFileSync(new URL('./document.js', import.meta.url), 'utf8');
  const imported = parseSource(source)
    .body.filter((node) => node.type === 'ImportDeclaration' && !/^(\.|node:)/.test(node.source.value))
    .map((node) => node.source.value);
  /** @type {Record<string, string>} */
  const versions = {};
  const visit = (key) => {
    const name = key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
    if (Object.hasOwn(versions, name)) {
      assert.equal(versions[name], lock[key].version, `two versions of ${name}`);
      return;
    }
    versions[name] = lock[key].version;
    for (const dep of Object.keys(lock[key].dependencies ?? {})) visit(resolved(key, dep));
  };
  for (const name of imported) visit(resolved('', name));
  assert.deepEqual(
    { ...PARSER_PACKAGES },
    versions,
    'the packages of the Markdown parse changed: raise VERSION in next/store/parse-cache.js, and set PARSER_PACKAGES to these versions',
  );
});
