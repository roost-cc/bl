// The file rules that every cache takes from `cache-file.js`, tested on each cache.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname } from 'path';
import * as commitCaches from '../test/helpers/commit-cache.js';
import { copies, engineBacklog } from '../test/helpers/engine-backlog.js';
import * as parseCaches from '../test/helpers/parse-cache.js';
import * as commitCache from './commit-cache.js';
import * as parseCache from './parse-cache.js';

/** A copy of its own of the default `engineBacklog`, which the file builds once. */
const backlog = copies(() => engineBacklog());

const VERSION_ERROR = (/** @type {string} */ file, /** @type {number} */ version) =>
  `${file} has schema version ${version + 1}, and this bl reads version ${version}.\n` +
  'A newer bl wrote it. Update bl: run `npm run reinstall` in the bl checkout.';

/** A read and a write of the parse cache: the parse of the document `doc`, kept in the cache. */
const parseReadWrite = (/** @type {any} */ ctx) => {
  const view = { ...ctx, parses: parseCache.keptParses() };
  assert.equal(parseCache.parsedDocument(view, 'doc', '# title').title, 'title');
  parseCache.writeParses(view);
};

const CACHES = [
  {
    name: 'the parse cache leaves it',
    helpers: parseCaches,
    use: parseReadWrite,
  },
  {
    name: 'the commit cache fails with the error of the version',
    helpers: commitCaches,
    use: (/** @type {any} */ ctx) =>
      assert.throws(() => commitCache.readCache(ctx, []), {
        message: VERSION_ERROR(commitCache.CACHE_FILE, commitCache.VERSION),
      }),
  },
];

/** Each cache with a table of its own name, and a read and a write of it, which find no cache in a foreign file. */
const FOREIGN = [
  {
    cacheName: 'the parse cache',
    module: parseCache,
    helpers: parseCaches,
    table: 'documents',
    readWrite: parseReadWrite,
  },
  {
    cacheName: 'the commit cache',
    module: commitCache,
    helpers: commitCaches,
    table: 'commits',
    readWrite: (/** @type {any} */ ctx) => {
      assert.equal(commitCache.readCache(ctx, []), null);
      commitCache.writeCache(ctx, null, null, 'b'.repeat(40), []);
    },
  },
];

/** A damage of the schema that a newer SQLite may write: a schema statement that this SQLite cannot read. The pragmas still read the file's header. */
const unreadableSchema = (/** @type {Buffer} */ bytes) =>
  bytes.indexOf('CREATE') === -1 ? assert.fail('no CREATE') : bytes.write('FUTURE', bytes.indexOf('CREATE'));

for (const { name, helpers, use } of CACHES) {
  test(`a marked cache of a higher schema version whose schema this SQLite cannot read: ${name}, and the file stays as it is`, () => {
    const ctx = backlog();
    mkdirSync(dirname(helpers.cacheFile(ctx)), { recursive: true });
    helpers.withConnection(ctx, (db) => db.exec('CREATE TABLE newer (value TEXT)'));
    helpers.raiseVersion(ctx);
    const bytes = readFileSync(helpers.cacheFile(ctx));
    unreadableSchema(bytes);
    writeFileSync(helpers.cacheFile(ctx), bytes);
    use(ctx);
    assert.deepEqual(readFileSync(helpers.cacheFile(ctx)), bytes);
  });
}

/** The mark of another application's database: no cache of bl has it. */
const OTHER_MARK = 777;

for (const { cacheName, module, helpers, table, readWrite } of FOREIGN) {
  test(`a database with the mark of another application and a table of the cache's name, at the cache's version, is not ${cacheName}: a read and a write leave it as it is`, () => {
    const ctx = backlog();
    mkdirSync(dirname(helpers.cacheFile(ctx)), { recursive: true });
    helpers.withConnection(ctx, (db) => {
      db.exec(`CREATE TABLE ${table} (message TEXT); INSERT INTO ${table} VALUES ('save')`);
      db.exec(`PRAGMA application_id = ${OTHER_MARK}; PRAGMA user_version = ${module.VERSION};`);
    });
    const bytes = readFileSync(helpers.cacheFile(ctx));
    readWrite(ctx);
    assert.deepEqual(readFileSync(helpers.cacheFile(ctx)), bytes);
  });
}
