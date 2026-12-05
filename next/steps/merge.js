/**
 * merge.js — the `merge` step (F-183, "`merge`", Decision A2; children.md,
 * "Merging a work unit", D-60).
 *
 * It takes no `with:`. The flow is the proof of the test: `test_merge`
 * success goes straight to `merge`, so the branch tip T is the tested tip.
 * For each repo context, in order, the step:
 *
 * 1. takes B, the base tip that `join` recorded in `joined`, and T, the
 *    worktree's `HEAD`; a repo with no `joined` entry is a crash;
 * 2. skips the repo when T equals B: it has nothing to merge, and an earlier
 *    `merged` entry stays (an earlier pass of `merge_unit` pushed it);
 * 3. crashes when T does not contain B: something changed the branch outside
 *    the flow;
 * 4. makes the merge commit M from T's tree with the parents B and T
 *    (`git commit-tree`), so M's tree is the tested tree and the worktree
 *    does not change;
 * 5. pushes M to the base on `origin` only while the base there is B
 *    (`--force-with-lease`): a fast-forward check alone lets a push through
 *    when the base was deleted or rolled back. When git takes the push, the step
 *    commits `merged[repo] = M` in the item's `state.json` at once
 *    (`commitState`), for `release`, and adds M to the invocation's commits.
 *    When git refuses it, the step reads the base on `origin`. A tip whose
 *    parents are B and T and whose tree is T's tree is this unit's merge
 *    commit, pushed by an earlier run whose `merged` commit failed, or taken
 *    by `origin` while git reported a failure: the step commits it in
 *    `merged` as above. Any other tip than B means that the base moved, and
 *    gives `failure`.
 *
 * - `success`: every repo was pushed or skipped.
 * - `failure`: a base moved, was deleted or was rolled back since `join`; the
 *   note is `<repo>: <base> moved`.
 *   The flow goes back to `join`.
 * - Crashes: a repo with no `joined` entry, a branch tip that does not
 *   contain B, and a push that git refuses while the base is still B (a
 *   pre-push hook, for example), with git's stderr.
 */

import { describeExit, git, gitTry } from '../lib/child.js';
import { readState } from '../store/item-json.js';
import { existingItem } from '../store/items.js';
import { commitState } from './state-fields.js';
import { gitIn } from './worktrees.js';

/** @typedef {import('./index.js').Step} Step */

/** @type {Step} */
export const merge = Object.freeze({
  outcomes: Object.freeze(/** @type {const} */ (['success', 'failure'])),
  with: null,
  run: async (ctx) => {
    const { joined = {} } = /** @type {{ joined?: Record<string, string> }} */ (
      readState(ctx, existingItem(ctx, ctx.id))
    );
    for (const { repo, worktree_path: cwd, branch, base } of ctx.repos) {
      if (!Object.hasOwn(joined, repo)) throw new Error(`${repo}: no joined base tip; merge runs after join`);
      const tip = joined[repo];
      const head = gitIn(repo, cwd, ['rev-parse', 'HEAD']);
      if (head === tip) continue;
      if (git(cwd, ['merge-base', '--is-ancestor', tip, head]).status !== 0) {
        throw new Error(`${repo}: the branch tip ${head} does not contain the joined base tip ${tip}`);
      }
      const message = `Merge branch '${branch}' into ${base} (${ctx.id})`;
      const merged = gitIn(repo, cwd, ['commit-tree', `${head}^{tree}`, '-p', tip, '-p', head, '-m', message]);
      // The lease: a base that moved, a deleted base and a rolled-back base all refuse the push.
      const args = ['push', `--force-with-lease=refs/heads/${base}:${tip}`, 'origin', `${merged}:refs/heads/${base}`];
      const pushed = git(cwd, args);
      let landed = merged;
      if (pushed.error || pushed.status !== 0) {
        const [remote = ''] = gitIn(repo, cwd, ['ls-remote', 'origin', `refs/heads/${base}`]).split(/\s/);
        if (remote === tip) {
          // The form of `gitIn`'s message.
          throw new Error(`${repo}: git ${args.join(' ')}: ${describeExit(pushed, 'git push')}`);
        }
        // A merge of B and T with T's tree is this unit's own push: an earlier run's whose `merged` commit failed,
        // or this one's when git reported a push failed that `origin` took. M was made here, so its object is here.
        const shape = remote && gitTry(cwd, ['show', '-s', '--format=%T %P', remote]).stdout.trim();
        const own = `${gitIn(repo, cwd, ['rev-parse', `${head}^{tree}`])} ${tip} ${head}`;
        if (shape !== own) return { outcome: 'failure', note: `${repo}: ${base} moved` };
        landed = remote;
      }
      await commitState(ctx, 'merged', (state) => ({ merged: { ...state.merged, [repo]: landed } }));
      ctx.recordCommit({ repo, sha: landed });
    }
    return 'success';
  },
});
