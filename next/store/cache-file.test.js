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

const CACHES = [
  {
    name: 'the parse cache leaves it',
    module: parseCache,
    helpers: parseCaches,
    use: (/** @type {any} */ ctx) => {
      const view = { ...ctx, parses: parseCache.keptParses() };
      assert.equal(parseCache.parsedDocument(view, 'doc', '# title').title, 'title');
      parseCache.writeParses(view);
    },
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
