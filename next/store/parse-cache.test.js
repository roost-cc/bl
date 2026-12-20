// The parse cache (`parse-cache.js`, S-2172): a read over many items takes the parse of a document
// from the row of its text, parses only a document with no such row, and keeps what it parsed.
// A test proves that a document was not parsed with a row of the document's own SHA-256 that
// holds another title: the record then has the row's title.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { appendFileSync, existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { DatabaseSync } from 'node:sqlite';
import { OPS } from '../commands/ops/index.js';
import { replaceBuiltin } from '../test/helpers/dir-reads.js';
import { createItems, engineBacklog } from '../test/helpers/engine-backlog.js';
import { cacheFile, markRow, raiseVersion, withConnection } from '../test/helpers/parse-cache.js';
import { signatureEntry } from '../test/helpers/signatures.js';
import { parseSource } from '../test/helpers/source-ast.js';
import { commitView } from './commit-view.js';
import { documentPath, outlineOf, parseDocument } from './document.js';
import { listingView, onListingView } from './graphs.js';
import { existingItem } from './items.js';
import { LOG } from './jsonl.js';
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
const documentOf = (ctx, id) => documentPath(existingItem(ctx, id));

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

/** `rowsOf` the cache, or none before the first write: the read of the rows makes the file, only a write makes the table. */
const writtenRows = (ctx) =>
  existsSync(cacheFile(ctx)) &&
  withConnection(ctx, (db) => db.prepare("SELECT name FROM sqlite_master WHERE name = 'documents'").get()) !== undefined
    ? rowsOf(ctx)
    : {};

/** The row that the cache keeps for `text`. */
const rowOf = (text) => ({ sha: digest(text), outline: JSON.stringify(outlineOf(parseDocument(text))) });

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
  const entry = signatureEntry(
    'Plan',
    'ann',
    '2026-11-02T00:00:00Z',
    digest(/** @type {string} */ (signedText(text, 'Plan'))),
  );
  appendFileSync(join(ctx.backlogDir, existingItem(ctx, 'S-1').path, LOG), `${JSON.stringify(entry)}\n`);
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
  writeFileSync(join(ctx.backlogDir, path), '# story 1\n\n## Summary\n\n- [ ] box\n');
  const good = rowOf(textOf(ctx, 'S-1'));
  const set = (/** @type {string} */ outline) => (db) =>
    db.prepare(`UPDATE documents SET outline = ${outline} WHERE path = ?`).run(path);
  const damages = {
    ...Object.fromEntries(
      ['{', '{"title":"x"}', JSON.stringify({ title: 'x', sections: [{ name: 'Summary' }] }), '7'].map((text) => [
        text,
        (db) => db.prepare('UPDATE documents SET outline = ? WHERE path = ?').run(text, path),
      ]),
    ),
    // Bytes that are not UTF-8, which a read as text gives as U+FFFD, in the title and in a section's name.
    'a title that is not UTF-8': set(`CAST(replace(outline, 'story', x'ff') AS TEXT)`),
    'a section name that is not UTF-8': set(`CAST(replace(outline, 'Summary', x'ff') AS TEXT)`),
  };
  for (const [name, damage] of Object.entries(damages)) {
    await selected(ctx, ['S-1']);
    withConnection(ctx, damage);
    assert.notDeepEqual(rowsOf(ctx)[path], good, name);
    assert.equal((await selected(ctx, ['S-1']))[0].title, 'story 1', name);
    assert.deepEqual(rowsOf(ctx)[path], good, name);
  }
  // A U+FFFD that is UTF-8 is a character of the outline.
  markRow(ctx, 'S-1', '\uFFFD from the cache');
  assert.equal((await selected(ctx, ['S-1']))[0].title, '\uFFFD from the cache');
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

test('a view parses a document once, also for two readers, and a selection that parsed nothing does not write the cache', async (t) => {
  const ctx = await backlog();
  await selected(ctx, ['S-1']);
  const view = await listingView(ctx);
  const path = documentOf(ctx, 'S-2');
  assert.equal(recordReader(view)('S-2').title, 'story 2');
  // The view's own row of the parse, with another title: the second reader takes the row and does not parse.
  const made = view.parses.kept.rows.get(path);
  view.parses.kept.rows.set(path, {
    ...made,
    outline: JSON.stringify({ ...JSON.parse(made.outline), title: 'from the view' }),
  });
  assert.equal(recordReader(view)('S-2').title, 'from the view');
  // Each opening of the cache checks its file first (`openCache`): one check is the read of the
  // rows, and a second would be a write.
  const file = cacheFile(ctx);
  let opened = 0;
  replaceBuiltin(t, fs, 'lstatSync', (original, path, ...rest) => {
    if (String(path) === file) opened += 1;
    return original(path, ...rest);
  });
  assert.equal((await selected(ctx, ['S-1']))[0].title, 'story 1');
  assert.equal(opened, 1, 'the selection reads the cache and does not write it');
});

test('a selection that throws writes no rows, also when a call that it makes, or a call beside it on the view, writes after it parsed', async () => {
  /** A selection on `view` that parses S-1, then runs `then` and throws. */
  const failing = (view, then) =>
    assert.rejects(
      onListingView(view, async (v) => {
        recordReader(v)('S-1');
        await then(v);
        throw new Error('the selection fails');
      }),
      { message: 'the selection fails' },
    );
  const empty = (view) => onListingView(view, () => []);
  const cases = {
    'a later call on the listing view': async (view) => {
      await failing(view, async () => {});
      await empty(view);
    },
    'a later call on the commit view': async (view) => {
      const committed = await commitView(view);
      await failing(committed, async () => {});
      await empty(committed);
    },
    'a call that the selection makes': (view) => failing(view, empty),
    'a call that the selection makes, which parses': (view) =>
      failing(view, (v) => onListingView(v, (inner) => recordReader(inner)('S-2'))),
    'a call on a commit view that the selection makes, which parses': (view) =>
      failing(view, async (v) => onListingView(await commitView(v), (inner) => recordReader(inner)('S-2'))),
    'bl next, and the bl list that it runs, in a selection': (view) => failing(view, (v) => OPS.next.run({}, v)),
    'bl list, which sorts after its selection parsed': (view) =>
      assert.rejects(
        OPS.list.run(
          { all: true, no_gate_check: true, sort: ['item_id == "S-1" ? 0.0 / 0.0 : double(id_number)'] },
          view,
        ),
        { message: /cannot order a number that is NaN/ },
      ),
    'a call beside it that ends first': async (view) => {
      let go;
      const wait = new Promise((resolve) => (go = resolve));
      const running = failing(view, () => wait);
      await empty(view);
      go();
      await running;
    },
  };
  for (const [name, run] of Object.entries(cases)) {
    const ctx = await backlog();
    await run(await listingView(ctx));
    assert.deepEqual(writtenRows(ctx), {}, name);
  }
});

test('a call inside a selection gives its rows to that selection, which writes them when it ends', async () => {
  const ctx = await backlog();
  await onListingView(ctx, async (view) => {
    await onListingView(view, (inner) => recordReader(inner)('S-2'));
    assert.deepEqual(writtenRows(ctx), {});
  });
  assert.deepEqual(Object.keys(writtenRows(ctx)), [documentOf(ctx, 'S-2')]);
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

test('a parse cache that another process is writing: the selection does not wait, gives the right records and leaves the cache as it is', async (t) => {
  const ctx = await backlog();
  await selected(ctx, ['S-1']);
  markRow(ctx, 'S-1', 'from the cache');
  const before = rowsOf(ctx);
  const other = new DatabaseSync(cacheFile(ctx));
  try {
    // The other process is at the end of its write: this selection gets nothing from the cache, and writes nothing.
    other.exec('BEGIN EXCLUSIVE');
    // SQLite's wait for a locked file (`busy_timeout`) of each connection of the cache, at the start
    // of its read and of its write. `replaceBuiltin` does not keep `this`, so the method is replaced here.
    const exec = DatabaseSync.prototype.exec;
    /** @type {Array<[string, number]>} */
    const waits = [];
    DatabaseSync.prototype.exec = function (/** @type {string} */ sql) {
      if (sql.startsWith('BEGIN')) waits.push([sql, this.prepare('PRAGMA busy_timeout').get().timeout]);
      return exec.call(this, sql);
    };
    t.after(() => {
      DatabaseSync.prototype.exec = exec;
    });
    const [one, two] = await selected(ctx, ['S-1', 'S-2']);
    DatabaseSync.prototype.exec = exec;
    assert.deepEqual([one.title, two.title], ['story 1', 'story 2']);
    assert.deepEqual(waits, [
      ['BEGIN', 0],
      ['BEGIN IMMEDIATE', 0],
    ]);
    other.exec('ROLLBACK');
  } finally {
    other.close();
  }
  assert.deepEqual(rowsOf(ctx), before);
});

const PACKAGES_CHANGED =
  'the packages of the Markdown parse changed: raise VERSION in next/store/parse-cache.js, and set PARSER_PACKAGES to these versions';

/**
 * Assert that `PARSER_PACKAGES` holds each package that the Markdown parse of document.js runs, at
 * its version in the `packages` of a `package-lock.json`. Each installation of a package (a key of
 * `lock`) is walked, so that two copies of one version that resolve other dependencies are both seen.
 * A package's dependencies are its `dependencies`, its `peerDependencies`, and its optional ones,
 * `optionalDependencies` and the optional peers of `peerDependenciesMeta`, when they are installed.
 * @param {Record<string, any>} lock
 */
function assertParserPackages(lock) {
  /**
   * The lockfile key of the package `name` as the package at `from` loads it: the nearest
   * `node_modules` up from it. `null` for no such key, which is a fault unless `optional`.
   */
  const resolved = (/** @type {string} */ from, /** @type {string} */ name, optional = false) => {
    for (let dir = from; ; dir = dir.slice(0, dir.lastIndexOf('node_modules/')).replace(/\/$/, '')) {
      const key = `${dir === '' ? '' : `${dir}/`}node_modules/${name}`;
      if (Object.hasOwn(lock, key)) return key;
      if (dir !== '') continue;
      if (optional) return null;
      assert.fail(`package-lock.json has no ${name} for ${from === '' ? 'document.js' : from}: ${PACKAGES_CHANGED}`);
    }
  };
  const source = readFileSync(new URL('./document.js', import.meta.url), 'utf8');
  const imported = parseSource(source)
    .body.filter((node) => node.type === 'ImportDeclaration' && !/^(\.|node:)/.test(node.source.value))
    .map((node) => node.source.value);
  /** @type {Record<string, string>} */
  const versions = {};
  const visited = new Set();
  const visit = (key) => {
    if (visited.has(key)) return;
    visited.add(key);
    const name = key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
    const { version } = lock[key];
    if (Object.hasOwn(versions, name) && versions[name] !== version) {
      assert.fail(`two versions of ${name}, ${versions[name]} and ${version}: ${PACKAGES_CHANGED}`);
    }
    versions[name] = version;
    const {
      dependencies = {},
      peerDependencies = {},
      optionalDependencies = {},
      peerDependenciesMeta = {},
    } = lock[key];
    const optional = new Set([
      ...Object.keys(optionalDependencies),
      ...Object.keys(peerDependenciesMeta).filter((dep) => peerDependenciesMeta[dep].optional === true),
    ]);
    for (const dep of new Set([...Object.keys(dependencies), ...Object.keys(peerDependencies), ...optional])) {
      const found = resolved(key, dep, optional.has(dep));
      if (found !== null) visit(found);
    }
  };
  for (const name of imported) visit(resolved('', name));
  assert.deepEqual({ ...PARSER_PACKAGES }, versions, PACKAGES_CHANGED);
}

/** The `packages` of bl's `package-lock.json`. */
const lockPackages = () =>
  JSON.parse(readFileSync(new URL('../../package-lock.json', import.meta.url), 'utf8')).packages;

test('PARSER_PACKAGES holds each package that the Markdown parse of document.js runs, at the version of package-lock.json', () => {
  assertParserPackages(lockPackages());
});

test('the check of PARSER_PACKAGES walks each installation of a package, and says to raise VERSION when two installations differ', () => {
  const nested = 'node_modules/mdast-util-to-markdown/node_modules/';
  const changed = (/** @type {Record<string, any>} */ edit) => () =>
    assertParserPackages({ ...lockPackages(), ...edit });
  const instructed = (/** @type {string} */ name) =>
    new RegExp(`^two versions of ${name}, .*: ${PACKAGES_CHANGED.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
  const decode = lockPackages()['node_modules/micromark-util-decode-string'];
  // A second copy of the same version of micromark-util-decode-string, which loads another micromark-util-symbol.
  assert.throws(
    changed({
      [`${nested}micromark-util-decode-string`]: decode,
      [`${nested}micromark-util-symbol`]: { version: '2.0.0' },
    }),
    { message: instructed('micromark-util-symbol') },
  );
  // A second copy of another version.
  assert.throws(changed({ [`${nested}micromark-util-decode-string`]: { ...decode, version: '2.0.0' } }), {
    message: instructed('micromark-util-decode-string'),
  });
});

test('the check of PARSER_PACKAGES walks the optional and peer dependencies that are installed, and says to raise VERSION for a package that it cannot find', () => {
  const lock = lockPackages();
  const debug = lock['node_modules/debug'];
  const nested = 'node_modules/debug/node_modules/';
  /** The error of the check on the lock with `edit`, or `null` when it passes. */
  const fault = (/** @type {(lock: Record<string, any>) => void} */ edit) => {
    const changed = structuredClone(lock);
    edit(changed);
    try {
      assertParserPackages(changed);
      return null;
    } catch (error) {
      return /** @type {Error} */ (error).message;
    }
  };
  const extra = { version: '1.0.0' };
  const cases = {
    'an installed optional dependency': (l) => {
      l['node_modules/debug'] = { ...debug, optionalDependencies: { extra: '1' } };
      l['node_modules/extra'] = extra;
    },
    'an installed optional dependency in its own node_modules': (l) => {
      l['node_modules/debug'] = { ...debug, optionalDependencies: { extra: '1' } };
      l[`${nested}extra`] = extra;
    },
    'an installed peer dependency': (l) => {
      l['node_modules/debug'] = { ...debug, peerDependencies: { extra: '1' } };
      l['node_modules/extra'] = extra;
    },
    'an installed optional peer dependency': (l) => {
      l['node_modules/supports-color'] = extra;
    },
    'a missing dependency': (l) => {
      l['node_modules/debug'] = { ...debug, dependencies: { ...debug.dependencies, extra: '1' } };
    },
    'a missing peer dependency': (l) => {
      l['node_modules/debug'] = { ...debug, peerDependencies: { extra: '1' } };
    },
    'a missing package that document.js imports': (l) => {
      delete l['node_modules/mdast-util-from-markdown'];
    },
    'a missing package that one of them imports': (l) => {
      delete l['node_modules/micromark'];
    },
  };
  for (const [name, edit] of Object.entries(cases)) {
    assert.ok(String(fault(edit)).includes(PACKAGES_CHANGED), name);
  }
  // An optional dependency that is not installed is not run.
  assert.equal(
    fault((l) => {
      l['node_modules/debug'] = { ...debug, optionalDependencies: { extra: '1' } };
    }),
    null,
  );
});
