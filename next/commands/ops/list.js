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
 * 4. Gates: each kept record gets `gates`, the failing entries that hold a
 *    `gated` or `gated before` item (`heldBy`, D3), and `[]` for every other
 *    item. With `--no-gate-check`, no gate is evaluated and no record has
 *    `gates`. An entry whose evaluation throws ends the command (D-496).
 * 5. `--where`: CEL over one record in the view environment (D4); it keeps the
 *    records for which the value is `true`, and reads `gates`.
 * 6. Order: by each `--sort` key in turn, `null` last (`compareValues`), then
 *    by `id_prefix`, then `id_number` (D-434). A `--where` or `--sort`
 *    evaluation that throws is an error, never false (D-496).
 * 7. `--tree [<id>]` (D5): whole dependency trees instead of the records,
 *    depth-first from each root, each record with `depth`. With `<id>`, the
 *    tree that holds it, with or without an edge; alone, every tree with an
 *    edge that holds a record of step 5. A tree item that the filters left
 *    out gets its record by steps 2 and 4.
 *
 * The positional pattern is not the op's: the output layer keeps the records
 * whose printed line through the command's `columns` view matches it, with
 * `--json` too (D6).
 *
 * The `--grep` regex, the `--where` and `--sort` expressions, each `--type`,
 * each `--under` id and the `--tree` id are checked before any record is read.
 */

import { engineRecord } from '../../engine/conditions.js';
import { heldBy } from '../../engine/continuation.js';
import { acyclic, depthFirst, descendantsOf, graphValues, waitsFor } from '../../store/graphs.js';
import { readState } from '../../store/item-json.js';
import { existingItem, itemDir, itemType, listItems } from '../../store/items.js';
import { recordReader } from '../../store/record.js';
import { compileCel } from '../../config/check.js';
import { regexArg } from '../args.js';
import { checkOrderable, compareValues, evaluateStrict, kindOf, recordVars, viewEnvironment } from '../view-cel.js';
import RECORD_SCHEMA from '../../config/schemas/record.schema.json' with { type: 'json' };

/** The view environment of the list op's records (D4): the one that views use. */
const ENV = viewEnvironment(RECORD_SCHEMA);

/**
 * Check each expression of `option` in the view environment. An expression
 * that does not compile is an error that names `option`.
 * @param {string} option  `--where` or `--sort`
 * @param {string[]} exprs
 */
function compiled(option, exprs) {
  const [fault] = compileCel(
    exprs.map((expr) => ({ file: '', path: option, expr, type: 'dyn' })),
    ENV,
  );
  if (fault) throw new Error(`${option}: ${fault.message}`);
}

/**
 * The value of `expr` over `record`. An evaluation that throws is an error
 * that names the option, the expression and the item (D-496).
 * @param {string} option
 * @param {string} expr
 * @param {Record<string, any>} record
 */
function valueOf(option, expr, record) {
  try {
    return evaluateStrict(ENV, expr, recordVars(record));
  } catch (e) {
    throw new Error(`${option} ${expr}: ${record.item_id}: ${/** @type {Error} */ (e).message.split('\n')[0]}`);
  }
}

/**
 * Whether `--where <expr>` keeps `record`: only for the value `true`. A
 * value that is not a boolean is an error that names the expression and the item.
 * @param {string} expr
 * @param {Record<string, any>} record
 */
function where(expr, record) {
  const value = valueOf('--where', expr, record);
  if (typeof value !== 'boolean') {
    throw new Error(`--where ${expr}: ${record.item_id}: the value is a ${kindOf(value)}, not a bool`);
  }
  return value;
}

/**
 * The default order of records (D-434): by `id_prefix` by code unit, then
 * by `id_number`.
 * @param {Record<string, any>} a
 * @param {Record<string, any>} b
 */
export const byId = (a, b) =>
  a.id_prefix < b.id_prefix ? -1 : a.id_prefix > b.id_prefix ? 1 : a.id_number - b.id_number;

/**
 * `records` ordered by each `--sort` key in turn, as SQL's `ORDER BY a, b`,
 * then by the default order (D4). Each key is evaluated once per record. A
 * key that `checkOrderable` refuses, even one that is never compared, is an
 * error that names the expression and the item; two values that
 * `compareValues` cannot order are an error that names the expression and
 * the items.
 * @param {Record<string, any>[]} records
 * @param {string[]} exprs
 */
function sorted(records, exprs) {
  const keyOf = (/** @type {string} */ expr, /** @type {Record<string, any>} */ record) => {
    const value = valueOf('--sort', expr, record);
    try {
      checkOrderable(value);
    } catch (e) {
      throw new Error(`--sort ${expr}: ${record.item_id}: ${/** @type {Error} */ (e).message}`);
    }
    return value;
  };
  const keys = new Map(records.map((record) => [record, exprs.map((expr) => keyOf(expr, record))]));
  return records.sort((a, b) => {
    for (const [i, expr] of exprs.entries()) {
      let order;
      try {
        order = compareValues(keys.get(a)[i], keys.get(b)[i]);
      } catch (e) {
        throw new Error(`--sort ${expr}: ${a.item_id}, ${b.item_id}: ${/** @type {Error} */ (e).message}`);
      }
      if (order !== 0) return order;
    }
    return byId(a, b);
  });
}

/**
 * The record's `gates` (D3): the failing entries that hold the item, by the
 * rule of `heldBy`, with no repos and no overrides; none for an item that is
 * not `gated` or `gated before`.
 * @param {import('../../engine/conditions.js').EngineContext} ctx
 * @param {import('../../store/record.js').ItemRecord} record  a record of `engineRecord`
 */
async function gatesOf(ctx, record) {
  const state = readState(ctx, /** @type {import('../../store/items.js').Item} */ (itemDir(ctx, record.item_id)));
  return await heldBy(
    ctx,
    ctx.flowSet.flows[record.type],
    /** @type {import('../../engine/run-state.js').State} */ (state),
    record,
  );
}

/**
 * The dependency graph read both ways (D5): each item that has an edge → the
 * items it waits for (`waitsFor`) and the items that wait for it. A
 * self-entry is no edge, so an item with only one has none. A dependency
 * cycle is an error (`acyclic`). `bl next --after` reads it too (F-171 D1).
 * @param {import('../../store/graphs.js').GraphValues} graphs
 * @returns {{ waits: Map<string, string[]>, waitedBy: Map<string, string[]> }}
 */
export function dependencyEdges(graphs) {
  /** @type {Map<string, string[]>} */
  const waits = new Map();
  /** @type {Map<string, string[]>} */
  const waitedBy = new Map();
  for (const id of Object.keys(acyclic(graphs, 'dependency'))) {
    const items = waitsFor(graphs, id);
    if (items.length > 0) waits.set(id, items);
    for (const item of items) waitedBy.set(item, [...(waitedBy.get(item) ?? []), id]);
  }
  return { waits, waitedBy };
}

/**
 * The items of the tree that holds `id` (D5 step 1): the connected part of
 * the dependency graph, its edges read both ways. An item with no edge is a
 * tree of its own.
 * @param {{ waits: Map<string, string[]>, waitedBy: Map<string, string[]> }} edges
 * @param {string} id
 * @returns {Set<string>}
 */
function treeOf({ waits, waitedBy }, id) {
  const found = new Set([id]);
  const next = [id];
  while (next.length > 0) {
    const item = /** @type {string} */ (next.pop());
    for (const other of [...(waits.get(item) ?? []), ...(waitedBy.get(item) ?? [])]) {
      if (found.has(other)) continue;
      found.add(other);
      next.push(other);
    }
  }
  return found;
}

/**
 * The records of `--tree` (D5): each tree whole, depth-first from its roots
 * (the items that nothing waits for), each record a copy with `depth`, 0 for
 * a root. Roots and children follow `order`, the position of each tree item
 * in the order of D4; trees follow the order of their first root. An item
 * that two items wait for appears under each. `dependencyEdges` has refused
 * a cycle, so the walk (`depthFirst`) ends.
 * @param {Set<string>[]} trees
 * @param {{ waits: Map<string, string[]>, waitedBy: Map<string, string[]> }} edges
 * @param {Map<string, Record<string, any>>} recordOf  each tree item → its record
 * @param {Map<string, number>} order  each tree item → its position in the order
 */
function treeRecords(trees, { waits, waitedBy }, recordOf, order) {
  const inOrder = (/** @type {Iterable<string>} */ ids) =>
    [...ids].sort((a, b) => /** @type {number} */ (order.get(a)) - /** @type {number} */ (order.get(b)));
  const rootsOf = trees.map((tree) => inOrder([...tree].filter((id) => !waitedBy.has(id))));
  /** @type {Record<string, any>[]} */
  const out = [];
  const walk = (/** @type {string} */ root) => {
    out.push({ ...recordOf.get(root), depth: 0 });
    for (const { id, depth } of depthFirst(root, (item) => inOrder(waits.get(item) ?? []))) {
      out.push({ ...recordOf.get(id), depth });
    }
  };
  const first = (/** @type {string[]} */ roots) => /** @type {number} */ (order.get(roots[0]));
  for (const roots of [...rootsOf].sort((a, b) => first(a) - first(b))) for (const root of roots) walk(root);
  return out;
}

/** @type {import('./index.js').Op} */
export const list = {
  args: {
    pattern: { nargs: '?', help: 'only the records whose printed line matches this JavaScript regex' },
    '--id': { nargs: '+', help: 'only these items, closed or not', complete: 'item' },
    '--type': { nargs: '+', help: 'only the items of these types' },
    '--under': { nargs: '+', help: 'only the items below one of these items, at any depth', complete: 'item' },
    '--all': { action: 'store_true', help: 'keep closed items too' },
    '--grep': { help: 'only the items whose index.md matches this JavaScript regex' },
    '--no-gate-check': { action: 'store_true', help: 'evaluate no gate; the records have no gates' },
    '--where': { help: 'only the records for which this CEL expression is true' },
    '--sort': { action: 'append', help: 'order by this CEL expression, null last; repeat for more keys' },
    '--tree': {
      nargs: '?',
      const: true,
      help: 'whole dependency trees, depth-first: of the selected items, or the one tree of this item',
      complete: 'item',
    },
  },
  // The output layer filters by the pattern over the printed line, and highlights its matches (D6, D-469).
  pattern: 'pattern',
  schema: RECORD_SCHEMA,
  run: async (
    { id: ids, type: types, under, all, grep, no_gate_check: noGateCheck, where: whereExpr, sort, tree },
    ctx,
  ) => {
    const regex = grep == null ? null : regexArg('--grep', /** @type {string} */ (grep), 'm');
    const condition = /** @type {string | null} */ (whereExpr ?? null);
    const sortKeys = /** @type {string[]} */ (sort ?? []);
    compiled('--where', condition === null ? [] : [condition]);
    compiled('--sort', sortKeys);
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
    const treeId = typeof tree === 'string' ? existingItem(ctx, tree).id : null;
    const read = recordReader(ctx);
    const build = (/** @type {string} */ id) => engineRecord(ctx, ctx.flowSet, read(id));
    const withGates = async (/** @type {Record<string, any>[]} */ records) => {
      if (!noGateCheck) for (const record of records) record.gates = await gatesOf(ctx, record);
      return records;
    };
    const records = await withGates(
      candidates
        .map(build)
        .filter(
          (record) =>
            (kept === null || kept.has(record.type)) &&
            (below === null || below.has(record.item_id)) &&
            (named || all || !record.closed) &&
            (regex === null || regex.test(record.body)),
        ),
    );
    const selected = sorted(
      condition === null ? records : records.filter((record) => where(condition, record)),
      sortKeys,
    );
    if (tree == null) return selected;
    const edges = dependencyEdges(graphs);
    /** @type {Set<string>[]} */
    const trees = [];
    for (const id of treeId === null ? selected.map((record) => record.item_id) : [treeId]) {
      const hasEdge = edges.waits.has(id) || edges.waitedBy.has(id);
      if ((treeId === null && !hasEdge) || trees.some((t) => t.has(id))) continue;
      trees.push(treeOf(edges, id));
    }
    const recordOf = new Map(selected.map((record) => [record.item_id, record]));
    const missing = trees.flatMap((t) => [...t]).filter((id) => !recordOf.has(id));
    for (const record of await withGates(missing.map(build))) recordOf.set(record.item_id, record);
    const order = new Map(
      sorted(
        trees.flatMap((t) => [...t].map((id) => /** @type {Record<string, any>} */ (recordOf.get(id)))),
        sortKeys,
      ).map((record, i) => [record.item_id, i]),
    );
    return treeRecords(trees, edges, recordOf, order);
  },
};
