/**
 * cleanup.js — the `cleanup` step (F-183, "`cleanup`", Decisions A3 and A4;
 * children.md, "Merging a work unit"; steps.md, "The stages `bl` calls").
 *
 * It takes no `with:`. For each repo context, in order, the step:
 *
 * 1. when the worktree exists, commits the repo in `cleaned` in the item's
 *    `state.json` (`commitState`) and then runs the repo's `bl.cleanup` in it
 *    (`runStageOrCrash`), unless `cleaned` has the repo already: the
 *    command can change files outside the worktree, so a second run must not
 *    run it again. When the command fails, the step takes the repo out of
 *    `cleaned` again before it crashes, so a run again after the fix runs the
 *    command (Decision A3). Then it removes the worktree from the repo's main
 *    checkout: `git worktree remove`, and `--force` when that fails (an
 *    untracked file, for example);
 * 2. prunes the repo's worktree records;
 * 3. removes the work unit's directory, `<worktrees>/<branch>`, when it is
 *    empty; a directory that is gone or not empty stays as it is;
 * 4. deletes the branch on `origin` when `origin` has it;
 * 5. deletes the local branch when it exists, with `-D`: the branch is merged
 *    (its tip is a parent of the pushed merge commit), but the main
 *    checkout's own branch may be behind `origin`.
 *
 * Then it commits the item's `state.json` without `bases` and `cleaned` (`commitState`), so
 * the item has no repo contexts and later boxes snapshot no worktree.
 *
 * - `success`: its only outcome.
 * - Crashes: a failed `bl.cleanup`, which leaves that worktree, and a git
 *   command that fails. The item stays at the box, and `bl resume` runs it
 *   again after the cause is fixed: each part skips what is already gone, so
 *   a second run is safe (Decision A3).
 */

import { existsSync, rmdirSync } from 'fs';
import { dirname } from 'path';
import { git } from '../lib/child.js';
import { readState } from '../store/item-json.js';
import { existingItem } from '../store/items.js';
import { runStageOrCrash } from './stage.js';
import { commitState } from './state-fields.js';
import { gitIn } from './worktrees.js';

/** @typedef {import('./index.js').Step} Step */

/**
 * Remove the directory `dir` when it is empty; one that is gone or not empty stays.
 * @param {string} dir
 */
function removeIfEmpty(dir) {
  try {
    rmdirSync(dir);
  } catch (error) {
    const { code } = /** @type {NodeJS.ErrnoException} */ (error);
    if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') throw error;
  }
}

/** @type {Step} */
export const cleanup = Object.freeze({
  outcomes: Object.freeze(/** @type {const} */ (['success'])),
  with: null,
  run: async (ctx) => {
    for (const context of ctx.repos) {
      const { repo, repo_path: main, worktree_path: worktree, branch } = context;
      if (existsSync(worktree)) {
        const { cleaned = [] } = /** @type {{ cleaned?: string[] }} */ (readState(ctx, existingItem(ctx, ctx.id)));
        if (!cleaned.includes(repo)) {
          // The mark comes before the command, so no later failure, a failed state commit included, runs it again.
          await commitState(ctx, `bl.cleanup ${repo}`, (state) => ({ cleaned: [...(state.cleaned ?? []), repo] }));
          try {
            await runStageOrCrash(ctx, 'bl.cleanup', 'cleanup', [context]);
          } catch (error) {
            // A command that failed runs again after the cause is fixed (Decision A3).
            await commitState(ctx, `bl.cleanup ${repo} failed`, (state) => ({
              cleaned: (state.cleaned ?? []).filter((/** @type {string} */ r) => r !== repo),
            }));
            throw error;
          }
        }
        if (git(main, ['worktree', 'remove', worktree]).status !== 0) {
          gitIn(repo, main, ['worktree', 'remove', '--force', worktree]);
        }
      }
      gitIn(repo, main, ['worktree', 'prune']);
      // The worktree is `<worktrees>/<branch>/<repo>` (`repoContext`): its parent is the unit's directory.
      removeIfEmpty(dirname(worktree));
      if (gitIn(repo, main, ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`]) !== '') {
        gitIn(repo, main, ['push', 'origin', '--delete', branch]);
      }
      if (git(main, ['rev-parse', '-q', '--verify', `refs/heads/${branch}`]).status === 0) {
        gitIn(repo, main, ['branch', '-D', branch]);
      }
    }
    // A second run, after the drop, has no repo contexts and nothing to drop.
    await commitState(ctx, 'cleaned', (state) =>
      Object.hasOwn(state, 'bases') || Object.hasOwn(state, 'cleaned')
        ? { bases: undefined, cleaned: undefined }
        : null,
    );
    return 'success';
  },
});
