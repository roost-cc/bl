/**
 * validate.js — the program `bl-validate` (F-145, "The program"; D-421,
 * D-621, D-462).
 *
 * `bl-validate` checks the whole backlog, and `bl-validate <id>...` only the
 * named items and the graph entries of each. It works when the configuration
 * does not load, because it needs no view and no command line of
 * `commands.yaml`:
 *
 * 1. It runs `start()`, which loads the configuration and makes every start
 *    check. A `ConfigurationFaults` gives one record per configuration fault,
 *    and no backlog data is checked: the data checks need the item
 *    definitions.
 * 2. With no argument, it gives `backlogFindings` (`store/validate.js`), then
 *    the checks that only `bl-validate` makes: a missing `history.keep_days`
 *    (`keepDaysFault`; `bl-next` does not refuse it), and one `flow-reset`
 *    finding per item whose stored state the flow-change reset would change
 *    (`checkAgainstFlow`, D-46; F-145 Decision A5).
 * 3. With ids, it gives `itemFindings` of them.
 *
 * `--help` or `-h` prints its usage line and exits 0.
 *
 * It prints JSON Lines, one record `{ where, rule, message }` per finding
 * (`VALIDATE_RECORD_SCHEMA`), and exits 1 when there is one, else 0 with no
 * output. Any other error is one line `bl-validate: <message>` on stderr and
 * exit 1.
 */

import { ConfigurationFaults } from '../config/check.js';
import { MARKER } from '../config/files.js';
import { STEPS } from '../engine/flow-set.js';
import { checkAgainstFlow } from '../engine/run-state.js';
import { keepDaysFault } from '../lib/command-history.js';
import { STATE, checkState, faultText, jsonFile } from '../store/item-json.js';
import { backlogText } from '../store/items.js';
import { backlogFindings, itemFindings, listing } from '../store/validate.js';
import { start } from './start.js';

/** The program's name, which starts each line it prints on stderr. */
const PROG = 'bl-validate';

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
 * The record of a configuration fault: `where` its file, as
 * `ConfigurationFaults` shows it, and `message` `<path>: <message>`, or the
 * message alone for a fault of the whole file (an empty path).
 * @param {import('../config/files.js').Fault} fault
 * @returns {ValidateRecord}
 */
const configurationRecord = (fault) => ({
  where: fault.file,
  rule: fault.rule,
  message: fault.path === '' ? fault.message : `${fault.path}: ${fault.message}`,
});

/**
 * The record of a store finding: `where` its item, or its file for a fault
 * of the whole file or of an empty id, and `message` the file and the fault,
 * as `StoreCheckError` prints them.
 * @param {import('../store/write.js').Finding} finding
 * @returns {ValidateRecord}
 */
const storeRecord = (finding) => ({
  where: finding.item || finding.file,
  rule: finding.rule,
  message: `${finding.file}${faultText(finding)}`,
});

/**
 * The `flow-reset` finding of each item of a type that has a flow, whose
 * `state.json` passes its schema and names a status or a box that the
 * flow-change reset would reset (D-46). A state that fails its schema or
 * cannot be read is the item check's finding.
 * @param {import('./start.js').Started} started
 * @returns {import('../store/write.js').Finding[]}
 */
function flowResets(started) {
  return listing(started).items.flatMap((item) => {
    if (!Object.hasOwn(started.flowSet.flows, item.type)) return [];
    let text;
    try {
      text = backlogText(started, `${item.path}/${STATE}`);
    } catch {
      return [];
    }
    const state = text === null ? undefined : jsonFile(text, checkState).value;
    if (state === undefined) return [];
    const reset = checkAgainstFlow(started, item.type, /** @type {any} */ (state));
    return reset === null ? [] : [{ item: item.id, file: STATE, rule: 'flow-reset', message: reset.entry.note }];
  });
}

/**
 * The records of the whole-backlog run (step 2).
 * @param {import('./start.js').Started} started
 * @returns {ValidateRecord[]}
 */
function backlogRecords(started) {
  const unset = keepDaysFault(started.config.scope(null).history?.keep_days);
  return [
    ...[...backlogFindings(started), ...flowResets(started)].map(storeRecord),
    ...(unset === null ? [] : [{ where: MARKER, rule: 'history', message: unset }]),
  ];
}

/**
 * Print `records` as JSON Lines, and give the exit code: 1 when there is one.
 * @param {ValidateRecord[]} records
 */
function print(records) {
  process.stdout.write(records.map((record) => `${JSON.stringify(record)}\n`).join(''));
  return records.length > 0 ? 1 : 0;
}

/**
 * Run `bl-validate`.
 * @param {string[]} argv  the arguments after the program name: none, or item ids
 * @param {{ steps?: Readonly<Record<string, import('../engine/flow-set.js').Step>> }} [options]
 *   `steps` is the step catalogue, `STEPS`, to which the shop's steps are added; a test passes
 *   fixture steps
 * @returns {number} the exit code: 1 when there is a finding or an error, else 0
 */
export function validate(argv, { steps = STEPS } = {}) {
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(`usage: ${PROG} [<id>...]\n`);
    return 0;
  }
  try {
    let started;
    try {
      started = start({ steps });
    } catch (error) {
      if (error instanceof ConfigurationFaults) return print(error.faults.map(configurationRecord));
      throw error;
    }
    return print(argv.length > 0 ? itemFindings(started, argv).map(storeRecord) : backlogRecords(started));
  } catch (error) {
    process.stderr.write(`${PROG}: ${/** @type {Error} */ (error).message}\n`);
    return 1;
  }
}
