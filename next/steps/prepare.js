/**
 * prepare.js — the `prepare` step (F-143 D4; steps.md, "The `prepare` step",
 * "Before checkout", D-77, D-78).
 *
 * `with: { base }` is optional. The step holds the prepare lock of the item's
 * branch in every repo of the item (`itemRepos`, `prepareWorktreeOnce`) until
 * it ends, so a concurrent prepare of the item waits for the whole step. For
 * each repo, the step:
 *
 * 1. takes the base: the one that `bases` in its `state.json` records for
 *    the repo, so a repo that an earlier prepare cut keeps its base; else
 *    `with.base`, else the remote's default branch, which `origin/HEAD` names;
 * 2. fetches the base from `origin`;
 * 3. uses again the worktree of the branch when it is at
 *    `<worktrees>/<branch>/<repo>`, and runs no stage, unless a prepare that
 *    did not end left it locked (`UNFINISHED`): then it removes it first;
 * 4. else adds that worktree with no files, locked, on the branch when it
 *    exists and on a new branch from `origin/<base>` when not, and runs
 *    `bl.pre-checkout`, `git checkout` and `bl.post-checkout` in it.
 *
 * Then it commits `bases`, repo name → base, in the item's `state.json` at
 * once (`commitState`), and only then unlocks the worktrees it added, so a
 * worktree that a prepare left unlocked always has its base recorded. It
 * gives `success`. Every fault is a crash: a repo with no entry or no git
 * repo at its path, no `origin/HEAD`, a failed fetch, the branch checked out
 * at another path or in the main checkout, a failed `git worktree add`,
 * checkout, stage, commit or unlock. A crash removes each worktree that the
 * step added and deletes each branch that it made, so the next `prepare`
 * cuts them again from their base. What it cannot remove stays locked, and
 * the next `prepare` removes it before anything else.
 */

import { describeExit, git, gitOut } from '../lib/child.js';
import { realOrResolved } from '../lib/real-path.js';
import { shellWord } from '../lib/shell-word.js';
import { findExistingWorktree, prepareWorktreeOnce } from '../lib/worktree.js';
import { readState } from '../store/item-json.js';
import { branchOf, existingItem } from '../store/items.js';
import { itemRepos } from '../store/record.js';
import { runStageOrCrash } from './stage.js';
import { commitState } from './state-fields.js';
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
      `${repo}: origin/HEAD is not set, so prepare has no base; run \`git -C ${shellWord(repo_path)} remote set-head origin --auto\``,
    );
  }
  return String(r.stdout)
    .trim()
    .replace(/^origin\//, '');
}

/**
 * The lock reasons (`git worktree add --lock --reason`) of a worktree whose
 * prepare has not ended: that prepare made the branch, or the branch was
 * there before it. The lock goes when the whole step ends. A worktree that
 * still has one is never used again: the next prepare removes it first, and
 * deletes the branch too when the prepare that added it made the branch.
 */
export const UNFINISHED = Object.freeze({
  made: 'bl prepare has not ended: it made the branch',
  kept: 'bl prepare has not ended: the branch was there',
});

/**
 * @typedef {{ context: RepoContext, added: boolean, made: boolean }} Added
 *   a worktree that this prepare adds: whether `git worktree add` succeeded, and whether it made the branch
 */

/** Whether the branch `branch` is in the repo of `repo_path`. */
const branchExists = (/** @type {string} */ repo_path, /** @type {string} */ branch) =>
  git(repo_path, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`]).status === 0;

/**
 * The lock reason of the worktree at `path` in the repo of `repo_path`, as
 * `git worktree list --porcelain` gives it, or `null` when it has none.
 * @param {string} repo_path
 * @param {string} path
 */
function lockReason(repo_path, path) {
  for (const entry of gitOut(repo_path, ['worktree', 'list', '--porcelain']).split('\n\n')) {
    const lines = entry.split('\n');
    if (realOrResolved(lines[0].slice('worktree '.length)) !== realOrResolved(path)) continue;
    const locked = lines.find((line) => line === 'locked' || line.startsWith('locked '));
    return locked === undefined ? null : locked.slice('locked '.length);
  }
  return null;
}

/**
 * Undo what a prepare added for `context`: remove its worktree when `added`,
 * then delete the branch when that prepare `made` it. It tries both, since
 * git can drop a worktree's record and still fail to delete its files.
 * @param {RepoContext} context
 * @param {{ added: boolean, made: boolean }} what
 * @returns {string[]}  why each part could not be undone
 */
function undo({ repo, repo_path, worktree_path, branch }, { added, made }) {
  /** @type {string[]} */
  const faults = [];
  if (added) {
    const args = ['worktree', 'remove', '--force', '--force', worktree_path];
    const r = git(repo_path, args);
    if (r.error || r.status !== 0) faults.push(`${repo}: git ${args.join(' ')}: ${describeExit(r, 'git worktree')}`);
  }
  if (made && branchExists(repo_path, branch)) {
    const r = git(repo_path, ['branch', '-D', branch]);
    if (r.error || r.status !== 0) faults.push(`${repo}: git branch -D ${branch}: ${describeExit(r, 'git branch')}`);
  }
  return faults;
}

/**
 * Prepare the worktree of `context` (steps 2 to 4 of the header). The caller
 * holds the prepare lock of the branch in the repo. A worktree that it adds
 * goes into `added` before `git worktree add` runs, and is locked as
 * `UNFINISHED` until the step ends.
 * @param {StepContext} ctx
 * @param {RepoContext} context
 * @param {Added[]} added
 * @returns {Promise<void>}
 */
async function prepareRepo(ctx, context, added) {
  const { repo, repo_path, worktree_path, branch, base } = context;
  gitIn(repo, repo_path, ['fetch', 'origin', base]);
  const existing = findExistingWorktree(repo_path, branch);
  if (existing !== null) {
    if (realOrResolved(existing.path) !== realOrResolved(worktree_path)) {
      throw new Error(
        `${repo}: the branch ${branch} is checked out at ${existing.path}, outside its unit directory; ` +
          `run \`git -C ${shellWord(repo_path)} worktree move ${shellWord(existing.path)} ${shellWord(worktree_path)}\``,
      );
    }
    const reason = lockReason(repo_path, worktree_path);
    if (reason !== UNFINISHED.made && reason !== UNFINISHED.kept) return;
    // A prepare that did not end left it: it goes, with the branch that prepare made, and is added again.
    const faults = undo(context, { added: true, made: reason === UNFINISHED.made });
    if (faults.length > 0) throw new Error(`${faults.join('; ')}; a prepare that did not end left this worktree`);
  }
  // `findExistingWorktree` lists only linked worktrees, and git cannot move the main checkout.
  if (String(git(repo_path, ['symbolic-ref', '-q', '--short', 'HEAD']).stdout ?? '').trim() === branch) {
    throw new Error(
      `${repo}: the branch ${branch} is checked out in the main checkout ${repo_path}, which git worktree move cannot move; ` +
        `run \`git -C ${shellWord(repo_path)} switch --detach\` and prepare adds its worktree at ${worktree_path}`,
    );
  }
  const entry = { context, added: false, made: !branchExists(repo_path, branch) };
  // In `added` first: a failed `git worktree add -b` can leave the branch it made.
  added.push(entry);
  const lock = ['--lock', '--reason', entry.made ? UNFINISHED.made : UNFINISHED.kept];
  gitIn(
    repo,
    repo_path,
    entry.made
      ? ['worktree', 'add', '--no-checkout', ...lock, '-b', branch, worktree_path, `origin/${base}`]
      : ['worktree', 'add', '--no-checkout', ...lock, worktree_path, branch],
  );
  entry.added = true;
  const contexts = [context];
  await runStageOrCrash(ctx, 'bl.pre-checkout', 'pre-checkout', contexts);
  gitIn(repo, worktree_path, ['checkout']);
  await runStageOrCrash(ctx, 'bl.post-checkout', 'post-checkout', contexts);
}

/**
 * Run `fn` as the only preparer of `branch` in each repo of `repos`
 * (`prepareWorktreeOnce`): it takes the repos' prepare locks in their order and
 * holds them all until `fn` ends, so a concurrent prepare of the branch waits
 * for the whole step. `itemRepos` sorts the repos, so two prepares take the
 * locks in one order.
 * @template T
 * @param {Array<{ repo_path: string }>} repos
 * @param {string} branch
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function underPrepareLocks(repos, branch, fn) {
  if (repos.length === 0) return await fn();
  const [{ repo_path }, ...rest] = repos;
  return await prepareWorktreeOnce(repo_path, branch, async () => await underPrepareLocks(rest, branch, fn));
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
    const repos = itemRepos(ctx, ctx.id).map((repo) => {
      const { repo_path } = repoPaths(ctx, repo);
      if (!isRepoTop(repo_path)) throw new Error(`${repo}: its path ${repo_path} is not a git repo`);
      return { repo, repo_path };
    });
    await underPrepareLocks(repos, branch, async () => {
      // A repo that an earlier prepare cut keeps the base it was cut from, whatever with.base and origin/HEAD say
      // now. It is read under the locks, so it holds the bases of a prepare that ended while this one waited.
      const { bases: recorded = {} } = /** @type {{ bases?: Record<string, string> }} */ (readState(ctx, item));
      /** @type {Record<string, string>} */
      const bases = {};
      /** @type {Added[]} */
      const added = [];
      try {
        for (const { repo, repo_path } of repos) {
          const base = recorded[repo] ?? args?.base ?? defaultBranch(repo, repo_path);
          await prepareRepo(ctx, repoContext(ctx, repo, branch, base), added);
          bases[repo] = base;
        }
        // Committed before any worktree is unlocked, so an unlocked worktree always has its base recorded.
        await commitState(ctx, 'bases', () => ({ bases }));
        for (const { context } of added)
          gitIn(context.repo, context.repo_path, ['worktree', 'unlock', context.worktree_path]);
      } catch (error) {
        // A crash undoes what this prepare added, newest first. What stays is still locked, so the next prepare removes it.
        const faults = added.toReversed().flatMap((entry) => undo(entry.context, entry));
        if (faults.length === 0) throw error;
        const why = /** @type {Error} */ (error).message;
        throw new Error(
          `${why}; and prepare could not undo, so the next prepare removes it first: ${faults.join('; ')}`,
          {
            cause: error,
          },
        );
      }
    });
    return 'success';
  },
});
