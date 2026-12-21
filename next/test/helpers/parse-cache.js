// The parse cache of a test backlog (`next/store/parse-cache.js`, S-2172), as another process
// sees it (`cache-file.js`).
import { existsSync } from 'fs';
import * as cache from '../../store/parse-cache.js';
import { documentPath } from '../../store/document.js';
import { existingItem } from '../../store/items.js';
import { cacheHelpers } from './cache-file.js';

export const { cacheFile, withConnection, raiseVersion } = cacheHelpers(cache);

/**
 * Each row of the cache of `ctx`, by path.
 * @param {import('../../store/items.js').StoreContext} ctx
 * @returns {Record<string, { sha: unknown, outline: unknown }>}
 */
export const rowsOf = (ctx) =>
  withConnection(ctx, (db) =>
    Object.fromEntries(
      db
        .prepare('SELECT path, sha, outline FROM documents ORDER BY path')
        .all()
        .map(({ path, sha, outline }) => [String(path), { sha, outline }]),
    ),
  );

/**
 * `rowsOf` the cache of `ctx`, or none before its first write: the read of the rows makes the
 * file, and only a write makes the table.
 * @param {import('../../store/items.js').StoreContext} ctx
 */
export const writtenRows = (ctx) =>
  existsSync(cacheFile(ctx)) &&
  withConnection(ctx, (db) => db.prepare("SELECT name FROM sqlite_master WHERE name = 'documents'").get()) !== undefined
    ? rowsOf(ctx)
    : {};

/**
 * Give the row of the document of the item `id` the title `title`, and keep its SHA-256: the mark
 * of a record that was not parsed, which then has the row's title.
 * @param {import('../../store/items.js').StoreContext} ctx
 * @param {string} id
 * @param {string} title
 */
export function markRow(ctx, id, title) {
  const path = documentPath(existingItem(ctx, id));
  withConnection(ctx, (db) => {
    const { outline } = /** @type {{ outline: string }} */ (
      db.prepare('SELECT outline FROM documents WHERE path = ?').get(path)
    );
    db.prepare('UPDATE documents SET outline = ? WHERE path = ?').run(
      JSON.stringify({ ...JSON.parse(String(outline)), title }),
      path,
    );
  });
}
