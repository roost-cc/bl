/**
 * cleanup.js — the `cleanup` step (F-183, "`cleanup`", Decisions A3, A4 and A7;
 * children.md, "Merging a work unit"; steps.md, "The stages `bl` calls").
 *
 * It takes no `with:`. For each repo context, in order, the step:
 *
 * 1. when the worktree exists (`isWorktree`), runs the repo's `bl.cleanup` in it
 *    (`runStageOrCrash`). The step keeps no record of the commands that ran,
 *    so every repo's command must be safe to run twice (Decision A7). Then it
 *    removes the worktree from the repo's main
 *    checkout: `git worktree remove`, and `--force` when that fails (an
 *    untracked file, for example) and git still takes the directory for a
 *    worktree; when `--force` fails too, the crash gives both errors;
 * 2. deletes what a removal that failed or stopped partway left: a directory
 *    that git no longer takes for a worktree (its record or its `.git` file is
 *    gone). It deletes only what it owns: the same directory (device and
 *    inode) that this run's stopped removal left. Anything else at the path,
 *    such as what an earlier run left or a directory, a repository or a
 *    symlink that replaced the worktree, is a crash that names the path, and
 *    it stays. Then it prunes the repo's worktree records;
 * 3. removes the work unit's directory, `<worktrees>/<branch>`, when it is
 *    empty; a directory that is gone or not empty stays as it is;
 * 4. deletes the branch on `origin` when `origin` has it;
 * 5. deletes the local branch when it exists, with `-D`: the branch is merged
 *    (its tip is a parent of the pushed merge commit), but the main
 *    checkout's own branch may be behind `origin`.
 *
 * Then it commits the item's `state.json` without `bases` (`commitState`), so
 * the item has no repo contexts and later boxes snapshot no worktree.
 *
 * - `success`: its only outcome.
 * - Crashes: a failed `bl.cleanup`, which leaves that worktree, a git
 *   command that fails, a leftover directory that cannot be deleted
 *   (the message names the file and the cause), and a path that cleanup does
 *   not own (the message names it and the command that deletes it). The item stays at the box, and `bl resume` runs it
 *   again after the cause is fixed: each part skips what is already gone, so
 *   a second run is safe (Decision A3).
 */

import { lstatSync, rmdirSync, rmSync } from 'fs';
import { dirname } from 'path';
import { describeExit, git } from '../lib/child.js';
import { runStageOrCrash } from './stage.js';
import { commitState } from './state-fields.js';
import { gitIn, gitYes, isWorktree } from './worktrees.js';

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
      /** The worktree's directory, when this run's removal stopped partway and may have left it. */
      let left;
      if (isWorktree(context)) {
        await runStageOrCrash(ctx, 'bl.cleanup', 'cleanup', [context]);
        const before = lstatSync(worktree);
        const plain = git(main, ['worktree', 'remove', worktree]);
        // A plain removal can delete git's record and then fail: what it left is removed below.
        if (plain.status !== 0 && isWorktree(context)) {
          const forced = git(main, ['worktree', 'remove', '--force', worktree]);
          if (forced.status !== 0) {
            const why = `${describeExit(plain, 'git worktree remove')}; with --force: ${describeExit(forced, 'git worktree remove')}`;
            throw new Error(`${repo}: git worktree remove ${worktree}: ${why}`);
          }
        } else if (plain.status !== 0) left = before;
      }
      // A removal that failed or stopped partway can leave the directory, which git no longer takes for a worktree.
      // cleanup deletes it only when it is the same directory (device and inode) that this run's stopped removal
      // left. A removal that succeeded deleted the directory, and a record or path of an earlier run proves nothing
      // about what is at the path now, so anything else there stays.
      const now = lstatSync(worktree, { throwIfNoEntry: false });
      if (now) {
        const remove = `rm -rf ${worktree}`;
        if (left === undefined || now.dev !== left.dev || now.ino !== left.ino) {
          throw new Error(
            `${repo}: ${worktree} is not a worktree of ${main}, so cleanup does not delete it. ` +
              `If an earlier removal left it, delete it (${remove}); else move it. Then run bl resume.`,
          );
        }
        try {
          rmSync(worktree, { recursive: true, force: true });
        } catch (error) {
          const why = /** @type {Error} */ (error).message;
          throw new Error(`${repo}: remove what is left of the worktree: ${why}. Fix the cause, or run ${remove}.`);
        }
      }
      gitIn(repo, main, ['worktree', 'prune']);
      // The worktree is `<worktrees>/<branch>/<repo>` (`repoContext`): its parent is the unit's directory.
      removeIfEmpty(dirname(worktree));
      if (gitIn(repo, main, ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`]) !== '') {
        gitIn(repo, main, ['push', 'origin', '--delete', branch]);
      }
      if (gitYes(repo, main, ['rev-parse', '-q', '--verify', `refs/heads/${branch}`])) {
        gitIn(repo, main, ['branch', '-D', branch]);
      }
    }
    // A second run, after the drop, has no repo contexts and nothing to drop.
    await commitState(ctx, 'cleaned', (state) => (Object.hasOwn(state, 'bases') ? { bases: undefined } : null));
    return 'success';
  },
});
