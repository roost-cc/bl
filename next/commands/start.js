/**
 * start.js — the start that `bl-next` and `bl-complete` share (F-171 D4, Decision A1).
 *
 * It finds the backlog and loads the configuration once, then runs the start
 * checks and builds the step catalogue and the flow set (F-139 D5 step 6),
 * and runs the checks of the boxes. A fault stops it with an error: a
 * `ConfigurationFaults` for a configuration fault or a fault of the flow set,
 * or the error of the step that failed. Each caller prints the error in its
 * own way (`main` as D-423 says; `bl-complete` prints nothing).
 */

import { ConfigurationFaults } from '../config/check.js';
import { findBacklogRoot, operatorDir } from '../config/files.js';
import { KINDS } from '../config/kinds.js';
import { loadConfiguration } from '../config/load.js';
import { buildFlowSet, checkAgentBoxes, checkRankGraph, shopSteps, STEPS } from '../engine/flow-set.js';
import { entryArgFaults, startFaults } from './dispatch.js';
import { OPS } from './ops/index.js';

/**
 * @typedef {object} Started  what a program starts with
 * @property {string} backlogDir  the backlog's root
 * @property {import('../config/load.js').Configuration} config  the frozen configuration
 * @property {import('../engine/flow-set.js').FlowSet} flowSet  the flow set
 * @property {Readonly<Record<string, import('../engine/flow-set.js').Step>>} catalogue  the code
 *   steps and the shop's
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
  const faults = startFaults(config, ops);
  if (faults.length > 0) throw new ConfigurationFaults(faults, backlogDir);
  // The shop's steps are ordinary entries of the catalogue (F-140 D6). A
  // `steps.` name cannot clash with a code step's name.
  const catalogue = Object.freeze({ ...steps, ...shopSteps(config) });
  const flowSet = buildFlowSet(config, catalogue, backlogDir);
  // A rank box needs the rank graph (F-140 D8), and an agent box the names it gives (F-141 D5);
  // only the flow set says which boxes there are, and which entry options (F-152 D6).
  const boxFaults = [
    ...checkRankGraph({ backlogDir, config }, flowSet),
    ...checkAgentBoxes(config, flowSet),
    ...entryArgFaults(config, flowSet),
  ];
  if (boxFaults.length > 0) throw new ConfigurationFaults(boxFaults, backlogDir);
  return { backlogDir, config, flowSet, catalogue };
}
