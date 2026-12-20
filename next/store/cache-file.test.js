// The file rules that every cache takes from `cache-file.js` (F-229, S-2172), tested on each cache.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname } from 'path';
import * as commitCaches from '../test/helpers/commit-cache.js';
import { engineBacklog } from '../test/helpers/engine-backlog.js';
import * as parseCaches from '../test/helpers/parse-cache.js';
import * as commitCache from './commit-cache.js';
import * as parseCache from './parse-cache.js';

const VERSION_ERROR = (/** @type {string} */ file, /** @type {number} */ version) =>
  `${file} has schema version ${version + 1}, and this bl reads version ${version}.\n` +
  'A newer bl wrote it. Update bl: run `npm run reinstall` in the bl checkout.';

/** A read and a write of the parse cache: the parse of the document `doc`, kept in the cache. */
const parseReadWrite = (/** @type {any} */ ctx) => {
  const view = { ...ctx, parses: parseCache.keptParses() };
  assert.equal(parseCache.parsedDocument(view, 'doc', '# title').title, 'title');
  parseCache.writeParses(view);
};

/** A read and a write of the commit cache: the commit `head` kept after the commit that the read gives. */
const commitReadWrite = (/** @type {any} */ ctx, /** @type {string} */ head) =>
  commitCache.writeCache(ctx, commitCache.readCache(ctx, [])?.kept ?? null, null, head, []);

const CACHES = [
  {
    name: 'the parse cache leaves it',
    module: parseCache,
    helpers: parseCaches,
    use: parseReadWrite,
  },
  {
    name: 'the commit cache fails with the error of the version',
    module: commitCache,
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

/** Two damages of the schema that a newer SQLite may write: the pragmas still read the file's header. */
const DAMAGES = {
  'a schema statement that this SQLite cannot read': (/** @type {Buffer} */ bytes) =>
    bytes.indexOf('CREATE') === -1 ? assert.fail('no CREATE') : bytes.write('FUTURE', bytes.indexOf('CREATE')),
  'a first page of another type': (/** @type {Buffer} */ bytes) => (bytes[100] = 0),
};

for (const { name, module, helpers, use } of CACHES) {
  for (const [damage, apply] of Object.entries(DAMAGES)) {
    test(`a marked cache of a higher schema version whose schema this SQLite cannot read, with ${damage}: ${name}, and the file stays as it is`, () => {
      const ctx = engineBacklog();
      mkdirSync(dirname(helpers.cacheFile(ctx)), { recursive: true });
      helpers.withConnection(ctx, (db) => {
        db.exec('CREATE TABLE newer (value TEXT)');
        db.exec(`PRAGMA application_id = ${module.APPLICATION_ID}; PRAGMA user_version = ${module.VERSION + 1};`);
      });
      const bytes = readFileSync(helpers.cacheFile(ctx));
      apply(bytes);
      writeFileSync(helpers.cacheFile(ctx), bytes);
      use(ctx);
      assert.deepEqual(readFileSync(helpers.cacheFile(ctx)), bytes);
    });
  }
}

/** The mark of another application's database: no cache of bl has it. */
const OTHER_MARK = 777;

for (const { cacheName, module, helpers, table, readWrite } of FOREIGN) {
  test(`a database with the mark of another application is not ${cacheName}: a read and a write leave it as it is at every version, with no table, with a table of the cache's name, and with a schema that this SQLite cannot read`, () => {
    const files = {
      'no table': () => {},
      [`a table ${table} of its own`]: (/** @type {any} */ db) => {
        db.exec(`CREATE TABLE ${table} (message TEXT); INSERT INTO ${table} VALUES ('save')`);
      },
      'a schema that this SQLite cannot read': (/** @type {any} */ db) => db.exec('CREATE TABLE other (value TEXT)'),
    };
    for (let version = 0; version <= module.VERSION + 1; version += 1) {
      for (const [kind, make] of Object.entries(files)) {
        const ctx = engineBacklog();
        mkdirSync(dirname(helpers.cacheFile(ctx)), { recursive: true });
        helpers.withConnection(ctx, (db) => {
          make(db);
          db.exec(`PRAGMA application_id = ${OTHER_MARK}; PRAGMA user_version = ${version};`);
        });
        const bytes = readFileSync(helpers.cacheFile(ctx));
        if (kind === 'a schema that this SQLite cannot read')
          DAMAGES['a schema statement that this SQLite cannot read'](bytes);
        writeFileSync(helpers.cacheFile(ctx), bytes);
        readWrite(ctx);
        assert.deepEqual(readFileSync(helpers.cacheFile(ctx)), bytes, `${kind}, version ${version}`);
      }
    }
  });
}

const HEAD = 'c'.repeat(40);

/** Each cache, damages of its tables that keep its version and its mark, and what a cache built again holds. */
const DAMAGED = [
  {
    cacheName: 'the parse cache',
    helpers: parseCaches,
    damages: [
      'DROP TABLE documents',
      'ALTER TABLE documents RENAME COLUMN outline TO old',
      'ALTER TABLE documents RENAME COLUMN path TO old',
      'ALTER TABLE documents RENAME COLUMN sha TO old',
    ],
    readWrite: parseReadWrite,
    built: (/** @type {any} */ ctx) =>
      assert.deepEqual(
        parseCaches.withConnection(ctx, (db) =>
          db
            .prepare('SELECT path FROM documents')
            .all()
            .map(({ path }) => path),
        ),
        ['doc'],
      ),
  },
  {
    cacheName: 'the commit cache',
    helpers: commitCaches,
    damages: [
      'DROP TABLE kept',
      'DROP TABLE item_commits',
      'ALTER TABLE commits RENAME COLUMN entry TO old',
      'ALTER TABLE kept RENAME TO other',
    ],
    readWrite: (/** @type {any} */ ctx) => commitReadWrite(ctx, HEAD),
    built: (/** @type {any} */ ctx) => assert.equal(commitCache.readCache(ctx, [])?.kept, HEAD),
  },
];

for (const { cacheName, helpers, damages, readWrite, built } of DAMAGED) {
  test(`${cacheName} of this version whose tables are not its schema is built again by its next read and write`, () => {
    for (const damage of damages) {
      const ctx = engineBacklog();
      readWrite(ctx);
      helpers.withConnection(ctx, (db) => db.exec(damage));
      readWrite(ctx);
      built(ctx);
    }
  });
}
