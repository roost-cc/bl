/**
 * validate.js — the passes of `bl-validate` over backlog data, which the CEL
 * functions `item_valid()` and `graph_valid()` share.
 *
 * Each pass calls the checks that a store write makes, and adds no rule of
 * its own: `checkItem`, and `checkGraphs` with the status of each item on
 * disk. A pass checks the files as they are (`asIs`), so no rule on a change
 * applies: the base of each item's files is the files themselves, so a pass
 * adds no log line and checks the `items` ids of none; and an open item gets
 * each finding of a definition rule, the rules that compare an item's files and
 * graph entries with the configuration, also one that a change to the
 * configuration gave it, or that an edit command left in place. A closed item
 * gets none of them (`definition-rules.js`). A write checks
 * only what it changes; these passes find what direct edits broke. A pass
 * collects every finding: a read that fails is a `read` finding, and two
 * directories for one id a `duplicate` finding, and the pass goes on with the
 * rest.
 *
 *   - `itemFindings(ctx, ids)`: the named items, an id that names no item a
 *     `no-item` finding, and each finding of the whole graph pass that an
 *     edge of a named item takes part in (`ofEdges`).
 *   - `graphFindings(ctx)`: the faults of the graph configuration
 *     (`graphFaults`), then the whole graph pass (`graphPass`).
 *   - `backlogFindings(ctx)`: every item's checks, then `graphFindings`.
 *   - `workFindings(ctx, ids, below)`: the check before work on an item. It
 *     gives `itemFindings` of the named items and, when `below` is set, of each
 *     open item below them in the containment graph (`descendantsIn`), at any
 *     depth. It depends only on those items and their graph entries: a fault
 *     elsewhere in the containment graph, a cycle included, is no error.
 *     A finding of any rule counts, not only of a definition rule: no work
 *     starts on an item that `bl-validate <id>` reports.
 *   - `openOnDisk(ctx)`: whether an item is in the backlog and its status on
 *     disk is not in its type's `closed` list, as `workFindings` and
 *     `bl depend` decide which items they check.
 *   - `statusOnDiskOf(ctx, item)`: the status of one item on disk, undefined
 *     when it cannot be read, so a caller refuses a closed item and leaves a
 *     file that cannot be read to `refuseWork`.
 *   - `refuseWork(ctx, ids, lead, below)`: throws a `StoreCheckError` of
 *     `workFindings`, with the caller's lead line, when there is a finding. The
 *     flow runner, `bl resume`, `bl rank` and `bl depend` call it before they
 *     write anything.
 */

import { MARKER as BACKLOG_YAML } from '../config/files.js';
import {
  checkGraphs,
  descendantsIn,
  graphFaults,
  graphFileText,
  graphOfEngine,
  graphs,
  parseGraph,
  checkGraphText,
} from './graphs.js';
import { IdError } from './ids.js';
import { statusReader } from './item-json.js';
import {
  backlogText,
  dirListing,
  idOf,
  isClosedStatus,
  itemDefinition,
  itemTypes,
  printedType,
  typeDir,
} from './items.js';
import { StoreCheckError, checkItem } from './write.js';

/**
 * @typedef {import('./items.js').StoreContext} StoreContext
 * @typedef {import('./items.js').Item} Item
 * @typedef {import('./write.js').Finding} Finding
 * @typedef {{ items: Item[], byId: Map<string, Item>, findings: Finding[] }} Listing
 *   every item directory of the backlog, two of one id included; the first
 *   directory of each id; and the findings of the listing
 */

/**
 * The `read` finding of a backlog file or directory that a pass cannot read.
 * @param {string|null} item
 * @param {string} file
 * @param {unknown} error
 * @returns {Finding}
 */
const unreadable = (item, file, error) => ({
  item,
  file,
  rule: 'read',
  message: error instanceof Error ? error.message : String(error),
});

/**
 * Every item directory of the backlog, each type in `id_prefixes` order,
 * with a `duplicate` finding for each second directory of one id and a
 * `read` finding for each type's `dir` that cannot be listed. The
 * directories and the second ones of an id both come from the one read of
 * each type's `dir` (`dirListing`).
 * @param {StoreContext} ctx
 * @returns {Listing}
 */
export function listing(ctx) {
  /** @type {Finding[]} */
  const findings = [];
  /** @type {import('./items.js').DirListing['twice']} */
  const twice = [];
  const items = itemTypes(ctx).flatMap((type) => {
    try {
      const read = dirListing(ctx, type);
      twice.push(...read.twice);
      return read.items;
    } catch (error) {
      findings.push(unreadable(null, itemDefinition(ctx, type).dir, error));
      return [];
    }
  });
  for (const { item, message } of twice) {
    findings.push({ item: item.id, file: item.path, rule: 'duplicate', message });
  }
  /** @type {Map<string, Item>} */
  const byId = new Map();
  for (const item of items) if (!byId.has(item.id)) byId.set(item.id, item);
  return { items, byId, findings };
}

/**
 * The item checks of `items`, their files read from disk, which are their own
 * base: a log line that names an item that does not exist is no finding.
 * An item whose file cannot be read (a directory, a link out of the
 * backlog) is one `read` finding of that file.
 * @param {StoreContext} ctx
 * @param {Item[]} items
 * @param {Listing} list
 * @returns {Finding[]}
 */
const itemChecks = (ctx, items, list) =>
  items.flatMap((item) => {
    let reading = item.path;
    const read = (/** @type {string} */ path) => {
      reading = path;
      return backlogText(ctx, path);
    };
    try {
      // The files as they are: no rule on a change applies.
      return checkItem({ ...ctx, asIs: true }, item, read, read, (id) => list.byId.has(id));
    } catch (error) {
      return [unreadable(item.id, reading, error)];
    }
  });

/**
 * The item `text` names, or the `no-item` finding of a text that names no
 * item: in its type's `dir` for an id, in `backlog.yaml`'s `id_prefixes` for
 * a text that is not an id.
 * @param {StoreContext} ctx
 * @param {Listing} list
 * @param {string} text
 * @returns {{ item: Item } | { finding: Finding }}
 */
function named(ctx, list, text) {
  let parsed;
  try {
    parsed = idOf(ctx, text);
  } catch (error) {
    if (!(error instanceof IdError)) throw error;
    return { finding: { item: text, file: BACKLOG_YAML, rule: 'no-item', message: error.message } };
  }
  const item = list.byId.get(parsed.id);
  if (item !== undefined) return { item };
  const message = `there is no item ${text} in the backlog`;
  return { finding: { item: text, file: typeDir(ctx, parsed.type), rule: 'no-item', message } };
}

/**
 * The status of each listed item as its `state.json` on disk gives it, or
 * undefined when the item, the file or its status cannot be read: the item
 * checks report the file.
 * @param {StoreContext} ctx
 * @param {Listing} list
 * @returns {(id: string) => string|undefined}
 */
const statusOnDisk = (ctx, list) =>
  statusReader(
    (id) => list.byId.get(id) ?? null,
    (path) => {
      try {
        return backlogText(ctx, path);
      } catch {
        return null;
      }
    },
  );

/**
 * The status of the item `item` as its `state.json` on disk gives it, or undefined when the file
 * or its status cannot be read (`statusOnDisk`). A check before work reads it to refuse a closed
 * item, so that a file that cannot be read reaches `refuseWork`, which lists its fault.
 * @param {StoreContext} ctx
 * @param {import('./items.js').Item} item
 * @returns {string|undefined}
 */
export const statusOnDiskOf = (ctx, item) =>
  statusOnDisk(ctx, /** @type {Listing} */ ({ byId: new Map([[item.id, item]]) }))(item.id);

/**
 * The whole graph pass: `checkGraphs` with every graph file that is there as
 * changed from no file and with every item id, so every key gets the kind
 * rule, `no-item`, `node-type` and the engine's `check`, with the status of
 * each item on disk. A graph file that cannot be read is a `read`
 * finding, and, as a file that fails its schema, gets no other rule. It gives
 * each graph's value too, for `ofEdges`: a file that cannot be read or fails
 * its schema has none.
 * @param {StoreContext} ctx
 * @param {Listing} list
 * @returns {{ findings: Finding[], values: Map<string, unknown> }}
 */
function graphPass(ctx, list) {
  /** @type {Finding[]} */
  const findings = [];
  /** @type {Map<string, unknown>} */
  const values = new Map();
  const files = graphs(ctx).flatMap((graph) => {
    let text;
    try {
      text = graphFileText(ctx, graph);
    } catch (error) {
      findings.push(unreadable(null, graph.path, error));
      return [{ graph, base: null, text: null }];
    }
    if (text === null) return [];
    if (checkGraphText(graph, text).length === 0) values.set(graph.path, parseGraph(graph, text));
    return [{ graph, base: null, text }];
  });
  const statusOf = statusOnDisk(ctx, list);
  // The files as they are: no rule on a change applies.
  const checked = checkGraphs(
    { ...ctx, statusOf, statusBefore: statusOf, asIs: true },
    files,
    [...list.byId.keys()],
    (id) => list.byId.has(id),
  );
  return { findings: [...findings, ...checked.findings], values };
}

/**
 * The ids that the edges of a graph value lead to from `start`, at any depth,
 * by the ids that each entry names (`names`).
 * @param {import('./graphs.js').Graph} graph
 * @param {any} value  a value that passes the engine's schema
 * @param {string} start
 * @returns {Set<string>}
 */
function reachable(graph, value, start) {
  const seen = new Set();
  const todo = [start];
  while (todo.length > 0) {
    for (const id of graph.module.names(value, /** @type {string} */ (todo.pop()))) {
      if (seen.has(id)) continue;
      seen.add(id);
      todo.push(id);
    }
  }
  return seen;
}

/**
 * Whether a finding of the whole graph pass is one of an edge that an item
 * of `ids` takes part in: the finding's key is one of `ids`, its
 * entry names one of them, or it is a `cycle` through one of them (each
 * reaches the other). A fault of a whole graph file counts when the graph's
 * `nodes` hold the type of one of `ids`, and so does every finding of a
 * graph file with no value (`values`): its fault, under any key, is why the
 * file's other rules did not run.
 * @param {StoreContext} ctx
 * @param {Set<string>} ids
 * @param {Map<string, unknown>} values
 * @returns {(finding: Finding) => boolean}
 */
function ofEdges(ctx, ids, values) {
  const byPath = new Map(graphs(ctx).map((g) => [g.path, g]));
  return (finding) => {
    const graph = byPath.get(finding.file);
    if (graph === undefined) return false;
    const key = finding.item;
    if (key !== null && ids.has(key)) return true;
    const value = values.get(graph.path);
    if (key === null || value === undefined) {
      return [...ids].some((id) => graph.nodes.includes(printedType(ctx, id) ?? ''));
    }
    if (graph.module.names(/** @type {any} */ (value), key).some((id) => ids.has(id))) return true;
    if (finding.rule !== 'cycle') return false;
    const fromKey = reachable(graph, value, key);
    return [...ids].some((id) => fromKey.has(id) && reachable(graph, value, id).has(key));
  };
}

/**
 * The findings of the items that `ids` name: each item's checks, and
 * each finding of the whole graph pass that an edge of a named item takes
 * part in (`ofEdges`), as an edge of another item that names it. An id that
 * names no item is a `no-item` finding. An item that two ids name (`S-3 s3`)
 * is checked once, and so is each of its directories when it has two.
 * @param {StoreContext} ctx
 * @param {string[]} ids  item ids in any form `parseId` reads
 * @param {Listing} [list]  the backlog's items (`listing`), when the caller has listed them
 * @param {ReturnType<typeof graphPass>} [pass]  the whole graph pass (`graphPass`), when the caller has made it
 * @returns {Finding[]}
 */
export function itemFindings(ctx, ids, list = listing(ctx), pass = graphPass(ctx, list)) {
  const found = [...new Set(ids)].map((text) => named(ctx, list, text));
  const namedIds = new Set(found.flatMap((result) => ('item' in result ? [result.item.id] : [])));
  const missing = found.flatMap((result) => ('finding' in result ? [result.finding] : []));
  // A type's `dir` that cannot be listed is why an id of that type names no item.
  const missingDirs = new Set(missing.map((finding) => finding.file));
  return [
    ...missing,
    ...list.findings.filter((finding) =>
      finding.item === null ? missingDirs.has(finding.file) : namedIds.has(finding.item),
    ),
    ...itemChecks(
      ctx,
      list.items.filter((item) => namedIds.has(item.id)),
      list,
    ),
    ...pass.findings.filter(ofEdges(ctx, namedIds, pass.values)),
  ];
}

/**
 * Whether an item is open for a check before work on it: it is in the backlog
 * and its status on disk is not in its type's `closed` list. An item whose
 * status cannot be read is open, so the check reports its file.
 * @param {StoreContext} ctx
 * @param {Listing} [list]  the backlog's items (`listing`), when the caller has listed them
 * @returns {(id: string) => boolean}
 */
export function openOnDisk(ctx, list = listing(ctx)) {
  const statusOf = statusOnDisk(ctx, list);
  return (id) => {
    const item = list.byId.get(id);
    return item !== undefined && !isClosedStatus(ctx, item.type, statusOf(id));
  };
}

/**
 * The findings that refuse work on the items `ids`: `itemFindings` of them
 * and, with `below`, of each open item below them in the containment graph
 * (`descendantsIn`, `openOnDisk`). An item below them that is closed is left
 * out, and so is one that names no item: the edge check of its parent, which
 * the list holds, reports it. The walk reads the containment value of the
 * whole graph pass, so a fault elsewhere in the graph is no error. A cycle
 * below them is a `cycle` finding, and a containment file that cannot be read
 * or fails its schema gives no item below them and its own finding.
 * @param {StoreContext} ctx
 * @param {string[]} ids  item ids in their printed form
 * @param {boolean} below  whether the open items below `ids` are checked too
 * @returns {Finding[]}
 */
export function workFindings(ctx, ids, below) {
  const list = listing(ctx);
  const pass = graphPass(ctx, list);
  if (!below) return itemFindings(ctx, ids, list, pass);
  const file = graphOfEngine(ctx, 'containment')?.path;
  const value = file === undefined ? undefined : pass.values.get(file);
  const open = value === undefined ? [] : ids.flatMap((id) => descendantsIn(value, id)).filter(openOnDisk(ctx, list));
  return itemFindings(ctx, [...ids, ...open], list, pass);
}

/**
 * Throw a `StoreCheckError` of `workFindings(ctx, ids, below)` under the line
 * `lead` when there is a finding, so the command writes nothing and prints the
 * findings as `bl-validate <id>` gives them.
 * @param {StoreContext} ctx
 * @param {string[]} ids  item ids in their printed form
 * @param {string} lead  the line before the findings, which names the command's work
 * @param {boolean} [below]  whether the open items below `ids` are checked too
 */
export function refuseWork(ctx, ids, lead, below = false) {
  const findings = workFindings(ctx, ids, below);
  if (findings.length > 0) throw new StoreCheckError(findings, lead);
}

/**
 * The findings of the graphs: one `graphs` finding in
 * `backlog.yaml` per fault of the graph configuration (`graphFaults`), and,
 * when there is none, the whole graph pass (`graphPass`). A missing graph
 * file is its engine's `empty`, which breaks no rule.
 * @param {StoreContext} ctx
 * @param {Listing} [list]  the backlog's items (`listing`), when the caller has listed them
 * @returns {Finding[]}
 */
export function graphFindings(ctx, list = listing(ctx)) {
  const faults = graphFaults(ctx);
  if (faults.length > 0) {
    return faults.map((message) => ({ item: null, file: BACKLOG_YAML, rule: 'graphs', message }));
  }
  return graphPass(ctx, list).findings;
}

/**
 * The findings of the whole backlog: the findings of the listing,
 * every item directory's checks, then the graphs' (`graphFindings`).
 * @param {StoreContext} ctx
 * @returns {Finding[]}
 */
export function backlogFindings(ctx) {
  const list = listing(ctx);
  return [...list.findings, ...itemChecks(ctx, list.items, list), ...graphFindings(ctx, list)];
}
