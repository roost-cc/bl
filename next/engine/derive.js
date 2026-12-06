/**
 * derive.js — the checks of one item type's flat flow, and the statuses
 * derived from it (F-139 D5; F-191 D2).
 *
 *   - `checkFlow(type, flow, statuses)` gives the faults of the flat graph: a
 *     missing arrow (D-26, D-27), a status that the item definition does not
 *     give as a `statuses` key, on an arrow or in an entry's `from` (D-45,
 *     D-54, D-767), an entry `start` that is no box, an entry `from` that
 *     names a closed status, and an arrow that sets a closed status and does
 *     not end the invocation (D-768).
 *   - `deriveStatuses(flow, order)` writes each arrow's derived `from` (D-45)
 *     on the flow.
 *
 * `buildFlowSet` (`flow-set.js`) calls both for each item type, with the
 * statuses of its item definition (`statusesOf`, `store/items.js`). The arrow
 * targets (a `next` to no box, `stop` in a subflow, `return` in a flow, a
 * `return:` whose caller has no arrow) are `flow-set.js`'s faults, because
 * the flattening removes the nesting they need; such an arrow is `null` here,
 * and counts as present.
 *
 * With the two closed-status faults, no node of a loaded flow can hold a
 * closed status: every entry starts from open statuses, and every arrow into
 * a closed status ends the invocation.
 */

import { notStatus as notStatusOf } from '../config/item-statuses.js';
import { pointerToken } from '../config/files.js';

/**
 * The arrow target that ends a flow invocation (D-26); no name may be it. It lives here, not in
 * `flow-set.js`, which imports this module and gives it on, so the two modules form no import cycle.
 */
export const STOP = 'stop';

/** @typedef {import('../config/files.js').Fault} Fault */
/** @typedef {import('./flow-set.js').Flow} Flow */
/** @typedef {ReturnType<typeof import('../store/items.js').statusesOf>} Statuses */

/**
 * The faults of the item type `type`'s flat flow (D5 steps 1 and 2). A
 * fault names the file and the JSON pointer of what the configuration
 * writes. A subflow's box or arrow is checked in each item type whose flow
 * calls it; its fault names the item type, so the same fault from two copies
 * of one subflow in one flow is one line.
 * @param {string} type  the item type
 * @param {Flow} flow
 * @param {Statuses} statuses  the statuses of the type's item definition
 * @returns {Fault[]}
 */
export function checkFlow(type, flow, statuses) {
  /** @type {Fault[]} */
  const faults = [];
  /** @type {(source: { file: string, path: string }, suffix: string, rule: string, message: string) => void} */
  const fault = (source, suffix, rule, message) =>
    faults.push({ file: source.file, path: source.path + suffix, rule, message });
  const hasStatus = (status) => statuses.all.includes(status);
  const isClosed = (status) => statuses.closed.includes(status);
  const notStatus = (status) => notStatusOf(type, status);

  // 1. the statuses with a status gate (D-38).
  for (const status of Object.keys(flow.statuses)) {
    if (!hasStatus(status)) fault(flow.source, `/statuses/${pointerToken(status)}`, 'status', notStatus(status));
  }

  // 2. arrows (D-26, D-27), and the statuses they set (D-45, D-768).
  for (const node of Object.values(flow.nodes)) {
    for (const outcome of node.outcomes) {
      if (!Object.hasOwn(node.arrows, outcome)) {
        fault(node.source, '', 'arrow', `no ${outcome} arrow: the step '${node.step}' can end with ${outcome}`);
      }
    }
    for (const arrow of Object.values(node.arrows)) {
      if (arrow?.status === undefined) continue;
      if (!hasStatus(arrow.status)) fault(arrow.source, '/status', 'status', notStatus(arrow.status));
      else if (isClosed(arrow.status) && arrow.next !== STOP) {
        fault(
          arrow.source,
          '/status',
          'status',
          `the arrow sets the closed status '${arrow.status}' and goes on to '${arrow.next}': a flow ends when the item closes (D-768)`,
        );
      }
    }
  }

  // 3. the entries (D-45, D-54, D-768).
  for (const [name, entry] of Object.entries(flow.entries)) {
    const path = `/entries/${pointerToken(name)}`;
    entry.from.forEach((status, i) => {
      if (!hasStatus(status)) fault(flow.source, `${path}/from/${i}`, 'status', notStatus(status));
      else if (isClosed(status)) {
        fault(
          flow.source,
          `${path}/from/${i}`,
          'status',
          `'${status}' is closed: no entry starts on a closed item (D-768)`,
        );
      }
    });
    if (!Object.hasOwn(flow.nodes, entry.start))
      fault(flow.source, `${path}/start`, 'entry', `'${entry.start}' names no box of the flow '${type}'`);
  }
  return faults;
}

/**
 * Writes each arrow's `from` (D5 step 3; D-45): a walk of the flat graph from
 * each entry's start node carries the set of statuses the item can hold,
 * starting with the entry's `from`. An arrow with a `status` passes on only
 * that status; one without passes on its node's set. The walk repeats until
 * no set grows. An arrow's `from` is the set at its source node, in the order
 * `order`; an arrow that no entry reaches has an empty `from`.
 * @param {Flow} flow
 * @param {readonly string[]} order  the statuses of the type's item definition, `open` then `closed`
 */
export function deriveStatuses(flow, order) {
  /** @type {Map<string, Set<string>>} node id → the statuses the item can hold there */
  const held = new Map(Object.keys(flow.nodes).map((id) => [id, new Set()]));
  /** @type {string[]} the nodes whose set grew */
  const grown = [];
  const add = (id, statuses) => {
    const set = held.get(id);
    if (set === undefined) return; // `stop`, or a start that is a fault
    const size = set.size;
    for (const status of statuses) set.add(status);
    if (set.size > size) grown.push(id);
  };
  for (const entry of Object.values(flow.entries)) add(entry.start, entry.from);
  while (grown.length > 0) {
    const id = /** @type {string} */ (grown.pop());
    const set = /** @type {Set<string>} */ (held.get(id));
    for (const arrow of Object.values(flow.nodes[id].arrows)) {
      if (arrow !== null) add(arrow.next, arrow.status === undefined ? [...set] : [arrow.status]);
    }
  }

  for (const [id, node] of Object.entries(flow.nodes)) {
    const set = /** @type {Set<string>} */ (held.get(id));
    for (const arrow of Object.values(node.arrows)) {
      if (arrow !== null) arrow.from = order.filter((status) => set.has(status));
    }
  }
}
