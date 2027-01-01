/**
 * start.js — the start that `bl-next` and `bl-complete` share.
 *
 * It finds the backlog and loads the configuration once, then runs the start
 * checks with the faults of the graph configuration (`graphFaults`), and
 * builds the step catalogue and the flow set, and runs the checks of the
 * boxes. A fault stops it with an error: a
 * `ConfigurationFaults` for a configuration fault or a fault of the flow set,
 * or the error of the step that failed. Each caller prints the error in its
 * own way (`main` as `startProcess` says; `bl-complete` prints nothing).
 * What it gives has `current`, which makes the whole start again, with every
 * check, after a file that the start reads has changed (`renewer`): the store
 * write and the flow runner use it, so they never judge an item by a
 * definition that a newer start would refuse or that the backlog no longer holds.
 *
 * `startProcess` is the start of a program that does work: `bl-next` (`main`)
 * and `bl-child` (`childFlow`). It ends the program on SIGINT and SIGTERM
 * (`exitOnSignal`), runs `start`, prints a fault, and runs the work inside
 * the command history recorder (`withRecorder`) with `history.keep_days` from
 * the top-level scope and the store's check of a history line
 * (`historyLineFaults`).
 */

import { readdirSync, statSync } from 'fs';
import { join } from 'path';
import { withRecorder } from '../lib/command-history.js';
import { exitOnSignal } from '../lib/signal-exit.js';
import { attribute, ConfigurationFaults } from '../config/check.js';
import { findBacklogRoot, MARKER, operatorDir } from '../config/files.js';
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
 *   write checks (`taskListSections`)
 * @property {() => Started|null} current  the start again from the files as they are now, or null
 *   when they have not changed (`renewer`)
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
  return startAt(findBacklogRoot(), { ops, steps });
}

/**
 * `start` in the backlog `backlogDir`, with the operator's configuration in `operator`.
 * @param {string} backlogDir
 * @param {{ ops?: Readonly<Record<string, import('./ops/index.js').Op>>,
 *   steps?: Readonly<Record<string, import('../engine/flow-set.js').Step>>, operator?: string }} [options]
 * @returns {Started}
 * @throws {ConfigurationFaults} on a fault of the configuration or of the flow set
 */
export function startAt(backlogDir, { ops = OPS, steps = STEPS, operator = operatorDir() } = {}) {
  // Before the load, so a file that changes during the load counts as changed.
  const current = renewer(backlogDir, operator, () => startAt(backlogDir, { ops, steps, operator }));
  const config = loadConfiguration({ backlogDir, operatorDir: operator, kinds: KINDS });
  // A fault of the graph configuration stops the start, not only the first graph read.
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
  // The shop's steps are ordinary entries of the catalogue. A
  // `steps.` name cannot clash with a code step's name.
  const catalogue = Object.freeze({ ...steps, ...shopSteps(config) });
  const flowSet = buildFlowSet(config, catalogue, backlogDir);
  const taskLists = taskListSections(flowSet);
  // A rank box needs the rank graph, and an agent box the names it gives;
  // only the flow set says which boxes there are, and which entry options.
  // A run_children box needs an entry and a status of its child type, and a set_status box the
  // boxes, types and statuses that it names. A gated.<class> alert key
  // needs a gate entry of that class, and each language file the texts of the notify boxes.
  // A test box needs its scope in each repo.test definition.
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
  return { backlogDir, config, flowSet, catalogue, taskLists, current };
}

/**
 * A stamp of the files that the start reads: the path, inode, size and change times of
 * `backlog.yaml`, of each file and directory under the backlog's `config/` and under the
 * operator's directory `operator`. A pull or an edit of one of them gives another stamp.
 * @param {string} backlogDir
 * @param {string} operator
 * @returns {string}
 */
function configStamp(backlogDir, operator) {
  /** @type {string[]} */
  const parts = [];
  const walk = (/** @type {string} */ path) => {
    const stat = statSync(path, { throwIfNoEntry: false });
    if (stat === undefined) return;
    parts.push(`${path} ${stat.ino} ${stat.size} ${stat.mtimeMs} ${stat.ctimeMs}`);
    if (stat.isDirectory()) for (const name of readdirSync(path).sort()) walk(join(path, name));
  };
  for (const path of [join(backlogDir, MARKER), join(backlogDir, 'config'), operator]) walk(path);
  return parts.join('\n');
}

/**
 * The last line of the error of a start that `renewer` made again and that failed. The process
 * started on another configuration, so the fault can be a key or a name that a newer bl wrote and
 * the code of this process does not know: a new process of the installed bl then reads it.
 */
const CHANGED =
  'The configuration changed while this process ran. If a newer bl wrote it, run the command again; ' +
  'bl resume <id> continues a flow that crashed.';

/**
 * The last line of the error of a scan of the files that failed. The scan did not finish, so it
 * does not say whether the files changed: the cause can also be the process, for example one that
 * has no file descriptor left.
 */
const UNREAD =
  'This process could not scan the configuration files for a change. When they can be read, run the ' +
  'command again; bl resume <id> continues a flow that crashed.';

/**
 * `run()`, or its error with `line` as the last line of the message.
 * @template T
 * @param {string} line
 * @param {() => T} run
 * @returns {T}
 */
function withLastLine(line, run) {
  try {
    return run();
  } catch (error) {
    /** @type {Error} */ (error).message += `\n${line}`;
    throw error;
  }
}

/**
 * The `current` of a start: what `start` gives from the files as they are now, made by `again`
 * with every check of the start, or null when no file that the start reads has changed since the
 * call to `renewer` (`configStamp`). A process that runs or waits long, such as a flow, calls it
 * so that its checks and its store writes judge an item by the item definitions of today; a
 * definition that the start refuses throws its `ConfigurationFaults`. A start made again that
 * fails throws its own error, with `CHANGED` as the last line of the message; a scan of the files
 * that fails throws its own error with `UNREAD`. It makes the start again once for each new stamp.
 * @param {string} backlogDir
 * @param {string} operator  the operator's configuration directory
 * @param {() => Started} again
 * @returns {() => Started|null}
 */
export function renewer(backlogDir, operator, again) {
  const stamp = configStamp(backlogDir, operator);
  /** @type {{ stamp: string, started: Started }|null} */
  let renewed = null;
  return () => {
    const now = withLastLine(UNREAD, () => configStamp(backlogDir, operator));
    if (now === stamp) return null;
    if (renewed?.stamp !== now) renewed = { stamp: now, started: withLastLine(CHANGED, again) };
    return renewed.started;
  };
}

/**
 * Start the program `prog` and run `work` with what it starts with, inside
 * the command history recorder. A fault of `start` prints one line per
 * configuration fault and a line that names `bl-validate`, or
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
