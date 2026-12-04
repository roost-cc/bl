/**
 * findings.js — a work unit's `findings.json`: its name, check and read
 * (F-142 Decision A1, D1).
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
 * The two states that `bl` itself sets (F-142 D1): `OPEN` for a new finding,
 * and `DEFERRED` for `bl defer`. Every other state is an answer.
 */
export const OPEN = 'open';
export const DEFERRED = 'deferred';

/**
 * The faults of a `findings.json` value by the findings schema.
 * @param {unknown} findings
 * @returns {Fault[]}
 */
export const checkFindings = (findings) => checkValue(FINDINGS_SCHEMA, findings);

/**
 * The item's `findings.json`, checked against the findings schema, or `null`
 * when it has none.
 * @param {StoreContext} ctx
 * @param {Item} item
 * @returns {Finding[]|null}
 */
export const readFindings = (ctx, item) => /** @type {Finding[]|null} */ (readJson(ctx, item, FINDINGS, checkFindings));
