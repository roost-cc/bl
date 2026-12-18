/**
 * result-schema.js — result schemas for the tests of the result kinds (S-2137).
 */

/** The subschema of each field of a triage proposal and of a resolution. */
export const TRIAGE_FIELDS = Object.freeze({
  bullet: { type: 'integer' },
  choice: { type: 'string' },
  target: { type: ['string', 'null'] },
  reason: { type: 'string' },
});

/**
 * An outcome schema that requires the array `key`, whose items require each of `fields`.
 * @param {string} key
 * @param {Record<string, unknown>} fields
 */
export const resultSchema = (key, fields) => ({
  type: 'object',
  required: ['outcome', key],
  properties: {
    outcome: { enum: ['success', 'failure'] },
    [key]: { type: 'array', items: { type: 'object', required: Object.keys(fields), properties: fields } },
  },
});
