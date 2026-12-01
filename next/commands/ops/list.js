/**
 * list.js — `bl list`: select items into records (F-150 D1; commands.md
 * D-433, D-434, D-436, D-437). `commands.yaml` lines such as
 * `state: { op: list, args: [--id] }` make other read commands of it.
 *
 * 1. Candidates: with `--id`, those items, each through `existingItem`, so an
 *    unknown id is an error that names it; otherwise every item (`listItems`).
 * 2. Records: one `recordReader` for the whole run, each record through
 *    `engineRecord`, so `closed` and the read run state are the engine's
 *    (F-139 Decision A5).
 * 3. Filters: every filter given must match. `--type` keeps those types,
 *    `--under` the items below one of those items at any depth
 *    (`descendantsOf`), `--grep` the records whose `body` matches. Without
 *    `--all`, a closed record is left out; with `--id` it stays, because the
 *    caller named it.
 * 4. Order: by `id_prefix`, then `id_number` (D-434).
 *
 * The `--grep` regex, each `--type` and each `--under` id are checked before
 * any record is read.
 */

import { engineRecord } from '../../engine/conditions.js';
import { descendantsOf, graphValues } from '../../store/graphs.js';
import { existingItem, itemType, listItems } from '../../store/items.js';
import { recordReader } from '../../store/record.js';
import RECORD_SCHEMA from '../../config/schemas/record.schema.json' with { type: 'json' };

/**
 * The regex of `--grep`, as `new RegExp(value, 'm')` compiles it. A value
 * that does not compile is an error that names `--grep`.
 * @param {string} value
 */
function grepRegex(value) {
  try {
    return new RegExp(value, 'm');
  } catch (e) {
    throw new Error(`--grep: ${/** @type {Error} */ (e).message}`);
  }
}

/**
 * The default order of records (D-434): by `id_prefix` by code unit, then
 * by `id_number`.
 * @param {Record<string, any>} a
 * @param {Record<string, any>} b
 */
const byId = (a, b) => (a.id_prefix < b.id_prefix ? -1 : a.id_prefix > b.id_prefix ? 1 : a.id_number - b.id_number);

/** @type {import('./index.js').Op} */
export const list = {
  args: {
    '--id': { nargs: '+', help: 'only these items, closed or not' },
    '--type': { nargs: '+', help: 'only the items of these types' },
    '--under': { nargs: '+', help: 'only the items below one of these items, at any depth' },
    '--all': { action: 'store_true', help: 'keep closed items too' },
    '--grep': { help: 'only the items whose index.md matches this JavaScript regex' },
  },
  schema: RECORD_SCHEMA,
  run: ({ id: ids, type: types, under, all, grep }, ctx) => {
    const regex = grep == null ? null : grepRegex(/** @type {string} */ (grep));
    const kept = types == null ? null : new Set(/** @type {string[]} */ (types).map((t) => itemType(ctx, t)));
    const graphs = graphValues(ctx);
    const below =
      under == null
        ? null
        : new Set(/** @type {string[]} */ (under).flatMap((u) => descendantsOf(graphs, existingItem(ctx, u).id)));
    const named = ids != null;
    const candidates = named
      ? [...new Map(/** @type {string[]} */ (ids).map((i) => [existingItem(ctx, i).id, null])).keys()]
      : listItems(ctx).map((item) => item.id);
    const read = recordReader(ctx);
    return candidates
      .map((id) => engineRecord(ctx, ctx.flowSet, read(id)))
      .filter(
        (record) =>
          (kept === null || kept.has(record.type)) &&
          (below === null || below.has(record.item_id)) &&
          (named || all || !record.closed) &&
          (regex === null || regex.test(record.body)),
      )
      .sort(byId);
  },
};
