/**
 * next.js — `bl next`: the next work unit, by the backlog's priority, that
 * the operator can work on now, and each unit skipped on the way with its
 * reason (F-171 D1, Decision A4; commands.md D-447, D-448, D-449, D-500).
 *
 * 1. Open units, on a listing view (`listingView`, S-2108): the items that
 *    are their own work unit (`workUnit`) and are not closed (`itemClosed`).
 *    Both are read before a record is built, and this step builds a record
 *    (`engineRecord`) only for an open unit. It keeps the unit only when the
 *    record is not `closed` either: the build reads `state.json` again, and
 *    another session can close the item in between. Step 4 also builds the
 *    record of each item below a candidate that has a dependency entry to an
 *    item outside the candidate, closed or not.
 * 2. Unit order: the units of the rank chain in chain order, then the open
 *    units that the chain does not hold, by `id_prefix`, then `id_number`.
 * 3. Candidates: the open units in unit order; with `--after <id>`, only the
 *    work units of the items that wait for `<id>` or an item below it
 *    (`dependencyEdges`), without `<id>`'s own unit.
 * 4. The reason of a candidate U: `held: <run state>` when a live process
 *    holds it (D-500): its run state is `active`, or it is `gated`,
 *    `gated before` or `waiting` and a process holds its item lock.
 *    Otherwise `waits for: <ids>` when it has blockers: the open work units
 *    named by the unmet entries of U, each once, in entry order. The unmet
 *    entries are the dependency entries, under any status, of U and of each
 *    item below U, that name an item outside U and are not true
 *    (`failingDependencies`). Otherwise none.
 * 5. The choice: each candidate with a reason is skipped; the first one
 *    without is the answer, and the op stops there.
 *
 * The op gives the `list` records of the skipped units and the answer, in
 * that order, each with `skipped` (the reason, or `null` on the answer); with
 * `--after`, the answer also has `after`. It never follows a skipped unit to
 * its blockers: the operator ranks them above it (D-449).
 */

import { engineRecord, itemClosed } from '../../engine/conditions.js';
import { failingDependencies } from '../../engine/gates.js';
import { parseRun } from '../../engine/run-state.js';
import { itemHolder } from '../../lib/lock.js';
import { dependencyEntries, descendantsOf, graphValues, onListingView, workUnit } from '../../store/graphs.js';
import { existingItem, idOf, listItems } from '../../store/items.js';
import { recordReader } from '../../store/record.js';
import { recordSchemaWith } from '../select.js';
import { byId, dependencyEdges, list } from './list.js';

/** The `list` record with `skipped` and `after` (D1, "The records"). */
const SCHEMA = recordSchemaWith('next-record.schema.json', {
  skipped: {
    type: ['string', 'null'],
    description: 'Why `bl next` skipped the unit: `held: <run state>` or `waits for: <ids>`; null on the answer.',
  },
  after: { type: 'string', description: 'On the answer of `bl next --after <id>`: that id.' },
});

/** The run states whose unit a live process holds only while it holds the item lock (D-500). */
const LOCKED_KINDS = ['gated', 'gated before', 'waiting'];

/**
 * Whether a live process holds the unit of `record` (D-500): an `active` run
 * state as `bl` reads it (a stale `active` of this host reads `interrupted`),
 * or a `gated`, `gated before` or `waiting` one whose item lock a process holds.
 * @param {string} backlogDir
 * @param {Record<string, any>} record  a record of `engineRecord`
 */
function held(backlogDir, record) {
  const { kind } = parseRun(record.run);
  return kind === 'active' || (LOCKED_KINDS.includes(kind) && itemHolder(backlogDir, record.item_id) !== null);
}

/** @type {import('./index.js').Op} */
export const next = {
  args: {
    '--after': { help: 'only the units that waited for this item or an item below it', complete: 'item' },
  },
  schema: SCHEMA,
  run: async ({ after }, store) => {
    // The form of the `--after` id reads no directory: it comes before the view, which waits for the backlog lock.
    if (after != null) idOf(store, /** @type {string} */ (after));
    return await onListingView(store, async (ctx) => {
      const graphs = graphValues(ctx);
      const last = after == null ? null : existingItem(ctx, /** @type {string} */ (after)).id;
      const read = recordReader(ctx);
      /** @type {Map<string, Record<string, any>>} */
      const open = new Map();
      for (const item of listItems(ctx)) {
        // The record's `unit` and `closed`, read before the record is built.
        if (workUnit(ctx, graphs, item.id) !== item.id || itemClosed(ctx, item)) continue;
        const record = engineRecord(ctx, read(item.id));
        if (!record.closed) open.set(item.id, record);
      }
      const chain = /** @type {string[]} */ (graphs('rank')).filter((id) => open.has(id));
      const ranked = new Set(chain);
      const order = [
        ...chain,
        ...[...open.values()]
          .filter((record) => !ranked.has(record.item_id))
          .sort(byId)
          .map((record) => record.item_id),
      ];
      let candidates = order;
      if (last !== null) {
        const { waitedBy } = dependencyEdges(graphs);
        const own = workUnit(ctx, graphs, last);
        const waiting = new Set(
          [last, ...descendantsOf(graphs, last)]
            .flatMap((id) => waitedBy.get(id) ?? [])
            .map((id) => workUnit(ctx, graphs, id)),
        );
        candidates = order.filter((id) => id !== own && waiting.has(id));
      }

      /** The reason to skip the open unit `id`, or null. */
      const reason = async (/** @type {string} */ id) => {
        const record = /** @type {Record<string, any>} */ (open.get(id));
        if (held(ctx.backlogDir, record)) return `held: ${record.run}`;
        const blockers = new Set();
        for (const item of [id, ...descendantsOf(graphs, id)]) {
          const entries = dependencyEntries(graphs, item).filter((e) => workUnit(ctx, graphs, e.item) !== id);
          if (entries.length === 0) continue;
          const gated = item === id ? record : engineRecord(ctx, read(item));
          for (const { entry } of await failingDependencies(ctx, gated, entries)) {
            const unit = workUnit(ctx, graphs, /** @type {{ item: string }} */ (entry).item);
            if (unit !== null && open.has(unit)) blockers.add(unit);
          }
        }
        return blockers.size === 0 ? null : `waits for: ${[...blockers].join(', ')}`;
      };

      /** @type {Map<string, string|null>} */
      const chosen = new Map();
      for (const id of candidates) {
        const why = await reason(id);
        chosen.set(id, why);
        if (why === null) break;
      }
      if (chosen.size === 0) return [];
      const records = /** @type {Record<string, any>[]} */ (await list.run({ id: [...chosen.keys()] }, ctx));
      const byItem = new Map(records.map((record) => [record.item_id, record]));
      return [...chosen].map(([id, why]) => ({
        ...byItem.get(id),
        skipped: why,
        ...(why === null && last !== null ? { after: last } : {}),
      }));
    });
  },
};
