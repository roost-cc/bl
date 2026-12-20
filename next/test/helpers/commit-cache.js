// The commit cache of a test backlog (`next/store/commit-cache.js`, S-2171), as another process
// sees it: its file, a connection of its own, and a raise of its schema version.
import { join } from 'path';
import { DatabaseSync } from 'node:sqlite';
import { APPLICATION_ID, CACHE_FILE, VERSION } from '../../store/commit-cache.js';

/**
 * The path of the commit cache of `ctx`.
 * @param {import('../../store/items.js').StoreContext} ctx
 */
export const cacheFile = (ctx) => join(ctx.backlogDir, CACHE_FILE);

/**
 * Run `use` on a connection to the commit cache of `ctx`, as another process has one.
 * @template T
 * @param {import('../../store/items.js').StoreContext} ctx
 * @param {(db: DatabaseSync) => T} use
 * @returns {T}
 */
export function withConnection(ctx, use) {
  const db = new DatabaseSync(cacheFile(ctx));
  try {
    return use(db);
  } finally {
    db.close();
  }
}

/**
 * Give the commit cache of `ctx` a schema version higher than this bl reads, and the cache's mark,
 * as a newer bl leaves it, also in a new file.
 * @param {import('../../store/items.js').StoreContext} ctx
 */
export const raiseVersion = (ctx) =>
  withConnection(ctx, (db) =>
    db.exec(`PRAGMA user_version = ${VERSION + 1}; PRAGMA application_id = ${APPLICATION_ID};`),
  );
