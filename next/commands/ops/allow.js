/**
 * allow.js — `bl allow [--clear]`: add the patterns of the denial log to the
 * operator's `permissions.yaml` (F-157 D4, Decision A1; commands.md, the
 * `allow` line).
 *
 * For each suggestion of the log (`allowSuggestions`), the op writes the
 * example and the pattern on stderr and reads one answer line: `a` adds the
 * pattern, `m` reads a pattern to add in its place, and anything else skips
 * it. A typed pattern that is not a pattern (`patternFault`) is skipped with
 * its fault. The added patterns go under `allow` of the operator's file
 * (`addOperatorEntries`), which every later session reads through
 * `permissionsOf`, in one write after the last answer. The op writes a
 * `+ <pattern>` line for each added pattern only after that write succeeds;
 * a failed write throws. The op gives one record per suggestion. With `--clear`, it
 * deletes the log and gives no records.
 */

import { createInterface } from 'readline';
import { operatorDir } from '../../config/files.js';
import { addOperatorEntries } from '../../config/operator-file.js';
import { allowSuggestions, clearDenials, DENIALS_FILE, patternFault } from '../../engine/allow.js';
import { info } from '../../lib/stderr.js';

/** The record: a suggestion, and the pattern added for it, or `null`. */
const SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'allow-record.schema.json',
  type: 'object',
  additionalProperties: false,
  required: ['pattern', 'example', 'count', 'added'],
  properties: {
    pattern: { type: 'string', minLength: 1 },
    example: { type: 'string' },
    count: { type: 'integer', minimum: 1 },
    added: { type: ['string', 'null'], minLength: 1 },
  },
});

/** @type {import('./index.js').Op} */
export const allow = {
  args: {
    '--clear': { action: 'store_true', help: `delete ${DENIALS_FILE}` },
  },
  schema: SCHEMA,
  run: async ({ clear }, ctx) => {
    if (clear) {
      clearDenials(ctx);
      info(`deleted ${DENIALS_FILE}`);
      return [];
    }
    const suggestions = allowSuggestions(ctx);
    if (suggestions.length === 0) {
      info('no new denials');
      return [];
    }
    const lines = createInterface({ input: ctx.stdin ?? process.stdin, crlfDelay: Infinity });
    const answers = lines[Symbol.asyncIterator]();
    /** Write `question` on stderr, and give the next answer line, trimmed; `''` at the end of the input. */
    const ask = async (/** @type {string} */ question) => {
      process.stderr.write(question);
      const next = await answers.next();
      return next.done ? '' : next.value.trim();
    };
    const records = [];
    try {
      for (const { pattern, example, count } of suggestions) {
        info(`  example: ${example}`);
        info(`  suggested: ${pattern}  (${count} ${count === 1 ? 'denial' : 'denials'})`);
        const answer = await ask('  [a]dd / [m]odify / [s]kip? ');
        let added = answer === 'a' ? pattern : answer === 'm' ? await ask('  pattern: ') : '';
        const fault = answer === 'm' && added !== '' ? patternFault(added) : null;
        if (fault !== null) info(`  ${fault}`);
        added = fault === null && added !== '' ? added : null;
        info(added === null ? '  - skipped' : `  to add: ${added}`);
        records.push({ pattern, example, count, added });
      }
    } finally {
      lines.close();
    }
    const names = records.flatMap(({ added }) => added ?? []);
    if (names.length === 0) return records;
    // The `+` lines follow the write: a write that fails throws, and nothing says a pattern was added.
    const path = await addOperatorEntries(operatorDir(), 'permissions', 'allow', names);
    for (const name of names) info(`  + ${name}`);
    info(`added ${names.length} to ${path}`);
    return records;
  },
};
