/**
 * box-faults.js — the start faults of the boxes of one step (S-2134, finding R1-2).
 *
 * A start check of a step walks the boxes of the flow set that run the step, and gives each problem
 * of a box as a fault at the box's file and path. `boxFaults` does the walk and the dedupe, and
 * `typeStatusProblems` the check that a box's item type has a definition with the statuses that the
 * box names, and `sectionProblems` the check that a type defines the sections that a box names. It
 * lives in `steps/`, so that both `steps/` and `engine/` may use it (the layer rule).
 */

import { sectionsOf, statusesOf } from '../store/items.js';

/**
 * @typedef {import('../config/files.js').Fault} Fault
 * @typedef {import('../engine/flow-set.js').FlowSet} FlowSet
 */

/** A non-empty string of a box's `with` schema. */
export const NAME = Object.freeze({ type: 'string', minLength: 1 });

/**
 * The faults of the boxes of `flowSet` that run `step`: one for each message that `problems` (the
 * step's `problems`) gives for a box's own `with`, at the box's file and path, with the rule `step`.
 * @param {import('../store/items.js').StoreContext} storeCtx
 * @param {FlowSet} flowSet
 * @param {string} step
 * @param {NonNullable<import('./index.js').Step['problems']>} problems
 * @returns {Fault[]}
 */
export function boxFaults(storeCtx, flowSet, step, problems) {
  /** @type {Map<string, Fault>} */
  const faults = new Map();
  for (const [name, flow] of Object.entries(flowSet.flows)) {
    for (const node of Object.values(flow.nodes)) {
      if (node.step !== step) continue;
      // A subflow that two boxes run gives its box twice in the flat graph: one fault per problem of a box.
      const { file, path } = node.source;
      for (const message of problems({ ...storeCtx, flowSet }, name, flow, node.with)) {
        faults.set(`${file}\0${path}\0${message}`, { file, path, rule: step, message });
      }
    }
  }
  return [...faults.values()];
}

/**
 * The problems of the sections `names` that `what` names and the item definition of `type` does
 * not define (items.md, "Sections named in configuration"), one for each such name. `sectionFaults`
 * (`flow-set.js`) gives them for the configured flow, and the `agent` step's `problems` for the
 * `with.section` after an invocation's overrides (S-2191, R1-2).
 * @param {import('../store/items.js').StoreContext} storeCtx
 * @param {string} type
 * @param {string} what
 * @param {Iterable<string>} names
 * @returns {string[]}
 */
export function sectionProblems(storeCtx, type, what, names) {
  const known = new Set(sectionsOf(storeCtx, type).map((s) => s.name));
  return [...names]
    .filter((name) => !known.has(name))
    .map((name) => `${what} names the section '${name}', which the type '${type}' does not define`);
}

/**
 * The problems of a box that names the item type `type` and, for each key of `statuses`, a status
 * of that type: the type has no item definition, or a status is not one of the type.
 * @param {import('../store/items.js').StoreContext} storeCtx
 * @param {string} type
 * @param {Record<string, string>} statuses  the box's key → the status that it names
 * @returns {string[]}
 */
export function typeStatusProblems(storeCtx, type, statuses) {
  if (storeCtx.config.file('items', `${type}.yaml`) === undefined) {
    const names = Object.values(statuses).map((status) => `'${status}'`);
    return [`the type '${type}' has no item definition, so no status ${names.join(' or ')}`];
  }
  const all = statusesOf(storeCtx, type).all;
  return Object.entries(statuses)
    .filter(([, status]) => !all.includes(status))
    .map(([key, status]) => `${key} '${status}' is not a status of the type '${type}'`);
}
