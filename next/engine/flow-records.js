/**
 * flow-records.js — the records of `bl flow`: one record per entry and per box
 * of an item type's flow and of each subflow it reaches (F-171 D3, Decision A3;
 * commands.md, D-451).
 *
 * `flowSetRecords(flowSet, type)` reads the flow set's levels (`buildFlowSet`).
 * For each item type (the one given, or each type of the flow set in order):
 *
 *   1. one entry record per entry of the type's flow:
 *      `{ type, flow, entry, from, start }`, `start` the box name as the
 *      configuration writes it;
 *   2. one box record per box of the flow, in configuration order:
 *      `{ type, flow, box, use, code_step, gate, arrows }`;
 *   3. then, depth-first in box order, each subflow that a box of the level
 *      runs, once per type: one entry record `{ type, flow, entry: 'start', start }`
 *      with no `from`, its box records by step 2, then the subflows its own
 *      boxes run.
 *
 * Each `status_gate` comes from the type's flow, so a subflow that two types
 * reach gives each type its own records. A gate is given as text: its
 * expressions joined with ` && `, each in parentheses when there are two or
 * more, `''` when there is none. Mustache cannot compare values, so the
 * records carry the step, the gates and the `stop` flag that a template needs.
 */

import { OUTCOMES, STOP } from './flow-set.js';
import { conditionOf } from './gates.js';

/**
 * @typedef {import('./flow-set.js').FlowSet} FlowSet
 * @typedef {import('./flow-set.js').Level} Level
 * @typedef {import('./flow-set.js').GateEntry} GateEntry
 */

/**
 * The text of the gate `entries`: each expression, in parentheses when there
 * are two or more, joined with ` && `; `''` with none.
 * @param {readonly GateEntry[]} entries
 */
function gateText(entries) {
  const conditions = entries.map(conditionOf);
  return conditions.length < 2 ? (conditions[0] ?? '') : conditions.map((c) => `(${c})`).join(' && ');
}

/**
 * The box records of `level`, as the item type `type` reaches it.
 * @param {string} type
 * @param {Level} level
 * @param {Record<string, { gate?: GateEntry[] }>} statuses  the type's statuses
 */
function boxRecords(type, level, statuses) {
  return [...level.boxes.values()].map((box) => {
    const run = /** @type {Exclude<import('./flow-set.js').Run, { kind: 'none' }>} */ (box.run);
    const arrows = [];
    for (const outcome of OUTCOMES) {
      const arrow = box.arrows[outcome];
      if (arrow == null) continue;
      arrows.push({
        outcome,
        ...(arrow.status === undefined
          ? {}
          : { status: arrow.status, status_gate: gateText(statuses[arrow.status]?.gate ?? []) }),
        ...('return' in arrow ? { return: arrow.return } : arrow.next === STOP ? { stop: true } : { next: arrow.next }),
      });
    }
    return {
      type,
      flow: level.name,
      box: box.name,
      use: run.kind === 'subflow' ? run.subflow : (run.defined ?? run.step),
      code_step: run.kind === 'subflow' ? 'subflow' : run.step,
      gate: gateText(run.gate),
      arrows,
    };
  });
}

/**
 * The records of `bl flow` for the item type `type`, or for each item type of
 * the flow set when `type` is undefined. The caller checks that `type` has a flow.
 * @param {FlowSet} flowSet
 * @param {string} [type]
 * @returns {Record<string, unknown>[]}
 */
export function flowSetRecords(flowSet, type) {
  const { flows, subflows } = flowSet.levels;
  const records = [];
  for (const name of type === undefined ? Object.keys(flows) : [type]) {
    const level = flows[name];
    const { statuses } = flowSet.flows[name];
    for (const [entry, { from, start }] of Object.entries(level.entries ?? {})) {
      records.push({ type: name, flow: name, entry, from, start });
    }
    records.push(...boxRecords(name, level, statuses));
    /** @type {Set<string>} */
    const seen = new Set();
    /** Depth first in box order: each subflow that a box of `at` runs, once. */
    const reach = (/** @type {Level} */ at) => {
      for (const box of at.boxes.values()) {
        if (box.run.kind !== 'subflow' || seen.has(box.run.subflow)) continue;
        seen.add(box.run.subflow);
        const sub = subflows[box.run.subflow];
        records.push({ type: name, flow: sub.name, entry: 'start', start: sub.start });
        records.push(...boxRecords(name, sub, statuses));
        reach(sub);
      }
    };
    reach(level);
  }
  return records;
}
