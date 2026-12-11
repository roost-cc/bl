/**
 * state.js — the `state.json` of each migrated item (F-146 Decision A3,
 * S-2094; migration.md, "Where today's frontmatter goes").
 *
 * - The status is the newest of the item's old statuses (its transitions'
 *   `to`, newest first, else its `status`) that its type in the new seed
 *   defines, after the renames of Decision A8 (`fixing` is
 *   `changes_requested`). So an item in `in_refinement` takes the status
 *   before it, usually `draft`. An item with no status of its type (an epic,
 *   a component or a theme has none today) takes its type's `initial`.
 * - The run state is `idle` (Decision A3, item 5), with no `next`, `bases`,
 *   `joined` or resume box (item 6).
 * - An open item's `review_rounds_max` is the `threshold` of its
 *   `peer_rounds` counter, the counter of the seed's `peer_round` step
 *   (`config/flows/defined-steps.yaml`; steps.md, "Counting"). A closed item
 *   runs no more rounds, so it has none.
 */

import { checkState } from '../store/item-json.js';
import { wholeNumber } from './old-items.js';

/** Today's statuses that a new type calls by another name (Decision A8, item 3). */
export const RENAMED = Object.freeze({ fixing: 'changes_requested' });

/** The counter that today's `review_rounds_max` caps (steps.md, "Counting"). */
const PEER_ROUNDS = 'peer_rounds';

/**
 * A status of today's `bl` by its new name (`RENAMED`), or as it is.
 * @param {string} status
 */
export const newStatus = (status) => (Object.hasOwn(RENAMED, status) ? RENAMED[status] : status);

/**
 * The `state.json` of one of today's items. Throws when the result fails the
 * state schema.
 * @param {import('./old-items.js').OldItem} item
 * @param {{ initial: string, open: string[], all: string[] }} statuses  the statuses of its new type (`statusesOf`)
 * @returns {{ status: string, run: string, counters?: Record<string, { threshold: number }> }}
 */
export function stateOf(item, statuses) {
  const { transitions, status: legacy, review_rounds_max: rounds } = item.frontmatter;
  const old = Array.isArray(transitions) ? transitions.map((t) => t.to).reverse() : [legacy].filter(Boolean);
  const status = old.map(newStatus).find((s) => statuses.all.includes(s)) ?? statuses.initial;
  const state = {
    status,
    run: 'idle',
    ...(rounds !== undefined && statuses.open.includes(status)
      ? { counters: { [PEER_ROUNDS]: { threshold: wholeNumber(rounds, `${item.path}: review_rounds_max`) } } }
      : {}),
  };
  const faults = checkState(state);
  if (faults.length > 0) throw new Error(`${item.path}: state.json: ${faults[0].message}`);
  return state;
}
