/**
 * start.js — the start that `bl-next` and `bl-complete` share (F-171 D4, Decision A1).
 *
 * It finds the backlog and loads the configuration once, then runs the start
 * checks with the faults of the graph configuration (`graphFaults`), and
 * builds the step catalogue and the flow set (F-139 D5 step 6), and runs the
 * checks of the boxes. A fault stops it with an error: a
 * `ConfigurationFaults` for a configuration fault or a fault of the flow set,
 * or the error of the step that failed. Each caller prints the error in its
 * own way (`main` as D-423 says; `bl-complete` prints nothing).
 *
 * `startProcess` is the start of a program that does work: `bl-next` (`main`)
 * and `bl-child` (`childFlow`, F-184 D1). It ends the program on SIGINT and
 * SIGTERM (`exitOnSignal`), runs `start`, prints a fault as D-423 says, and
 * runs the work inside the command history recorder (`withRecorder`, F-175
 * D4) with `history.keep_days` from the top-level scope and the store's check
 * of a history line (`historyLineFaults`).
 */

import { withRecorder } from '../lib/command-history.js';
import { exitOnSignal } from '../lib/signal-exit.js';
import { attribute, ConfigurationFaults } from '../config/check.js';
import { findBacklogRoot, operatorDir } from '../config/files.js';
import { KINDS } from '../config/kinds.js';
import { loadConfiguration } from '../config/load.js';
import {
  alertFaults,
  buildFlowSet,
  checkAgentBoxes,
  checkRankGraph,
  shopSteps,
  STEPS,
  taskListSections,
  testScopeFaults,
} from '../engine/flow-set.js';
import { runChildrenFaults } from '../engine/run-children.js';
import { setStatusFaults } from '../engine/set-status.js';
import { graphFaults } from '../store/graphs.js';
import { historyLineFaults } from '../store/history.js';
import { entryArgFaults, startFaults } from './dispatch.js';
import { OPS } from './ops/index.js';

/**
 * @typedef {object} Started  what a program starts with
 * @property {string} backlogDir  the backlog's root
 * @property {import('../config/load.js').Configuration} config  the frozen configuration
 * @property {import('../engine/flow-set.js').FlowSet} flowSet  the flow set
 * @property {Readonly<Record<string, import('../engine/flow-set.js').Step>>} catalogue  the code
 *   steps and the shop's
 * @property {Record<string, string[]>} taskLists  each type's task-list sections, which the store
 *   write checks (`taskListSections`, F-144 Decision A1)
 */

/**
 * Find the backlog, load its configuration and build the flow set.
 * @param {{ ops?: Readonly<Record<string, import('./ops/index.js').Op>>, steps?: Readonly<Record<string, import('../engine/flow-set.js').Step>> }} [options]
 *   `ops` is the op registry, `OPS`, and `steps` the step catalogue, `STEPS`,
 *   to which the shop's steps are added; a test passes fixture ops and steps
 * @returns {Started}
 * @throws {ConfigurationFaults} on a fault of the configuration or of the flow set
 */
export function start({ ops = OPS, steps = STEPS } = {}) {
  const backlogDir = findBacklogRoot();
  const config = loadConfiguration({ backlogDir, operatorDir: operatorDir(), kinds: KINDS });
  // A fault of the graph configuration stops the start, not only the first graph read (F-148 D1).
  const graphLayers = config.layers('backlog');
  const faults = [
    ...startFaults(config, ops),
    ...graphFaults({ backlogDir, config }).map((message) => ({
      ...attribute('/graphs', graphLayers),
      rule: 'graphs',
      message,
    })),
  ];
  if (faults.length > 0) throw new ConfigurationFaults(faults, backlogDir);
  // The shop's steps are ordinary entries of the catalogue (F-140 D6). A
  // `steps.` name cannot clash with a code step's name.
  const catalogue = Object.freeze({ ...steps, ...shopSteps(config) });
  const flowSet = buildFlowSet(config, catalogue, backlogDir);
  const taskLists = taskListSections(flowSet);
  // A rank box needs the rank graph (F-140 D8), and an agent box the names it gives (F-141 D5);
  // only the flow set says which boxes there are, and which entry options (F-152 D6).
  // A run_children box needs an entry and a status of its child type (F-184), and a set_status box the
  // boxes, types and statuses that it names (S-2134). A gated.<class> alert key
  // needs a gate entry of that class, and each language file the texts of the notify boxes (D-97, D-472).
  // A test box needs its scope in each repo.test definition (D-88).
  const boxFaults = [
    ...alertFaults(config, flowSet),
    ...checkRankGraph({ backlogDir, config, taskLists }, flowSet),
    ...runChildrenFaults({ backlogDir, config, taskLists }, flowSet),
    ...setStatusFaults({ backlogDir, config, taskLists }, flowSet),
    ...checkAgentBoxes(config, flowSet),
    ...testScopeFaults(config, flowSet),
    ...entryArgFaults(config, flowSet),
  ];
  if (boxFaults.length > 0) throw new ConfigurationFaults(boxFaults, backlogDir);
  return { backlogDir, config, flowSet, catalogue, taskLists };
}

/**
 * Start the program `prog` and run `work` with what it starts with, inside
 * the command history recorder. A fault of `start` prints one line per
 * configuration fault and a line that names `bl-validate` (D-423), or
 * `<prog>: <message>`, and gives 1; `work` does not run.
 * @param {{ prog: string, bl: string[], ops?: Readonly<Record<string, import('./ops/index.js').Op>>,
 *   steps?: Readonly<Record<string, import('../engine/flow-set.js').Step>> }} options
 *   `bl` is the program's argv, as each line of the command history names it; `ops` and `steps`
 *   as `start` takes them
 * @param {(started: Started) => Promise<number>} work  gives the exit code
 * @returns {Promise<number>} the exit code
 */
export async function startProcess({ prog, bl, ops = OPS, steps = STEPS }, work) {
  // Ctrl+C and SIGTERM end the program with 130 and 143 through `process.exit`,
  // so its `exit` listeners run (signal-exit.js).
  exitOnSignal();
  let started;
  try {
    started = start({ ops, steps });
  } catch (error) {
    process.stderr.write(
      error instanceof ConfigurationFaults
        ? `${error.message}\n${prog}: the configuration does not load; bl-validate checks it\n`
        : `${prog}: ${error.message}\n`,
    );
    return 1;
  }
  const recorder = {
    backlogDir: started.backlogDir,
    keepDays: started.config.scope(null).history?.keep_days,
    bl,
    check: historyLineFaults,
  };
  return withRecorder(recorder, () => work(started));
}
