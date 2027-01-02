/**
 * gates.js — the failing entries of a status gate, of a node's step gate and
 * of its post-conditions. Each function evaluates every entry of
 * its list, one after another, and gives the entries that are not `true`, in
 * list order; it writes nothing. An entry whose evaluation throws
 * is an error (`bindConditions`), never a failing entry. Each function gives a
 * promise, because `has_capacity()` calls an adapter.
 *
 *   - `statusGate(ctx, record, to)`: the flow's `statuses.<to>.gate` over the
 *     item's record, then the item's dependency entries under `to`, each over
 *     the named item's record.
 *   - `failingDependencies(ctx, record, entries)`: that dependency part over
 *     any list of dependency entries; `statusGate` and `unitDependencies`
 *     call it.
 *   - `unitDependencies(ctx, graphs, unit, recordOf)`: the dependency entries
 *     of a work unit and of the items below it that join it to other work
 *     units (`entryUnits`), each with whether it is not true; `bl next` and
 *     `bl tree <id>` read it.
 *   - `stepGate(ctx, record, node, previous, { repos, agents })`: the entry
 *     gates of each subflow that the flow enters at `node` coming from
 *     `previous`, outermost first, then the node's step gate; `agents` is the
 *     node's list (`agentList`), which `has_capacity()` reads.
 *   - `postConditions(ctx, record, node, { repos, snapshot })`: the node's
 *     `after`, with the step's repo contexts and their snapshot before
 *     the step.
 *
 * `conditionOf(entry)` gives the expression of a configuration gate entry; the
 * records of `bl flow` write gates with it.
 *
 * The runner and the `list` operation both call them, so the rules
 * are in this module only.
 */

import { unmetChildren } from '../config/cel.js';
import { dependencyEntries, descendantsOf, entryUnits, graphValues } from '../store/graphs.js';
import { bindConditions, itemRecord } from './conditions.js';

/**
 * @typedef {import('./conditions.js').EngineContext} EngineContext
 * @typedef {import('./conditions.js').ItemRecord} ItemRecord
 * @typedef {import('./flow-set.js').GateEntry} GateEntry
 * @typedef {import('./flow-set.js').Node} Node
 * @typedef {{ repos?: readonly import('./conditions.js').RepoContext[],
 *   snapshot?: readonly import('./conditions.js').RepoSnapshot[] }} Worktrees
 *   the repo contexts of the step, and their snapshot before it, which
 *   `worktree_clean()` and `worktree_unchanged()` read; absent, there are none
 */

/**
 * @typedef {object} FailingEntry  one failing gate entry, as a record of `selectRecords` gives it in `gates`
 * @property {GateEntry | { item: string, expression: string }} entry  the entry as the
 *   configuration writes it, or a dependency entry
 * @property {string} text  the expression; for a dependency entry, prefixed `<item>: `; for an entry
 *   `children("<type>").all(<v>, <condition>)`, followed by the ids of the children that do not meet
 *   the condition, in parentheses
 */

/** The expression of a configuration gate entry. */
export const conditionOf = (/** @type {GateEntry} */ entry) => (typeof entry === 'string' ? entry : entry.condition);

/**
 * The items of `list` for which `isTrue` does not give `true`, each awaited
 * in turn, so the entries evaluate in list order.
 * @template T
 * @param {readonly T[]} list
 * @param {(item: T) => Promise<unknown>} isTrue
 * @returns {Promise<T[]>}
 */
async function notTrue(list, isTrue) {
  /** @type {T[]} */
  const out = [];
  for (const item of list) if ((await isTrue(item)) !== true) out.push(item);
  return out;
}

/**
 * The entries of `entries` that are not `true` over the record of the item
 * whose flow runs.
 * @param {EngineContext} ctx
 * @param {ItemRecord} record  the item's record (`engineRecord`)
 * @param {readonly GateEntry[]} entries
 * @param {Worktrees & { agents?: readonly string[] }} [options]  the step's worktrees, and the box's `agents`
 * @returns {Promise<FailingEntry[]>}
 */
async function failing(ctx, record, entries, options = {}) {
  if (entries.length === 0) return [];
  const conditions = bindConditions(ctx, record.item_id, { current: record, ...options });
  const failed = await notTrue(entries, async (entry) => conditions.evaluate(conditionOf(entry), record));
  /** @type {FailingEntry[]} */
  const out = [];
  for (const entry of failed) {
    const condition = conditionOf(entry);
    const ids = await unmetIds(conditions, condition, record);
    out.push({ entry, text: ids.length === 0 ? condition : `${condition} (${ids.join(', ')})` });
  }
  return out;
}

/**
 * The ids of the children that do not meet the failing entry `condition`, or
 * none when it is not a children gate. CEL's `all()` gives `false` where one
 * child's evaluation throws and another's is `false`, but the derived
 * `filter()` throws there; the entry then keeps its plain condition text,
 * since the entry failed and did not throw.
 * @param {ReturnType<typeof bindConditions>} conditions
 * @param {string} condition
 * @param {ItemRecord} record
 * @returns {Promise<string[]>}
 */
async function unmetIds(conditions, condition, record) {
  const unmet = unmetChildren(condition);
  if (unmet === undefined) return [];
  try {
    return /** @type {string[]} */ (await conditions.evaluate(unmet, record));
  } catch {
    return [];
  }
}

/**
 * The failing entries of the status gate of `to` for the item of `record`:
 * the flow's gate of `to`, then the dependency entries under `to`.
 * @param {EngineContext} ctx
 * @param {ItemRecord} record  the item's record (`engineRecord`)
 * @param {string} to  the status the item would take
 * @returns {Promise<FailingEntry[]>}
 */
export async function statusGate(ctx, record, to) {
  const flow = ctx.flowSet.flows[record.type];
  const own = await failing(ctx, record, flow.statuses[to]?.gate ?? []);
  const dependencies = await failingDependencies(ctx, record, dependencyEntries(graphValues(ctx), record.item_id, to));
  return [...own, ...dependencies];
}

/**
 * The failing entries of `entries`, dependency entries of the item of
 * `record`: each entry is evaluated over the record of the item it names
 * (`itemRecord`), in list order. `statusGate` and `unitDependencies` call it.
 * @param {EngineContext} ctx
 * @param {ItemRecord} record  the gated item's record (`engineRecord`)
 * @param {readonly { item: string, expression: string }[]} entries
 * @returns {Promise<FailingEntry[]>}
 */
export async function failingDependencies(ctx, record, entries) {
  const failed = await notTrue(entries, async ({ item, expression }) => {
    const named = itemRecord(ctx, item, record);
    return bindConditions(ctx, named.item_id, { current: record }).evaluate(expression, named);
  });
  return failed.map((entry) => ({ entry, text: `${entry.item}: ${entry.expression}` }));
}

/**
 * @typedef {object} UnitDependency  one dependency entry that leaves a work unit
 * @property {string} gated  the item that holds the entry: the work unit or an item below it
 * @property {string} item  the item that the entry names
 * @property {string|null} unit  one work unit of `item` (`workUnitsOf`), null when it has none
 * @property {boolean} unmet  whether the entry is not true (`failingDependencies`)
 */

/**
 * The dependency entries, under any status, of the work unit `unit` and of
 * each item below it (`descendantsOf`), closed or not, that join work units
 * (`entryUnits`): one row for each work unit of the named item, or one row
 * with no work unit when it has none. The rows are in the order of the items,
 * then of each item's entries (`dependencyEntries`), then of the named item's
 * work units. So a self-entry, and an entry whose two items share a work unit,
 * give no row. An entry whose evaluation throws ends the call.
 * @param {EngineContext} ctx
 * @param {import('../store/graphs.js').GraphValues} graphs
 * @param {string} unit  an item that is its own work unit
 * @param {(id: string) => ItemRecord} recordOf  the engine record of an item; called only for an
 *   item that holds such an entry
 * @returns {Promise<UnitDependency[]>}
 */
export async function unitDependencies(ctx, graphs, unit, recordOf) {
  /** @type {UnitDependency[]} */
  const rows = [];
  for (const gated of [unit, ...descendantsOf(graphs, unit)]) {
    const leaving = dependencyEntries(graphs, gated).flatMap((entry) => {
      const joined = entryUnits(ctx, graphs, gated, entry.item);
      return joined === null ? [] : [{ ...entry, units: joined.to.length > 0 ? joined.to : [null] }];
    });
    if (leaving.length === 0) continue;
    const failing = new Set((await failingDependencies(ctx, recordOf(gated), leaving)).map(({ entry }) => entry));
    for (const entry of leaving) {
      for (const to of entry.units) rows.push({ gated, item: entry.item, unit: to, unmet: failing.has(entry) });
    }
  }
  return rows;
}

/**
 * The failing entries of the step gate of `node`: the entry
 * gates of each subflow that `previous` is not inside, outermost first, then
 * the node's own gate. With no previous node (the invocation's first node,
 * and a `gated before` item in `list`), every entry gate counts.
 * @param {EngineContext} ctx
 * @param {ItemRecord} record  the item's record (`engineRecord`)
 * @param {Node} node
 * @param {string|null} [previous]  the node id that the invocation ran before `node`, or null
 * @param {{ repos?: Worktrees['repos'], agents?: readonly string[] }} [options]  the step's repo
 *   contexts, and the node's `agents` list (`agentList`) for `has_capacity()`; a gate has no snapshot
 * @returns {Promise<FailingEntry[]>}
 */
export async function stepGate(ctx, record, node, previous = null, options = {}) {
  const inside = (/** @type {string} */ subflow) => previous !== null && previous.startsWith(`${subflow}/`);
  const entries = [
    ...node.entryGates.filter(({ subflow }) => !inside(subflow)).flatMap(({ gate }) => gate),
    ...node.gate,
  ];
  return failing(ctx, record, entries, options);
}

/**
 * The failing entries of the post-conditions of `node`.
 * @param {EngineContext} ctx
 * @param {ItemRecord} record  the item's record after the step (`engineRecord`)
 * @param {Node} node
 * @param {Worktrees} [worktrees]  the step's repo contexts and their snapshot before it
 * @returns {Promise<FailingEntry[]>}
 */
export const postConditions = async (ctx, record, node, worktrees = {}) => failing(ctx, record, node.after, worktrees);
