/**
 * test.js — the `test` step (F-143 D6; steps.md, "The `test` step", D-88).
 *
 * `with: { scope }` names a scope that the shop chooses, such as `unit`;
 * `bl` knows no scope names. For each repo context in order, the step runs
 * each `bl.test` definition's command for the scope through `runPlugin`, in
 * the repo's worktree, with the `stageView`. `none` runs nothing.
 *
 * - `success`: every repo's command passes, or is `none`.
 * - `failure`: at the first command that fails, the step stages one
 *   `failureSummary` block in the work unit's `change.md`, writes the
 *   command's stdout to `bl`'s stderr (its stderr is there already), and
 *   stops. The note names the repo and the exit status.
 * - Crashes: a definition with no command for the scope (a configuration
 *   fault), and a test tool that is missing or cannot start (`runPlugin`).
 */

import { failureSummary } from './command-output.js';
import { runPlugin } from './plugin.js';
import { stageDefinitions, stageView } from './stage.js';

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
      for (const definition of stageDefinitions(ctx.config, repo, 'bl.test')) {
        const command = /** @type {Record<string, string>} */ (definition.test)[scope];
        if (command === undefined) {
          throw new Error(`repo '${repo}' has no bl.test command for the scope '${scope}'`);
        }
        if (command === 'none') continue;
        const ran = await runPlugin(ctx, command, stageView(ctx, repoContext), worktree_path);
        if (ran.outcome === 'success') continue;
        if (ran.stdout) process.stderr.write(ran.stdout);
        const output = `${ran.stdout}${ran.stderr}`;
        const block = failureSummary({ box: ctx.box, repo, command, code: ran.code, output });
        const unit = /** @type {string} */ (ctx.record.unit);
        ctx.stage((/** @type {import('../store/write.js').Writer} */ w) => w.change(unit, block));
        return { outcome: 'failure', note: `${repo}: the ${scope} tests exited ${ran.code}` };
      }
    }
    return 'success';
  },
});
