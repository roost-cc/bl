/**
 * validate.js — the passes of `bl-validate` over backlog data, which the CEL
 * functions `item_valid()` and `graph_valid()` share (F-145, "One check, three
 * callers"; D-621, D-622).
 *
 * Each pass calls the checks that a store write makes, and adds no rule of
 * its own: `checkItem` with `base` `() => null`, so every log line's `items`
 * ids are checked (D-623), and `checkGraphs` with the status of each item on
 * disk (`statusOnDisk`, D-624). A write checks only what it changes; these
 * passes find what direct edits broke.
 *
 *   - `itemFindings(ctx, ids)`: the named items and the graph entries of
 *     each, an id that names no item a `no-item` finding.
 *   - `graphFindings(ctx)`: the faults of the graph configuration
 *     (`graphFaults`), then every graph file as changed from no file and every
 *     item id, so every key gets the kind rule, `no-item`, `node-type` and the
 *     engine's `check`.
 *   - `backlogFindings(ctx)`: every item's checks, then `graphFindings`. It
 *     does not call `itemFindings`, whose graph checks `graphFindings` makes
 *     for every item already.
 */

import { MARKER as BACKLOG_YAML } from '../config/files.js';
import { checkGraphs, graphFaults, graphs } from './graphs.js';
import { IdError, parseId } from './ids.js';
import { statusOnDisk } from './item-json.js';
import { backlogText, idPrefixes, itemDir, listItems, typeDir } from './items.js';
import { checkItem } from './write.js';

/**
 * @typedef {import('./items.js').StoreContext} StoreContext
 * @typedef {import('./items.js').Item} Item
 * @typedef {import('./write.js').Finding} Finding
 */

/**
 * Whether an item with a printed id exists, by one listing of the backlog:
 * the passes ask it for each id that a log line or a graph entry names.
 * @param {Item[]} all  every item of the backlog (`listItems`)
 * @returns {(id: string) => boolean}
 */
function existsIn(all) {
  const ids = new Set(all.map((item) => item.id));
  return (id) => ids.has(id);
}

/**
 * The context of a graph check of the files on disk: `ctx` with the status of
 * each item in its `state.json` (`statusOnDisk`, D-624).
 * @param {StoreContext} ctx
 */
const onDisk = (ctx) => ({ ...ctx, statusOf: statusOnDisk(ctx) });

/**
 * The item checks of `items`, their files read from disk.
 * @param {StoreContext} ctx
 * @param {Item[]} items
 * @param {(id: string) => boolean} exists
 * @returns {Finding[]}
 */
const itemChecks = (ctx, items, exists) =>
  items.flatMap((item) =>
    checkItem(
      ctx,
      item,
      (path) => backlogText(ctx, path),
      () => null,
      exists,
    ),
  );

/**
 * The item `text` names, or the `no-item` finding of a text that names no
 * item: in its type's `dir` for an id, in `backlog.yaml`'s `id_prefixes` for
 * a text that is not an id.
 * @param {StoreContext} ctx
 * @param {string} text
 * @returns {{ item: Item } | { finding: Finding }}
 */
function named(ctx, text) {
  let parsed;
  try {
    parsed = parseId(text, idPrefixes(ctx));
  } catch (error) {
    if (!(error instanceof IdError)) throw error;
    return { finding: { item: text, file: BACKLOG_YAML, rule: 'no-item', message: error.message } };
  }
  const item = itemDir(ctx, parsed.id);
  if (item !== null) return { item };
  const message = `there is no item ${text} in the backlog`;
  return { finding: { item: text, file: typeDir(ctx, parsed.type), rule: 'no-item', message } };
}

/**
 * The findings of the items that `ids` name (D-621): each item's checks, and
 * the graph rules of the entries of each (`checkGraphs` with no changed
 * file). An id that names no item is a `no-item` finding. An item that two
 * ids name (`S-3 s3`) is checked once. A graph file that fails its schema is
 * an error that names it (`parseGraph`).
 * @param {StoreContext} ctx
 * @param {string[]} ids  item ids in any form `parseId` reads
 * @returns {Finding[]}
 */
export function itemFindings(ctx, ids) {
  const found = [...new Set(ids)].map((text) => named(ctx, text));
  const items = [
    ...new Map(found.flatMap((result) => ('item' in result ? [[result.item.id, result.item]] : []))).values(),
  ];
  const exists = existsIn(listItems(ctx));
  return [
    ...found.flatMap((result) => ('finding' in result ? [result.finding] : [])),
    ...itemChecks(ctx, items, exists),
    ...checkGraphs(
      onDisk(ctx),
      [],
      items.map((item) => item.id),
      exists,
    ).findings,
  ];
}

/**
 * The findings of the graphs (F-148 D5): one `graphs` finding in
 * `backlog.yaml` per fault of the graph configuration (`graphFaults`), and,
 * when there is none, the rules of `checkGraphs` with every graph file that
 * is there as changed from no file and with every item id. A missing graph
 * file is its engine's `empty`, which breaks no rule.
 * @param {StoreContext} ctx
 * @returns {Finding[]}
 */
export function graphFindings(ctx) {
  const faults = graphFaults(ctx);
  if (faults.length > 0) {
    return faults.map((message) => ({ item: null, file: BACKLOG_YAML, rule: 'graphs', message }));
  }
  const all = listItems(ctx);
  const files = graphs(ctx).flatMap((graph) => {
    const text = backlogText(ctx, graph.path);
    return text === null ? [] : [{ graph, base: null, text }];
  });
  return checkGraphs(
    onDisk(ctx),
    files,
    all.map((item) => item.id),
    existsIn(all),
  ).findings;
}

/**
 * The findings of the whole backlog (D-621): every item's checks, then the
 * graphs' (`graphFindings`).
 * @param {StoreContext} ctx
 * @returns {Finding[]}
 */
export function backlogFindings(ctx) {
  const all = listItems(ctx);
  return [...itemChecks(ctx, all, existsIn(all)), ...graphFindings(ctx)];
}
