/**
 * list.js — `bl list`: select items into records. `commands.yaml` lines such
 * as `state: { op: list, args: [--id] }` make other read commands of it.
 *
 * 1. to 5. The shared selection (`selectRecords` in `../select.js`):
 *    the candidates (`--id` or every item), the filters `--type`, `--under`,
 *    `--grep` and `--all`, the records of the items that passed, the gates
 *    (none with `--no-gate-check`) and `--where`, which reads `gates`.
 * 6. Order: by each `--sort` key in turn, `null` last (`compareValues`), then
 *    by `id_prefix`, then `id_number`. A `--where` or `--sort`
 *    evaluation that throws is an error, never false.
 * 7. `--tree`: whole dependency trees instead of the records, depth-first
 *    from each root, each record with `depth`: every tree with an edge that
 *    holds a record of step 5. A tree item that the filters left out gets its
 *    record by steps 2 and 4.
 *
 * `--tree <id>` makes no selection: steps 1 to 7 do not run. It gives what
 * blocks the work unit of `<id>` and what that work unit blocks, in work units
 * (`unitTrees`): for an item of no work type, of each work unit under it
 * (`itemsUnder`). `--blocked-by` and `--blocks` keep one of the two trees.
 * The selection options are usage errors with it.
 *
 * The positional pattern is not the op's: the output layer keeps the records
 * whose printed line through the command's `columns` view matches it, with
 * `--json` too.
 *
 * The `--grep` regex, the `--where` and `--sort` expressions, each `--type`,
 * each `--under` id and the `--tree` id are checked before any record is read.
 * The checks of `--grep`, `--where`, `--sort` and `--type`, and the form of
 * each id (`--id`, `--under`, `--tree <id>`), come first, before the listing
 * view: they do not wait for the backlog lock. They run once: the
 * selection takes what they gave (`checkedFilters`). The lookup of an id
 * reads a type's directory, so it runs on the view. When a store write moved
 * the backlog's `HEAD` while steps 1 to 7 ran, they run again, once, on a new
 * view (`onListingView`).
 */

import { itemClosed } from '../../engine/conditions.js';
import { unitDependencies } from '../../engine/gates.js';
import {
  acyclic,
  depthFirst,
  descendantsOf,
  entryUnits,
  graphValues,
  itemsUnder,
  onListingView,
  waitsFor,
  workUnit,
} from '../../store/graphs.js';
import { existingItem } from '../../store/items.js';
import { UsageError } from '../dispatch.js';
import {
  checkedFilters,
  compiled,
  engineRecords,
  selectRecords,
  SELECTION_ARGS,
  valueOf,
  withGates,
} from '../select.js';
import { checkOrderable, compareValues } from '../view-cel.js';
import RECORD_SCHEMA from '../../config/schemas/record.schema.json' with { type: 'json' };

/**
 * The default order of records: by `id_prefix` by code unit, then
 * by `id_number`.
 * @param {Record<string, any>} a
 * @param {Record<string, any>} b
 */
export const byId = (a, b) =>
  a.id_prefix < b.id_prefix ? -1 : a.id_prefix > b.id_prefix ? 1 : a.id_number - b.id_number;

/**
 * `records` ordered by each `--sort` key in turn, as SQL's `ORDER BY a, b`,
 * then by the default order. Each key is evaluated once per record. A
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
 * The dependency graph read both ways: each item that has an edge → the
 * items it waits for (`waitsFor`) and the items that wait for it. A
 * self-entry is no edge, so an item with only one has none. A dependency
 * cycle is an error (`acyclic`). `bl next --after` reads it too.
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
 * The work units of the items that wait for `id` or for an item below it
 * (`descendantsOf`), by `waitedBy` of `dependencyEdges`: every work unit of
 * each waiting item, by the rule of `unitDependencies` (`entryUnits`). An entry
 * whose two items share a work unit gives none, so the set never holds a work
 * unit of `id`.
 * @param {import('../../store/items.js').StoreContext} ctx
 * @param {import('../../store/graphs.js').GraphValues} graphs
 * @param {Map<string, string[]>} waitedBy
 * @param {string} id
 * @returns {Set<string>}
 */
export function waitingUnits(ctx, graphs, waitedBy, id) {
  return new Set(
    [id, ...descendantsOf(graphs, id)].flatMap((item) =>
      (waitedBy.get(item) ?? []).flatMap((gated) => entryUnits(ctx, graphs, gated, item)?.from ?? []),
    ),
  );
}

/**
 * @typedef {object} UnitEdge  a dependency between two work units, from one of them
 * @property {string} unit  the other work unit
 * @property {{ gated: string, item: string }[]} via  the pairs of items of the entries, each once
 * @property {boolean} holds  an entry is not true and both work units are open
 */

/**
 * The records of `--tree <id>`: for each start work unit X, in order, and
 * for each of `directions`, a row of X at depth 0, then depth-first the work
 * units that block X (`blocked_by`) or that X blocks (`blocks`). A row under
 * a work unit is one edge of it (`UnitEdge`): only the edges that hold, or
 * each edge with `all`. Each tree expands a work unit once: a row of an edge
 * that holds and whose work unit the tree expanded before is `repeated`,
 * and a row with no row under it is a `leaf`. The rows under one row follow
 * `sorted` with `sortKeys` on the work units' records, as the start work units
 * do. The walk keeps its own stack, as `depthFirst`
 * does, and each work unit's entries are evaluated once.
 * @param {import('../../engine/conditions.js').EngineContext} ctx  a listing view
 * @param {string} id  the id of an existing item
 * @param {{ all: boolean, gates: boolean, sortKeys: string[], directions: ('blocked_by'|'blocks')[] }} options
 */
async function unitTrees(ctx, id, { all, gates, sortKeys, directions }) {
  const graphs = graphValues(ctx);
  const { waitedBy } = dependencyEdges(graphs);
  const build = engineRecords(ctx);
  /** @type {Map<string, Record<string, any>>} */
  const engine = new Map();
  const recordOf = (/** @type {string} */ item) => {
    if (!engine.has(item)) engine.set(item, build(item));
    return /** @type {Record<string, any>} */ (engine.get(item));
  };
  // A closed item is found before its record is built, and again by the record's `closed`.
  const isOpen = (/** @type {string} */ unit) => !itemClosed(ctx, existingItem(ctx, unit)) && !recordOf(unit).closed;
  /** @type {Map<string, Record<string, any>>} the shown record of each work unit, with `gates` */
  const shown = new Map();
  const shownOf = async (/** @type {string} */ unit) => {
    if (!shown.has(unit)) {
      const record = { ...recordOf(unit) };
      if (gates) await withGates(ctx, [record]);
      shown.set(unit, record);
    }
    return /** @type {Record<string, any>} */ (shown.get(unit));
  };

  /** @type {Map<string, Map<string, { via: UnitEdge['via'], unmet: boolean }>>} */
  const waits = new Map();
  /**
   * The work units that `unit` waits for, each with its pairs and whether an
   * entry is not true. Whether a block holds is left to the edge that the walk
   * uses, so that no record of a work unit on another edge is built.
   */
  const waitEntriesOf = async (/** @type {string} */ unit) => {
    if (!waits.has(unit)) {
      /** @type {Map<string, { via: UnitEdge['via'], unmet: boolean }>} */
      const byUnit = new Map();
      for (const row of await unitDependencies(ctx, graphs, unit, /** @type {any} */ (recordOf))) {
        if (row.unit === null) continue;
        const edge = byUnit.get(row.unit) ?? { via: [], unmet: false };
        if (!edge.via.some((v) => v.gated === row.gated && v.item === row.item)) {
          edge.via.push({ gated: row.gated, item: row.item });
        }
        edge.unmet ||= row.unmet;
        byUnit.set(row.unit, edge);
      }
      waits.set(unit, byUnit);
    }
    return /** @type {Map<string, { via: UnitEdge['via'], unmet: boolean }>} */ (waits.get(unit));
  };
  /**
   * The edge between the expanded work unit `unit` and `other`. A closed
   * `unit` is found first, so that its tree builds no record of `other`.
   */
  const edgeOf = (
    /** @type {string} */ unit,
    /** @type {string} */ other,
    /** @type {{ via: UnitEdge['via'], unmet: boolean }} */ { via, unmet },
  ) => ({ unit: other, via, holds: unmet && isOpen(unit) && isOpen(other) });
  /** The edges of "`unit` waits for". */
  const waitsOf = async (/** @type {string} */ unit) =>
    [...(await waitEntriesOf(unit))].map(([other, entries]) => edgeOf(unit, other, entries));
  /** The edges of "waits for `unit`", each from the entries of the waiting work unit. */
  const waitedOf = async (/** @type {string} */ unit) => {
    /** @type {UnitEdge[]} */
    const edges = [];
    for (const other of waitingUnits(ctx, graphs, waitedBy, unit)) {
      const entries = (await waitEntriesOf(other)).get(unit);
      if (entries !== undefined) edges.push(edgeOf(unit, other, entries));
    }
    return edges;
  };

  // The start work units: the work unit of `id`; for an item of no work type, each work unit under it.
  const own = workUnit(ctx, graphs, id);
  /** @type {Record<string, any>[]} */
  const starts = [];
  for (const item of own !== null ? [own] : itemsUnder(ctx, graphs, id)) {
    if (own === null && (workUnit(ctx, graphs, item) !== item || !(all || isOpen(item)))) continue;
    starts.push(await shownOf(item));
  }

  /** @type {Record<string, any>[]} */
  const out = [];
  for (const start of sorted(starts, sortKeys).map((record) => record.item_id)) {
    for (const direction of directions) {
      const edgesOf = direction === 'blocked_by' ? waitsOf : waitedOf;
      const row = async (
        /** @type {string} */ unit,
        /** @type {number} */ depth,
        /** @type {UnitEdge['via']} */ via,
        /** @type {boolean} */ holds,
      ) => ({
        ...(await shownOf(unit)),
        depth,
        direction,
        via,
        holds,
        repeated: false,
        leaf: true,
      });
      const rowsUnder = async (/** @type {string} */ unit, /** @type {number} */ depth) => {
        // `--sort` reads the shown records of the work units, before the rows add the fields of the tree.
        /** @type {Map<Record<string, any>, UnitEdge>} */
        const edges = new Map();
        for (const edge of await edgesOf(unit)) if (all || edge.holds) edges.set(await shownOf(edge.unit), edge);
        const rows = [];
        for (const record of sorted([...edges.keys()], sortKeys)) {
          const edge = /** @type {UnitEdge} */ (edges.get(record));
          rows.push(await row(edge.unit, depth, edge.via, edge.holds));
        }
        return rows;
      };
      const top = await row(start, 0, [], true);
      out.push(top);
      const expanded = new Set([start]);
      const first = await rowsUnder(start, 1);
      top.leaf = first.length === 0;
      const stack = [first];
      while (stack.length > 0) {
        const next = /** @type {Record<string, any>[]} */ (stack.at(-1)).shift();
        if (next === undefined) {
          stack.pop();
          continue;
        }
        out.push(next);
        if (!next.holds) continue;
        if (expanded.has(next.item_id)) {
          next.repeated = true;
          continue;
        }
        expanded.add(next.item_id);
        const under = await rowsUnder(next.item_id, next.depth + 1);
        next.leaf = under.length === 0;
        stack.push(under);
      }
    }
  }
  return out;
}

/**
 * The items of the tree that holds `id`: the connected part of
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
 * The records of `--tree`: each tree whole, depth-first from its roots
 * (the items that nothing waits for), each record a copy with `depth`, 0 for
 * a root. Roots and children follow `order`, the position of each tree item
 * in the order of `sorted`; trees follow the order of their first root. An item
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
    ...SELECTION_ARGS,
    '--all': { action: 'store_true', help: 'keep closed items too' },
    '--grep': { help: 'only the items whose index.md matches this JavaScript regex' },
    '--no-gate-check': { action: 'store_true', help: 'evaluate no gate; the records have no gates' },
    '--sort': {
      action: 'append',
      help: 'order by this CEL expression, null last; repeat for more keys',
      complete: 'variable',
    },
    '--tree': {
      nargs: '?',
      const: true,
      help: 'the dependency trees of the selected items; with an id, what blocks its work unit and what that work unit blocks',
      complete: 'item',
    },
    '--blocked-by': { action: 'store_true', help: 'with --tree <id>: only the work units that block it' },
    '--blocks': { action: 'store_true', help: 'with --tree <id>: only the work units that it blocks' },
  },
  // The output layer filters by the pattern over the printed line, and highlights its matches.
  pattern: 'pattern',
  schema: RECORD_SCHEMA,
  run: async (
    {
      id: ids,
      type: types,
      under,
      all,
      grep,
      no_gate_check: noGateCheck,
      where: whereExpr,
      sort,
      tree,
      blocked_by: blockedBy,
      blocks,
    },
    store,
  ) => {
    const treeId = typeof tree === 'string' ? tree : null;
    if ((blockedBy || blocks) && treeId === null) throw new UsageError('--blocked-by and --blocks need --tree <id>');
    if (treeId !== null && [ids, types, under, grep, whereExpr].some((option) => option != null)) {
      throw new UsageError('--tree <id> takes none of --id, --type, --under, --grep and --where');
    }
    // The checks that read no directory and no graph file come before the view, which waits for the backlog lock.
    const sortKeys = /** @type {string[]} */ (sort ?? []);
    compiled('--sort', sortKeys);
    const idTexts = [treeId, ...(under ?? []), ...(ids ?? [])];
    const checked = checkedFilters(store, { grep, where: whereExpr, types, idTexts });
    // One view for the selection and the tree's records, and one check of the backlog's `HEAD` after their gates.
    return await onListingView(store, async (ctx) => {
      if (treeId !== null) {
        /** @type {('blocked_by'|'blocks')[]} */
        const directions = blockedBy === blocks ? ['blocked_by', 'blocks'] : blockedBy ? ['blocked_by'] : ['blocks'];
        const options = { all: Boolean(all), gates: !noGateCheck, sortKeys, directions };
        return await unitTrees(ctx, existingItem(ctx, treeId).id, options);
      }
      const selection = /** @type {any} */ ({ ids, types, under, all, grep, where: whereExpr });
      const selected = sorted(await selectRecords(ctx, { ...selection, gates: !noGateCheck }, checked), sortKeys);
      if (tree == null) return selected;
      const edges = dependencyEdges(graphValues(ctx));
      const build = engineRecords(ctx);
      /** @type {Set<string>[]} */
      const trees = [];
      for (const id of selected.map((record) => record.item_id)) {
        const hasEdge = edges.waits.has(id) || edges.waitedBy.has(id);
        if (!hasEdge || trees.some((t) => t.has(id))) continue;
        trees.push(treeOf(edges, id));
      }
      const recordOf = new Map(selected.map((record) => [record.item_id, record]));
      const missing = trees.flatMap((t) => [...t]).filter((id) => !recordOf.has(id));
      const built = missing.map(build);
      if (!noGateCheck) await withGates(ctx, built);
      for (const record of built) recordOf.set(record.item_id, record);
      const order = new Map(
        sorted(
          trees.flatMap((t) => [...t].map((id) => /** @type {Record<string, any>} */ (recordOf.get(id)))),
          sortKeys,
        ).map((record, i) => [record.item_id, i]),
      );
      return treeRecords(trees, edges, recordOf, order);
    });
  },
};
