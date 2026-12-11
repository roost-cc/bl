/**
 * sections-step.js — the migration step that brings each item's sections in
 * line with its type, every word kept (F-146 D6; S-2095). It runs fourth,
 * after `items.js` wrote each item's `index.md` and `state.json` in its new
 * directory; it rewrites the `index.md` by `sections.js` `migrateSections`.
 * An item is closed when the status in its `state.json` is a closed status
 * of its type; today's frontmatter (`ctx.items`) gives the Decision A4 lines.
 */

import { readFileSync } from 'fs';
import { join } from 'path';
import { DOCUMENT } from '../store/document.js';
import { STATE } from '../store/item-json.js';
import { idPrefixes, itemDefinition, statusesOf } from '../store/items.js';
import { newIds } from './ids.js';
import { storeContext } from './items.js';
import { migrateSections } from './sections.js';

/** @type {import('./txn.js').MigrationStep} */
export const SECTIONS = Object.freeze({
  name: 'sections',
  run({ root, items, ops }) {
    const ctx = storeContext(root);
    const ids = newIds(items, idPrefixes(ctx));
    for (const item of items) {
      const dir = join(root, ids.item(item).path);
      const text = readFileSync(join(dir, DOCUMENT), 'utf8');
      const { status } = JSON.parse(readFileSync(join(dir, STATE), 'utf8'));
      const closed = statusesOf(ctx, item.type).closed.includes(status);
      let out;
      try {
        out = migrateSections(text, itemDefinition(ctx, item.type), { ...item, closed });
      } catch (e) {
        throw new Error(`${item.path}: ${/** @type {Error} */ (e).message}`, { cause: e });
      }
      if (out !== text) ops.write(join(dir, DOCUMENT), out);
    }
  },
});
