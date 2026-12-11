/**
 * usage.js — the `usage.jsonl` of each migrated item (F-146 S-2094;
 * migration.md, "Where today's frontmatter goes"; history.md, "Usage log").
 *
 * Today's frontmatter holds token totals: `tokens_<kind>` for every session,
 * `tokens_headless_<kind>` for the headless ones, and `tokens_by_step`, the
 * tokens of each step of `bl run`, whose sessions are headless. The usage
 * log holds:
 *
 * - one entry for each step of `tokens_by_step`, `agent: headless`;
 * - one `before-migration` entry for each agent whose totals the steps do not
 *   cover: `headless` for the headless totals less the steps, and
 *   `interactive` for the totals less the larger of the two.
 *
 * Each entry is at `tokens_updated`. A remainder below zero (today's totals
 * are smaller than the steps on a few items) counts 0, and an entry whose
 * counts are all 0 is not written.
 */

import { checkUsageEntry } from '../store/jsonl.js';
import USAGE_ENTRY_SCHEMA from '../store/schemas/usage-entry.schema.json' with { type: 'json' };
import { dayStart, wholeNumber } from './old-items.js';

/** The token counts of a usage entry: each property of the schema that is a `Tokens` count. */
const KINDS = Object.freeze(
  Object.entries(USAGE_ENTRY_SCHEMA.properties)
    .filter(([, property]) => /** @type {{ $ref?: string }} */ (property).$ref === '#/$defs/Tokens')
    .map(([kind]) => kind),
);

/** Today's frontmatter fields that `usageOf` reads: every other `tokens_*` field has no rule. */
export const TOKEN_FIELDS = Object.freeze([
  'tokens_updated',
  'tokens_by_step',
  ...KINDS.flatMap((kind) => [`tokens_${kind}`, `tokens_headless_${kind}`]),
]);

/**
 * A step name of `tokens_by_step`, `<step>[.<round>]`, as today's `bl validate`
 * reads it (`src/validate.js` `tokensByStepProblems`; next/ may not import src/).
 */
const STEP_NAME = /^[a-z][a-z-]*(\.[1-9]\d*)?$/;

/** Whether a frontmatter value is a mapping: not a list, not a scalar, not null. */
const isMapping = (/** @type {unknown} */ value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** The step of the entry for the tokens before the migration that no step covers. */
export const BEFORE = 'before-migration';

/**
 * The usage entries of one of today's items, none when it has no token
 * field. Throws, naming the item, on a token field with no `tokens_updated`
 * (the entries would have no time), on a `tokens_by_step` that is not a
 * mapping of step names (`STEP_NAME`) to mappings of token kinds, on a count
 * that is not a whole number and on an entry that fails the usage-entry
 * schema.
 * @param {import('./old-items.js').OldItem} item
 * @returns {Array<Record<string, any>>}
 */
export function usageOf(item) {
  const fm = item.frontmatter;
  if (fm.tokens_updated === undefined) {
    const undated = TOKEN_FIELDS.filter((field) => fm[field] !== undefined);
    if (undated.length > 0) throw new Error(`${item.path}: ${undated.join(', ')} with no tokens_updated to date them`);
    return [];
  }
  const fault = (/** @type {string} */ message) => new Error(`${item.path}: ${message}`);
  /** `read()`, with the item's path in front of its error. */
  const named = (/** @type {() => any} */ read) => {
    try {
      return read();
    } catch (e) {
      throw fault(/** @type {Error} */ (e).message);
    }
  };
  const at = named(() => dayStart(fm.tokens_updated, 'tokens_updated'));
  const count = (/** @type {string|undefined} */ text, /** @type {string} */ field) =>
    text === undefined ? 0 : named(() => wholeNumber(text, field));
  const entry = (
    /** @type {string} */ step,
    /** @type {string} */ agent,
    /** @type {(kind: string) => number} */ n,
  ) => ({
    at,
    step,
    agent,
    ...Object.fromEntries(KINDS.map((kind) => [kind, Math.max(0, n(kind))])),
  });

  const bySteps = fm.tokens_by_step === undefined ? {} : fm.tokens_by_step;
  if (!isMapping(bySteps)) {
    throw fault(`tokens_by_step is ${JSON.stringify(bySteps)}, not a mapping of steps to token counts`);
  }
  const steps = Object.entries(bySteps).map(([step, tokens]) => {
    if (!STEP_NAME.test(step)) throw fault(`tokens_by_step key '${step}' is not <step>[.<round>]`);
    if (!isMapping(tokens)) {
      throw fault(`tokens_by_step.${step} is ${JSON.stringify(tokens)}, not a mapping of token kinds to counts`);
    }
    const unknown = Object.keys(tokens).filter((kind) => !KINDS.includes(kind));
    if (unknown.length > 0) {
      throw new Error(`${item.path}: no migration rule names the field tokens_by_step.${step}.${unknown.join(', ')}`);
    }
    return entry(step, 'headless', (kind) => count(tokens[kind], `tokens_by_step.${step}.${kind}`));
  });
  const stepped = (/** @type {string} */ kind) => steps.reduce((sum, e) => sum + e[kind], 0);
  const headless = (/** @type {string} */ kind) => count(fm[`tokens_headless_${kind}`], `tokens_headless_${kind}`);
  const total = (/** @type {string} */ kind) => count(fm[`tokens_${kind}`], `tokens_${kind}`);
  const rest = [
    entry(BEFORE, 'headless', (kind) => headless(kind) - stepped(kind)),
    entry(BEFORE, 'interactive', (kind) => total(kind) - Math.max(headless(kind), stepped(kind))),
  ].filter((e) => KINDS.some((kind) => e[kind] > 0));

  const entries = [...steps, ...rest];
  for (const e of entries) {
    const [fault] = checkUsageEntry(e);
    if (fault !== undefined) throw new Error(`${item.path}: usage entry ${e.step}: ${fault.path} ${fault.message}`);
  }
  return entries;
}
