/**
 * main.js — the command line of `bl-migrate` (F-146 D1, S-2091), carried
 * from `src/migration-script.js`:
 *
 *   bl-migrate [--dry-run | --finish] [--backlog <dir>]
 *
 * It runs the steps of `steps.js` on the backlog at `<dir>` (default: the
 * current directory) in one commit (`txn.js` `applyMigration`), or with
 * `--dry-run` prints what they would change and changes nothing. With
 * `--finish` it only makes the steps' writes outside the backlog again
 * (`finishSteps`, each step's `afterCommit`), for a migration whose commit landed but whose writes did
 * not. It gives the exit code: 0 (done, or nothing to do), 1 (refused, or a
 * step, the commit or a write outside the backlog failed) or 2 (bad
 * arguments).
 */

import { resolve } from 'path';
import { parseArgs } from 'util';
import { exitOnSignal } from '../lib/signal-exit.js';
import { STEPS } from './steps.js';
import { applyMigration, finishSteps } from './txn.js';

export const USAGE = 'Usage: bl-migrate [--dry-run | --finish] [--backlog <dir>]';

/** The message of the migration's commit. */
export const MESSAGE = 'chore: bl-migrate converts the backlog to the new store (F-146)';

/**
 * The entry point of `bin/bl-migrate`: SIGINT and SIGTERM end the process
 * through `process.exit` (`exitOnSignal`), after the restore of `txn.js`.
 * @returns {Promise<number>} the exit code
 */
export async function main() {
  exitOnSignal();
  return migrate(process.argv.slice(2));
}

/**
 * @param {string[]} argv  the arguments after the program name
 * @param {{ steps?: readonly import('./txn.js').MigrationStep[] }} [opts]  `steps`: the test seam
 * @returns {Promise<number>} the exit code
 */
export async function migrate(argv, { steps = STEPS } = {}) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        'dry-run': { type: 'boolean', default: false },
        finish: { type: 'boolean', default: false },
        backlog: { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    }));
  } catch (e) {
    console.error(`${/** @type {Error} */ (e).message}\n${USAGE}`);
    return 2;
  }
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const dryRun = values['dry-run'];
  const root = resolve(values.backlog ?? '.');
  if (dryRun && values.finish) {
    console.error(`--dry-run and --finish do not go together\n${USAGE}`);
    return 2;
  }
  if (values.finish) return unfinishedCode(root, await finishSteps(root, steps));
  let result;
  try {
    result = await applyMigration(root, { steps, message: MESSAGE, dryRun });
  } catch (e) {
    console.error(/** @type {Error} */ (e).message);
    return 1;
  }
  if (dryRun) {
    console.log(result.changes.length === 0 ? 'nothing to migrate' : result.changes.join('\n'));
  } else if (result.commit === null) {
    console.log('nothing to migrate');
  } else {
    console.log(`committed ${result.commit.slice(0, 7)}: ${MESSAGE}`);
  }
  return unfinishedCode(root, result.unfinished);
}

/**
 * Print each write outside the backlog that failed, with how to finish it,
 * and give the exit code: 0 when none failed, else 1.
 * @param {string} root
 * @param {string[]} unfinished  `finishSteps`
 * @returns {number}
 */
function unfinishedCode(root, unfinished) {
  if (unfinished.length === 0) return 0;
  for (const line of unfinished) console.error(`not finished: ${line}`);
  console.error(`fix the cause, then run bl-migrate --finish --backlog "${root}"`);
  return 1;
}
