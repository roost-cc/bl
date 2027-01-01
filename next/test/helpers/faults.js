/**
 * The key part of configuration faults for a test: the file, the path and the rule.
 *
 * A fault line is `<file>: <path>: <rule>: <message>` (`lineOf` in `config/check.js`). For most
 * faults the message is the schema library's text, which no caller depends on, so a test compares
 * the first three parts. A test that checks a fact of bl's own message reads it from the fault.
 */

import assert from 'node:assert/strict';
import { ConfigurationFaults } from '../../config/check.js';

/** @typedef {import('../../config/check.js').Fault} Fault */

/**
 * Faults as `ConfigurationFaults` reports them: sorted, each once, with the file shown relative to
 * the backlog or to `~`. No fault gives an empty list.
 * @param {Fault[]} faults  their files absolute
 * @param {string} backlogDir
 * @returns {Fault[]}
 */
export const shownFaults = (faults, backlogDir) =>
  faults.length === 0 ? [] : new ConfigurationFaults(faults, backlogDir).faults;

/**
 * Each fault as `<file>: <path>: <rule>`, with the file as `ConfigurationFaults` shows it.
 * @param {readonly Fault[]} faults  the `faults` of a `ConfigurationFaults`, or of `shownFaults`
 * @returns {string[]}
 */
export const faultFacts = (faults) => faults.map(({ file, path, rule }) => `${file}: ${path}: ${rule}`);

/**
 * Asserts the faults, in order: each is `<file>: <path>: <rule>`, and its message holds each name
 * that follows, the facts of bl's own message that the operator acts on.
 * @param {readonly Fault[]} faults
 * @param {readonly (readonly string[])[]} expected  per fault: `<file>: <path>: <rule>`, then names
 * @param {string} [what]  the case, for the assertion messages
 */
export function assertFaults(faults, expected, what) {
  assert.deepEqual(
    faultFacts(faults),
    expected.map(([fact]) => fact),
    what,
  );
  faults.forEach(({ message }, i) => {
    for (const name of expected[i].slice(1)) assert.ok(message.includes(name), `${what ?? ''} ${message}`);
  });
}
