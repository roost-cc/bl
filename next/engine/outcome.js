/**
 * outcome.js — the `outcome` entry that an operator records for a box: `bl
 * outcome` by hand, and the interactive session at a wait box.
 *
 * `recordOutcome` builds the entry in one place, so both write the same
 * shape. The caller holds the store write.
 */

import { now } from '../store/write.js';

/**
 * @typedef {object} OutcomeEntry  an `outcome` log entry by the operator
 * @property {string} at
 * @property {'outcome'} event
 * @property {string} box
 * @property {string} outcome
 * @property {string} [note]
 * @property {'operator'} by
 */

/**
 * Stage `{ at, event: 'outcome', box, outcome, note, by: 'operator' }` in the
 * item's log with `w.log`, and give the entry. With no `note`, the entry has
 * none.
 * @param {import('../store/write.js').Writer} w  the writer of the caller's store write
 * @param {string} id  the item's id
 * @param {string} box
 * @param {string} outcome
 * @param {string|null} [note]
 * @returns {OutcomeEntry}
 */
export function recordOutcome(w, id, box, outcome, note) {
  /** @type {OutcomeEntry} */
  const entry = { at: now(), event: 'outcome', box, outcome, ...(note == null ? {} : { note }), by: 'operator' };
  w.log(id, entry);
  return entry;
}
