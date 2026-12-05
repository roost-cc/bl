/**
 * prepare.js — the `prepare` step (F-143 D4; steps.md, "The `prepare` step",
 * "Before checkout", D-77, D-78).
 *
 * `with: { base }` is optional. For each repo of the item (`itemRepos`), the
 * step:
 *
 * 1. takes the base: the one that `bases` in its `state.json` records for
 *    the repo, so a repo that an earlier prepare cut keeps its base; else
 *    `with.base`, else the remote's default branch, which `origin/HEAD` names;
 *
 * then, as the only preparer of the item's branch in that repo
 * (`prepareWorktreeOnce`):
 *
 * 2. fetches the base from `origin`;
 * 3. uses again the worktree of the branch when it is at
 *    `<worktrees>/<branch>/<repo>`, and runs no stage;
 * 4. else adds that worktree with no files, on the branch when it exists and
 *    on a new branch from `origin/<base>` when not, and runs
 *    `bl.pre-checkout`, `git checkout` and `bl.post-checkout` in it.
 *
 * Then it stages `bases`, repo name → base, in the item's `state.json`, and
 * gives `success`. Every fault is a crash: a repo with no entry or no git
 * repo at its path, no `origin/HEAD`, a failed fetch, the branch checked out
 * at another path, a failed stage. A worktree whose stages or checkout did
 * not end is removed, so the next `prepare` makes it again; the branch stays.
 */

import { git } from '../lib/child.js';
import { realOrResolved } from '../lib/real-path.js';
import { findExistingWorktree, prepareWorktreeOnce } from '../lib/worktree.js';
import { readState } from '../store/item-json.js';
import { branchOf, existingItem } from '../store/items.js';
import { itemRepos } from '../store/record.js';
import { runStageOrCrash } from './stage.js';
import { gitIn, repoContext, repoPaths } from './worktrees.js';

/** @typedef {import('./index.js').Step} Step */
/** @typedef {import('./index.js').StepContext} StepContext */
/** @typedef {import('./stage.js').RepoContext} RepoContext */

/**
 * The branch that `origin/HEAD` names in the main checkout `repo_path`,
 * without its `origin/`.
 * @param {string} repo
 * @param {string} repo_path
 * @throws {Error} when `origin/HEAD` is not set, with the command that sets it
 */
function defaultBranch(repo, repo_path) {
  // A pure query, so the command history does not record it.
  const r = git(repo_path, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { record: false });
  if (r.error || r.status !== 0) {
    throw new Error(
      `${repo}: origin/HEAD is not set, so prepare has no base; run \`git -C ${repo_path} remote set-head origin --auto\``,
    );
  }
  return String(r.stdout)
    .trim()
    .replace(/^origin\//, '');
}

/**
 * Prepare the worktree of `context` (steps 2 to 4 of the header). The caller
 * holds the prepare lock of the branch in the repo.
 * @param {StepContext} ctx
 * @param {RepoContext} context
 * @returns {Promise<void>}
 */
async function prepareRepo(ctx, context) {
  const { repo, repo_path, worktree_path, branch, base } = context;
  gitIn(repo, repo_path, ['fetch', 'origin', base]);
  const existing = findExistingWorktree(repo_path, branch);
  if (existing !== null) {
    if (realOrResolved(existing.path) === realOrResolved(worktree_path)) return;
    throw new Error(
      `${repo}: the branch ${branch} is checked out at ${existing.path}, outside its unit directory; ` +
        `run \`git -C ${repo_path} worktree move ${existing.path} ${worktree_path}\``,
    );
  }
  // `findExistingWorktree` lists only linked worktrees, and git cannot move the main checkout.
  if (String(git(repo_path, ['symbolic-ref', '-q', '--short', 'HEAD']).stdout ?? '').trim() === branch) {
    throw new Error(
      `${repo}: the branch ${branch} is checked out in the main checkout ${repo_path}, which git worktree move cannot move; ` +
        `run \`git -C ${repo_path} switch --detach\` and prepare adds its worktree at ${worktree_path}`,
    );
  }
  const exists = git(repo_path, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`]).status === 0;
  gitIn(
    repo,
    repo_path,
    exists
      ? ['worktree', 'add', '--no-checkout', worktree_path, branch]
      : ['worktree', 'add', '--no-checkout', '-b', branch, worktree_path, `origin/${base}`],
  );
  const contexts = [context];
  try {
    await runStageOrCrash(ctx, 'bl.pre-checkout', 'pre-checkout', contexts);
    gitIn(repo, worktree_path, ['checkout']);
    await runStageOrCrash(ctx, 'bl.post-checkout', 'post-checkout', contexts);
  } catch (error) {
    // A worktree with its stages not done is never used again: the next prepare adds it afresh.
    git(repo_path, ['worktree', 'remove', '--force', worktree_path]);
    throw error;
  }
}

/**
 * Whether `repo_path` is the top of a git repo's working tree.
 * @param {string} repo_path
 */
function isRepoTop(repo_path) {
  const r = git(repo_path, ['rev-parse', '--show-toplevel']);
  return !r.error && r.status === 0 && realOrResolved(String(r.stdout).trim()) === realOrResolved(repo_path);
}

/** @type {Step} */
export const prepare = Object.freeze({
  outcomes: Object.freeze(/** @type {const} */ (['success'])),
  // A box with no with: gets null (flow-set.js).
  with: {
    type: ['object', 'null'],
    properties: { base: { type: 'string', minLength: 1 } },
    additionalProperties: false,
  },
  run: async (ctx, /** @type {{ base?: string }|null} */ args) => {
    const item = existingItem(ctx, ctx.id);
    const branch = branchOf(item);
    // A repo that an earlier prepare cut keeps the base it was cut from, whatever with.base and origin/HEAD say now.
    const { bases: recorded = {} } = /** @type {{ bases?: Record<string, string> }} */ (readState(ctx, item));
    /** @type {Record<string, string>} */
    const bases = {};
    for (const repo of itemRepos(ctx, ctx.id)) {
      const { repo_path } = repoPaths(ctx, repo);
      if (!isRepoTop(repo_path)) throw new Error(`${repo}: its path ${repo_path} is not a git repo`);
      const base = recorded[repo] ?? args?.base ?? defaultBranch(repo, repo_path);
      await prepareWorktreeOnce(repo_path, branch, async () => {
        await prepareRepo(ctx, repoContext(ctx, repo, branch, base));
      });
      bases[repo] = base;
    }
    ctx.stage((/** @type {import('../store/write.js').Writer} */ w) => w.state(ctx.id, /** @type {any} */ ({ bases })));
    return 'success';
  },
});
