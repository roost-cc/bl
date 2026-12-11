/**
 * dependency.js — today's `blockers.json` as entries of the dependency graph
 * (F-146 D7, Decision A6; graphs.md, "Dependency", D-606 to D-608; S-2096).
 *
 * Today a hold (`src/AGENTS.md`, "Holds between units") keeps its `unit` out
 * of the status `gate` until the status of its `blocker` meets `until`, and
 * `superseded` meets `done`. Each hold on an open item becomes one entry
 * under a status of that item, which names the blocker:
 *
 * - The status is the gate (`in_progress`, `done`), but an `order` hold
 *   gates `in_progress` (D7) and an `in_refinement` hold gates `refined`
 *   (Decision A6): neither is a status of the new types.
 * - The expression is true when the blocker's status is `until`, a status
 *   after it in its type's `open` list, or a closed status (`metExpression`).
 *
 * A `*` hold names no gated item (D-608), a `merge` hold joins two repos of
 * one feature (Decision A6), and a hold on a closed item holds nothing more:
 * each is dropped and counted.
 */

import { newStatus } from './state.js';

/** Today's gates that the new types do not have → the status the entry gates (D7, Decision A6). */
export const GATES = Object.freeze({ order: 'in_progress', in_refinement: 'refined' });

/** Today's gate of a hold that joins two repos (`<feature>:<repo>` ends). */
const MERGE = 'merge';

/** Today's `unit` of a hold on every work unit. */
const WILDCARD = '*';

/**
 * @typedef {object} Hold  one edge of today's `blockers.json`
 * @property {string} blocker
 * @property {string} gate
 * @property {string} unit
 * @property {string} until
 */

/**
 * @typedef {object} Node  a migrated item, as the conversion needs it
 * @property {string} id  its new id
 * @property {boolean} closed  whether its status after the migration (`state.js`) is closed
 * @property {{ open: string[], closed: string[] }} statuses  its type's statuses (`statusesOf`)
 */

/**
 * The CEL expression, over the blocker's record, that is true when its status
 * is `until`, a later open status of its type, or closed. An `until` that is
 * no status of the type is an error that names it.
 * @param {{ open: string[], closed: string[] }} statuses  the blocker's type's statuses
 * @param {string} until
 */
export function metExpression(statuses, until) {
  const at = statuses.open.indexOf(until);
  if (at === -1 && !statuses.closed.includes(until)) throw new Error(`the blocker's type has no status ${until}`);
  const met = [...(at === -1 ? [] : statuses.open.slice(at)), ...statuses.closed];
  return `status in [${met.map((status) => JSON.stringify(status)).join(', ')}]`;
}

/**
 * The dependency entries of today's holds, and how many holds of each kind
 * the conversion drops. A hold falls in the first kind that fits: `wildcard`,
 * `merge`, then `closed`. A hold whose `until` is no status of its blocker's
 * type is an error that names the hold.
 * @param {Hold[]} holds  the `edges` of `blockers.json`
 * @param {(oldId: string) => Node} node  the migrated item that an old id names
 * @returns {{
 *   entries: Array<{ gated: string, status: string, item: string, expression: string }>,
 *   dropped: { closed: number, merge: number, wildcard: number },
 * }}
 */
export function dependencyEntries(holds, node) {
  const dropped = { closed: 0, merge: 0, wildcard: 0 };
  const entries = holds.flatMap((hold) => {
    if (hold.unit === WILDCARD) dropped.wildcard += 1;
    else if (hold.gate === MERGE) dropped.merge += 1;
    else {
      const gated = node(hold.unit);
      if (gated.closed) dropped.closed += 1;
      else {
        const blocker = node(hold.blocker);
        let expression;
        try {
          expression = metExpression(blocker.statuses, newStatus(hold.until));
        } catch (e) {
          throw new Error(`blockers.json: ${hold.blocker} holds ${hold.unit}: ${/** @type {Error} */ (e).message}`);
        }
        const gate = Object.hasOwn(GATES, hold.gate) ? GATES[/** @type {keyof typeof GATES} */ (hold.gate)] : hold.gate;
        return [{ gated: gated.id, status: gate, item: blocker.id, expression }];
      }
    }
    return [];
  });
  return { entries, dropped };
}
