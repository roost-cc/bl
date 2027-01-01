/**
 * The key part of configuration faults for a test: the file, the path and the rule.
 *
 * A fault line is `<file>: <path>: <rule>: <message>` (`lineOf` in `config/check.js`). For most
 * faults the message is the schema library's text, which no caller depends on, so a test compares
 * the first three parts. A test that checks a fact of bl's own message reads it from the fault.
 */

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
