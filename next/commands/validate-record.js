/**
 * validate-record.js — the record of one finding of `bl-validate` (D-462),
 * and its JSON Schema (D-461).
 *
 * `bl-validate` (`validate.js`) and `bl edit` (`ops/edit.js`, F-206 D3) give
 * the findings of an item in this one shape, from this one function. It lives
 * apart from `validate.js` because `validate.js` imports `start.js`, which
 * imports the op registry: an op that imported `validate.js` would make an
 * import cycle.
 */

import { faultText } from '../store/item-json.js';

/**
 * @typedef {{ where: string, rule: string, message: string }} ValidateRecord
 *   one finding of `bl-validate` (D-462)
 */

/** The JSON Schema of one line of `bl-validate`'s output (D-461, D-462). */
export const VALIDATE_RECORD_SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'validate-record.schema.json',
  title: 'One finding of bl-validate',
  description: 'where is an item id or a file path; rule the rule the finding breaks; message what is wrong.',
  type: 'object',
  required: ['where', 'rule', 'message'],
  properties: {
    where: { type: 'string', minLength: 1 },
    rule: { type: 'string', minLength: 1 },
    message: { type: 'string', minLength: 1 },
  },
  additionalProperties: false,
});

/**
 * The record of a store finding: `where` its item, or its file for a fault
 * of the whole file or of an empty id, and `message` the file and the fault,
 * as `StoreCheckError` prints them.
 * @param {import('../store/write.js').Finding} finding
 * @returns {ValidateRecord}
 */
export const storeRecord = (finding) => ({
  where: finding.item || finding.file,
  rule: finding.rule,
  message: `${finding.file}${faultText(finding)}`,
});
