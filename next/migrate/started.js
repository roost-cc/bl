/**
 * started.js — the migration refuses while an item has a started status
 * (F-146 Decision A3, S-2091).
 *
 * The new store has no record of a step in progress (Decision A3: every
 * migrated item gets the run state `idle`, and no guessed `bases`, `joined`
 * or resume box). So the operator finishes each started item, or moves it
 * back with today's `bl`, before the migration runs.
 */

/** Today's statuses of work in progress (Decision A3, item 1). */
export const STARTED = Object.freeze(['in_progress', 'in_review', 'fixing', 'ready_for_merge', 'escalated']);

/**
 * One line for each item of `items` whose status is started: its id, its
 * status and its file.
 * @param {import('./old-items.js').OldItem[]} items
 * @returns {string[]}
 */
export function startedItems(items) {
  return items
    .filter((item) => item.status !== null && STARTED.includes(item.status))
    .map((item) => `${item.id} is ${item.status} (${item.path})`);
}
