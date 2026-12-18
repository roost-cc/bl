/**
 * gates.js — the failing entries of a status gate, of a node's step gate and
 * of its post-conditions (F-139 D7). Each function evaluates every entry of
 * its list, one after another, and gives the entries that are not `true`, in
 * list order; it writes nothing (D-19, D-53). An entry whose evaluation throws
 * is an error (`bindConditions`), never a failing entry. Each function gives a
 * promise, because `has_capacity()` calls an adapter (F-141 D7).
 *
 *   - `statusGate(ctx, record, to)`: the flow's `statuses.<to>.gate` over the
 *     item's record, then the item's dependency entries under `to`, each over
 *     the named item's record (D-38; graphs.md, "Dependency rule").
 *   - `failingDependencies(ctx, record, entries)`: that dependency part over
 *     any list of dependency entries; `statusGate` and `bl next` (F-171 D1)
 *     call it.
 *   - `stepGate(ctx, record, node, previous, { repos, agents })`: the entry
 *     gates of each subflow that the flow enters at `node` coming from
 *     `previous`, outermost first, then the node's step gate (D-11, D-38,
 *     Decision A4); `agents` is the node's list (`agentList`), which
 *     `has_capacity()` reads.
 *   - `postConditions(ctx, record, node, { repos, snapshot })`: the node's
 *     `after` (D-35), with the step's repo contexts and their snapshot before
 *     the step (F-141 D6).
 *
 * `conditionOf(entry)` gives the expression of a configuration gate entry; the
 * records of `bl flow` (F-171 D3) write gates with it.
 *
 * The runner and the `list` operation (F-150) both call them, so the rules
 * are in this module only.
 */

import { unmetChildren } from '../config/cel.js';
import { dependencyEntries, graphValues } from '../store/graphs.js';
import { bindConditions, itemRecord } from './conditions.js';

/**
 * @typedef {import('./conditions.js').EngineContext} EngineContext
 * @typedef {import('./conditions.js').ItemRecord} ItemRecord
 * @typedef {import('./flow-set.js').GateEntry} GateEntry
 * @typedef {import('./flow-set.js').Node} Node
 * @typedef {{ repos?: readonly import('./conditions.js').RepoContext[],
 *   snapshot?: readonly import('./conditions.js').RepoSnapshot[] }} Worktrees
 *   the repo contexts of the step, and their snapshot before it, which
 *   `worktree_clean()` and `worktree_unchanged()` read (F-141 D6); absent, there are none
 */

/**
 * @typedef {object} FailingEntry  one failing gate entry, as commands.md gives the record's `gates`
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
 * (`itemRecord`), in list order (graphs.md, "Dependency rule"). `statusGate`
 * and `bl next` (F-171 D1) call it.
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
 * The failing entries of the step gate of `node` (Decision A4): the entry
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
 * The failing entries of the post-conditions of `node` (D-35).
 * @param {EngineContext} ctx
 * @param {ItemRecord} record  the item's record after the step (`engineRecord`)
 * @param {Node} node
 * @param {Worktrees} [worktrees]  the step's repo contexts and their snapshot before it
 * @returns {Promise<FailingEntry[]>}
 */
export const postConditions = async (ctx, record, node, worktrees = {}) => failing(ctx, record, node.after, worktrees);
