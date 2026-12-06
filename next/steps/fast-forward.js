/**
 * fast-forward.js — the `fast_forward` step (F-184 D5, Decision A3;
 * children.md, "Branches for children", D-58).
 *
 * It takes no `with:`, and runs on a child after its `join` and its test: it
 * moves the parent's branch to the child's tested tip, as the last part of
 * the merge-queue join. For each repo context of the child, in order, the
 * step:
 *
 * 1. takes B, the base tip that `join` recorded in `joined`, and T, the
 *    `HEAD` of the child's worktree; a repo with no `joined` entry is a crash;
 * 2. holds the prepare lock of the parent's branch in the repo
 *    (`prepareWorktreeOnce`), the one lock on a branch, so no other child
 *    moves the branch between the check and the move;
 * 3. takes P, the parent's local branch tip. When P is T, the repo has
 *    already moved. When P is not B, another child moved the branch after
 *    this child's `join`: the step gives `failure`, and the flow joins again;
 * 4. else runs `git merge --ff-only T` in the parent's worktree, which moves
 *    the branch, the index and the files together.
 *
 * It commits nothing to the backlog.
 *
 * - `success`: every repo moved or had already moved.
 * - `failure`: the parent's branch moved since `join`; the note is
 *   `<repo>: <parent's branch> moved`. A repo before it may have moved.
 * - Crashes: an item that is no child; a repo with no `joined` entry; a
 *   parent's worktree whose `HEAD` is not the parent's branch; a merge that
 *   git refuses, for example over a change in the parent's worktree.
 */

import { describeExit, git } from '../lib/child.js';
import { prepareWorktreeOnce } from '../lib/worktree.js';
import { readState } from '../store/item-json.js';
import { branchOf, existingItem } from '../store/items.js';
import { gitAnswer, gitIn, parentUnit, repoContext } from './worktrees.js';

/** @typedef {import('./index.js').Step} Step */

/** @type {Step} */
export const fast_forward = Object.freeze({
  outcomes: Object.freeze(/** @type {const} */ (['success', 'failure'])),
  with: null,
  run: async (ctx) => {
    const parent = parentUnit(ctx);
    if (parent === null) throw new Error(`fast_forward moves a parent's branch, and ${ctx.id} has no parent`);
    const parentItem = existingItem(ctx, parent);
    const branch = branchOf(parentItem);
    const { bases = {} } = /** @type {{ bases?: Record<string, string> }} */ (readState(ctx, parentItem));
    const { joined = {} } = /** @type {{ joined?: Record<string, string> }} */ (
      readState(ctx, existingItem(ctx, ctx.id))
    );
    for (const { repo, repo_path, worktree_path } of ctx.repos) {
      if (!Object.hasOwn(joined, repo)) throw new Error(`${repo}: no joined base tip; fast_forward runs after join`);
      const tip = gitIn(repo, worktree_path, ['rev-parse', 'HEAD']);
      const moved = await prepareWorktreeOnce(repo_path, branch, async () => {
        const head = gitIn(repo, repo_path, ['rev-parse', '--verify', `refs/heads/${branch}`]);
        if (head === tip) return true;
        if (head !== joined[repo]) return false;
        const { worktree_path: cwd } = repoContext(ctx, repo, branch, bases[repo]);
        const checkedOut = gitAnswer(repo, cwd, ['symbolic-ref', '-q', 'HEAD']);
        if (checkedOut !== `refs/heads/${branch}`) {
          throw new Error(`${repo}: the parent's worktree ${cwd} is not on ${branch}, so fast_forward cannot move it`);
        }
        const args = ['merge', '--ff-only', tip];
        const merged = git(cwd, args);
        if (merged.error || merged.status !== 0) {
          throw new Error(`${repo}: git ${args.join(' ')} in ${cwd}: ${describeExit(merged, 'git merge')}`);
        }
        return true;
      });
      if (!moved) return { outcome: 'failure', note: `${repo}: ${branch} moved` };
    }
    return 'success';
  },
});
