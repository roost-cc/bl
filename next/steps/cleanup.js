/**
 * cleanup.js — the `cleanup` step (F-183, "`cleanup`", Decisions A3, A4, A7, A9 and A10;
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
 * 4. deletes the branch on `origin` when `origin` has it, with a lease on
 *    the tip that `git ls-remote` gave;
 * 5. deletes the local branch when it exists, with `git update-ref -d` on the
 *    tip that `git rev-parse` gave, and then its configuration; a branch that
 *    a worktree has checked out stays. It does not detect a branch that a
 *    worktree rebases or bisects, and it can delete that branch (Decision
 *    A9). The branch need not be merged into the main checkout's own branch:
 *    its tip is a parent of the pushed merge commit, but that branch may be
 *    behind `origin`.
 *
 * Then it looks up every repo's branches again, and commits the item's
 * `state.json` without `bases` (`commitState`), so the item has no repo
 * contexts and later boxes snapshot no worktree. A branch that another caller
 * moved after its lookup, or made again, stays, and so does `bases`.
 *
 * - `success`: its only outcome.
 * - Crashes: a failed `bl.cleanup`, which leaves that worktree, a git
 *   command that fails, a leftover directory that cannot be deleted
 *   (the message names the file and the cause), and a path that cleanup does
 *   not own (the message names it and the command that deletes it), a
 *   branch delete that its lease or its old tip refuses, a branch that a
 *   worktree has checked out, and a branch that is there again after its
 *   delete. The item stays at the box, and `bl resume` runs it
 *   again after the cause is fixed: each part skips what is already gone, so
 *   a second run is safe (Decision A3).
 */

import { lstatSync, rmdirSync, rmSync } from 'fs';
import { dirname } from 'path';
import { describeExit, git } from '../lib/child.js';
import { shellWord } from '../lib/shell-word.js';
import { runStageOrCrash } from './stage.js';
import { commitState } from './state-fields.js';
import { gitAnswer, gitIn, isWorktree } from './worktrees.js';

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

/**
 * The tip of the branch `branch` on `origin`, as `git ls-remote` gives it now in the main checkout `main` of
 * `repo`, or null when `origin` has no such branch.
 * @param {string} repo
 * @param {string} main
 * @param {string} branch
 */
function remoteTip(repo, main, branch) {
  const ref = `refs/heads/${branch}`;
  const lines = gitIn(repo, main, ['ls-remote', '--heads', 'origin', ref]).split('\n');
  return lines.find((line) => line.endsWith(`\t${ref}`))?.split('\t')[0] ?? null;
}

/** The tip of the local branch `branch` in the main checkout `main` of `repo`, or null when it has none. */
const localTip = (/** @type {string} */ repo, /** @type {string} */ main, /** @type {string} */ branch) =>
  gitAnswer(repo, main, ['rev-parse', '-q', '--verify', `refs/heads/${branch}`]);

/** @type {Step} */
export const cleanup = Object.freeze({
  outcomes: Object.freeze(/** @type {const} */ (['success'])),
  stages: Object.freeze(['bl.cleanup']),
  with: null,
  run: async (ctx) => {
    for (const context of ctx.repos) {
      const { repo, repo_path: main, worktree_path: worktree, branch } = context;
      /** The worktree's directory, when this run's removal stopped partway and may have left it. */
      let left;
      if (isWorktree(context)) {
        await runStageOrCrash(ctx, 'bl.cleanup', 'cleanup', [context]);
        // `bl.cleanup` may delete the worktree itself (Decision A10). When the directory is gone, git's removal drops
        // the record; when only its `.git` file is gone, the removal fails, and the record goes at the prune.
        const before = lstatSync(worktree, { throwIfNoEntry: false });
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
        const remove = `rm -rf ${shellWord(worktree)}`;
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
      // Each branch is deleted only while it is still at the tip that its lookup gave: a branch that another caller
      // moved after the lookup stays, and the refused delete is a crash.
      const remote = remoteTip(repo, main, branch);
      if (remote !== null) {
        gitIn(repo, main, ['push', `--force-with-lease=refs/heads/${branch}:${remote}`, 'origin', '--delete', branch]);
      }
      const local = localTip(repo, main, branch);
      if (local !== null) {
        // `git branch -D` refuses a branch that a worktree has checked out; `update-ref -d` does not check it.
        // Decision A9: this guard sees only a checkout. cleanup does not detect a branch that a worktree rebases or
        // bisects (git lists that worktree as detached), and it can delete such a branch.
        if (
          gitIn(repo, main, ['worktree', 'list', '--porcelain']).split('\n').includes(`branch refs/heads/${branch}`)
        ) {
          throw new Error(`${repo}: the branch ${branch} is checked out in a worktree of ${main}, so cleanup keeps it`);
        }
        gitIn(repo, main, ['update-ref', '-d', `refs/heads/${branch}`, local]);
      }
      // `git branch -D` deletes the branch's configuration (its upstream) too; `update-ref -d` leaves it.
      const keys = gitIn(repo, main, ['config', '--local', '--name-only', '--list']).split('\n');
      if (keys.some((key) => key.startsWith(`branch.${branch}.`))) {
        gitIn(repo, main, ['config', '--local', '--remove-section', `branch.${branch}`]);
      }
    }
    // A branch that another caller made again after its lookup keeps bases, so a run again still has its repos.
    for (const { repo, repo_path: main, branch } of ctx.repos) {
      const where =
        remoteTip(repo, main, branch) !== null ? 'origin' : localTip(repo, main, branch) !== null ? main : null;
      if (where !== null) {
        throw new Error(`${repo}: the branch ${branch} is on ${where} again after cleanup deleted it, so bases stays`);
      }
    }
    // A second run, after the drop, has no repo contexts and nothing to drop.
    await commitState(ctx, 'cleaned', (state) => (Object.hasOwn(state, 'bases') ? { bases: undefined } : null));
    return 'success';
  },
});
