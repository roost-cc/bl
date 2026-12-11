/**
 * test.js — the `test` step (F-143 D6; steps.md, "The `test` step", D-88).
 *
 * `with: { scope }` names a scope that the shop chooses, such as `unit`;
 * `bl` knows no scope names. For each repo context in order, the step runs
 * each `repo.test` definition's command for the scope through `runPlugin`, in
 * the repo's worktree, with the `stageView`. `none` runs nothing.
 *
 * - `success`: every repo's command passes, or is `none`.
 * - `failure`: at the first command that fails, the step stages one
 *   `failureSummary` block in the work unit's `change.md`, writes the
 *   command's stdout to `bl`'s stderr (its stderr is there already), and
 *   stops. The note names the repo and the exit status.
 * - Crashes: a definition with no command for the scope (a configuration
 *   fault, which `testScopeFaults` refuses at start), and a test tool that is
 *   missing or cannot start (`runPlugin`).
 */

import { attribute } from '../config/check.js';
import { pointerToken } from '../config/files.js';
import { repoNames } from '../config/load.js';
import { runPlugin } from './plugin.js';
import { namedStageDefinitions, stageFailureSummary, stageView } from './stage.js';

/**
 * The problem of the `repo.test` definition `name` when it declares no command for `scope`, or
 * `null` (D-88): the one rule of the step and of `testScopeFaults`.
 * @param {string} name
 * @param {Record<string, unknown>} definition
 * @param {string} scope
 * @returns {string|null}
 */
const scopeProblem = (name, definition, scope) =>
  Object.hasOwn(/** @type {object} */ (definition.test), scope)
    ? null
    : `stage 'repo.test' has no command for the scope '${scope}' in '${name}'`;

/** @typedef {import('./index.js').Step} Step */

/** @type {Step} */
export const test = Object.freeze({
  outcomes: Object.freeze(/** @type {const} */ (['success', 'failure'])),
  with: {
    type: 'object',
    properties: { scope: { type: 'string', minLength: 1 } },
    required: ['scope'],
    additionalProperties: false,
  },
  run: async (ctx, /** @type {{ scope: string }} */ { scope }) => {
    for (const repoContext of ctx.repos) {
      const { repo, worktree_path } = repoContext;
      for (const { name, definition } of namedStageDefinitions(ctx.config, repo, 'repo.test')) {
        const problem = scopeProblem(name, definition, scope);
        if (problem !== null) throw new Error(`repo '${repo}' ${problem}`);
        const command = /** @type {Record<string, string>} */ (definition.test)[scope];
        if (command === 'none') continue;
        const ran = await runPlugin(ctx, command, stageView(ctx, repoContext), worktree_path);
        if (ran.outcome === 'success') continue;
        stageFailureSummary(ctx, repo, command, ran);
        return { outcome: 'failure', note: `${repo}: the ${scope} tests exited ${ran.code}` };
      }
    }
    return 'success';
  },
});

/**
 * The start faults of the scopes (D-88): one for each scope that a `test` box of `flowSet` uses
 * and a `repo.test` definition of a repo does not declare, at the definition's file and path, once.
 * `start.js` calls it after `buildFlowSet`, when `stageFaults` found none.
 * @param {import('../config/load.js').Configuration} config
 * @param {import('../engine/flow-set.js').FlowSet} flowSet
 * @returns {import('../config/files.js').Fault[]}
 */
export function testScopeFaults(config, flowSet) {
  /** @type {Set<string>} */
  const scopes = new Set();
  for (const flow of Object.values(flowSet.flows)) {
    for (const node of Object.values(flow.nodes)) {
      if (node.step === 'test') scopes.add(/** @type {{ scope: string }} */ (node.with).scope);
    }
  }
  /** @type {Map<string, import('../config/files.js').Fault>} */
  const faults = new Map();
  for (const repo of repoNames(config)) {
    const layers = /** @type {import('../config/layers.js').Layer[]} */ (config.layers('backlog', repo));
    for (const { name, definition } of namedStageDefinitions(config, repo, 'repo.test')) {
      for (const scope of scopes) {
        const message = scopeProblem(name, definition, scope);
        if (message === null) continue;
        const at = attribute(`/plugin_registry/stages/${pointerToken(name)}/test/${pointerToken(scope)}`, layers);
        faults.set(`${at.file}\0${at.path}\0${message}`, { ...at, rule: 'test', message });
      }
    }
  }
  return [...faults.values()];
}
