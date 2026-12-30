/**
 * findings.js — a work unit's `findings.json`: its name, check and read.
 *
 * The file holds the unit's review findings, checked against
 * `config/schemas/findings.schema.json` with `checkValue`, as `item-json.js`
 * checks `state.json`. It is optional: a unit with no findings has none. The
 * store write checks it in `checkItem` (`write.js`), and changes it with
 * `w.findings`.
 */

import { checkValue } from '../config/check.js';
import FINDINGS_SCHEMA from '../config/schemas/findings.schema.json' with { type: 'json' };
import { readJson } from './item-json.js';

/**
 * @typedef {import('../config/files.js').Fault} Fault
 * @typedef {import('./items.js').StoreContext} StoreContext
 * @typedef {import('./items.js').Item} Item
 *
 * @typedef {object} Finding  one record of `findings.json`
 * @property {string} id  `R<round>-<n>`
 * @property {number} round
 * @property {string} category
 * @property {string} text
 * @property {string} file  empty when it is about no one file
 * @property {string} state  `open`, `deferred`, or an answer
 */

/** The file name of a work unit's findings. */
export const FINDINGS = 'findings.json';

/**
 * The two states that `bl` itself sets: `OPEN` for a new finding,
 * and `DEFERRED` for `bl defer`. Every other state is an answer.
 */
export const OPEN = 'open';
export const DEFERRED = 'deferred';

/**
 * The findings of a list whose state is `OPEN`, in list order.
 * @param {Finding[]} findings
 * @returns {Finding[]}
 */
export const openFindings = (findings) => findings.filter(({ state }) => state === OPEN);

/**
 * The faults of a `findings.json` value by the findings schema, and, for a
 * value that passes it, each id that an earlier finding has too and each id
 * whose round is not the finding's `round`: a schema cannot compare two
 * records or two fields. Every read and every store write of the file checks
 * it here, so an answer or `bl defer` finds one finding per id.
 * @param {unknown} findings
 * @returns {Fault[]}
 */
export function checkFindings(findings) {
  const faults = checkValue(FINDINGS_SCHEMA, findings);
  if (faults.length > 0) return faults;
  const seen = new Set();
  return /** @type {Finding[]} */ (findings).flatMap(({ id, round }, i) => {
    const fault = (/** @type {string} */ message) => [{ file: '', path: `/${i}/id`, rule: 'findings', message }];
    if (seen.has(id)) return fault(`the id ${id} is the id of an earlier finding`);
    seen.add(id);
    return id.startsWith(`R${round}-`) ? [] : fault(`the id ${id} is not of the finding's round ${round}`);
  });
}

/**
 * The item's `findings.json`, checked against the findings schema, or `null`
 * when it has none.
 * @param {StoreContext} ctx
 * @param {Item} item
 * @returns {Finding[]|null}
 */
export const readFindings = (ctx, item) => /** @type {Finding[]|null} */ (readJson(ctx, item, FINDINGS, checkFindings));
