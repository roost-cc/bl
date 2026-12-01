/**
 * allow.js — the engine side of the `allow` op (F-157 D4, Decision A1): the
 * suggestions of the denial log, `DENIALS_FILE`, and its removal. An op in
 * `commands/` reaches the adapters' `suggest` only through this module and
 * `steps/permissions.js`.
 */

import { existsSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { warn } from '../lib/stderr.js';
import { DENIALS_FILE, grantedPatterns, patternFault, suggestedPattern, twoWordGroups } from '../steps/permissions.js';

/** @typedef {import('../config/load.js').Configuration} Configuration */

// The op names the log in its help and its messages, and checks the patterns the operator types;
// it reaches `steps/` only through this module.
export { DENIALS_FILE, patternFault };

/**
 * @typedef {object} Suggestion  one pattern for the operator to add
 * @property {string} pattern  the CLI-neutral pattern
 * @property {string} example  the command or file path of its first denial, or `''`
 * @property {number} count  how many denials of the log give it
 */

/**
 * The suggestions of the denial log: one per pattern, in the order of its
 * first denial. Each line's pattern comes from the adapter of its profile
 * (`suggestedPattern`). A pattern that the `allow` or `deny` set already
 * holds is left out. A line that does not parse, or whose profile is not in
 * `config/agents.yaml` or cannot suggest, is skipped with one warning line.
 * With no log, there is none.
 * @param {{ config: Configuration, backlogDir: string }} ctx
 * @returns {Suggestion[]}
 */
export function allowSuggestions(ctx) {
  const path = join(ctx.backlogDir, DENIALS_FILE);
  if (!existsSync(path)) return [];
  const granted = grantedPatterns(ctx);
  const groups = twoWordGroups(ctx);
  /** @type {Map<string, Suggestion>} */
  const found = new Map();
  readFileSync(path, 'utf8')
    .split('\n')
    .forEach((text, index) => {
      if (text.trim() === '') return;
      let line;
      let pattern;
      try {
        line = JSON.parse(text);
        pattern = suggestedPattern(ctx, line ?? {}, groups);
      } catch (error) {
        warn(`${DENIALS_FILE} line ${index + 1} is skipped: ${/** @type {Error} */ (error).message}`);
        return;
      }
      if (granted.has(pattern)) return;
      const known = found.get(pattern);
      if (known !== undefined) {
        known.count += 1;
        return;
      }
      found.set(pattern, { pattern, example: String(line.input?.command ?? line.input?.file_path ?? ''), count: 1 });
    });
  return [...found.values()];
}

/**
 * Delete the denial log, `DENIALS_FILE` under the backlog root. A missing log
 * is no error.
 * @param {{ backlogDir: string }} ctx
 */
export function clearDenials(ctx) {
  rmSync(join(ctx.backlogDir, DENIALS_FILE), { force: true });
}
