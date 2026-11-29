/**
 * arrows.js — the arrows that an outcome follows in a flat flow (F-156 D4;
 * flow-config.md, "How a subflow ends", D-41, and "How a `return` is
 * flattened", D-43).
 *
 * An outcome follows the arrow of its box. When that arrow leads to a return
 * node, the outcome goes on along the caller's arrow out of the return node,
 * and so on, until an arrow leads to `stop` or to a step node. A return node is
 * never `active`. The runner follows an outcome through `arrowsFrom`, and the
 * session at a `wait` box finds the box after its `success` through it, so both
 * walk the arrows in one place.
 */

import { STOP } from './flow-set.js';

/**
 * @typedef {import('./flow-set.js').Arrow} Arrow
 * @typedef {import('./flow-set.js').Flow} Flow
 */

/**
 * Each arrow that the outcome `outcome` of the box `box` follows, in order:
 * the box's arrow, then through each return node the caller's arrow (D-43).
 * The walk ends after an arrow whose `next` is `stop` or a step node, or at a
 * missing arrow, whose `arrow` is `undefined`.
 * @param {Flow} flow
 * @param {string} box  a node id of `flow`
 * @param {string} outcome
 * @returns {Generator<{ from: string, outcome: string, arrow: Arrow|undefined }>}
 */
export function* arrowsFrom(flow, box, outcome) {
  for (let from = box, followed = outcome; ;) {
    const arrow = flow.nodes[from].arrows[/** @type {'success'|'failure'} */ (followed)] ?? undefined;
    yield { from, outcome: followed, arrow };
    if (arrow === undefined || arrow.next === STOP) return;
    const target = flow.nodes[arrow.next];
    if (target.kind !== 'return') return;
    from = arrow.next;
    followed = target.outcomes[0];
  }
}

/**
 * The node that a flow comes from after the arrow out of `from`: for a return
 * node `<subflow box>/_return_<outcome>`, its subflow box, so the flow comes
 * from outside the subflow and an arrow back to the subflow's first node
 * enters it again (F-139 Decision A4); else `from`.
 * @param {Flow} flow
 * @param {string} from  the node id of the arrow's start (`arrowsFrom`)
 * @returns {string}
 */
export const previousOf = (flow, from) =>
  flow.nodes[from].kind === 'return' ? from.slice(0, from.lastIndexOf('/')) : from;
