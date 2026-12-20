// The parse cache of a test backlog (`next/store/parse-cache.js`, S-2172), as another process
// sees it (`cache-file.js`).
import * as cache from '../../store/parse-cache.js';
import { DOCUMENT } from '../../store/document.js';
import { existingItem } from '../../store/items.js';
import { cacheHelpers } from './cache-file.js';

export const { cacheFile, withConnection, raiseVersion } = cacheHelpers(cache);

/**
 * Give the row of the document of the item `id` the title `title`, and keep its SHA-256: the mark
 * of a record that was not parsed, which then has the row's title.
 * @param {import('../../store/items.js').StoreContext} ctx
 * @param {string} id
 * @param {string} title
 */
export function markRow(ctx, id, title) {
  const path = `${existingItem(ctx, id).path}/${DOCUMENT}`;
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
