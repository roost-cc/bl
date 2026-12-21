// A cache file of a test backlog (`next/store/cache-file.js`), as another process sees it: its
// file, a connection of its own, and a raise of its schema version. `commit-cache.js` and
// `parse-cache.js` beside this file give these for each cache.
import { join } from 'path';
import { DatabaseSync } from 'node:sqlite';

/**
 * The helpers of one cache.
 * @param {{ CACHE_FILE: string, VERSION: number, APPLICATION_ID: number }} cache  the cache's module
 */
export function cacheHelpers({ CACHE_FILE, VERSION, APPLICATION_ID }) {
  /**
   * The path of the cache of `ctx`.
   * @param {import('../../store/items.js').StoreContext} ctx
   */
  const cacheFile = (ctx) => join(ctx.backlogDir, CACHE_FILE);

  /**
   * Run `use` on a connection to the cache of `ctx`, as another process has one.
   * @template T
   * @param {import('../../store/items.js').StoreContext} ctx
   * @param {(db: DatabaseSync) => T} use
   * @returns {T}
   */
  function withConnection(ctx, use) {
    const db = new DatabaseSync(cacheFile(ctx));
    try {
      return use(db);
    } finally {
      db.close();
    }
  }

  /**
   * Give the cache of `ctx` a schema version higher than this bl reads, and the cache's mark, as
   * a newer bl leaves it, also in a new file.
   * @param {import('../../store/items.js').StoreContext} ctx
   */
  const raiseVersion = (ctx) =>
    withConnection(ctx, (db) =>
      db.exec(`PRAGMA user_version = ${VERSION + 1}; PRAGMA application_id = ${APPLICATION_ID};`),
    );

  return { cacheFile, withConnection, raiseVersion };
}
