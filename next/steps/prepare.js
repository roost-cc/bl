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
 *    the repo, so a repo that an earlier prepare cut keeps its base; else,
 *    for a child (`parentUnit`), its parent's branch; else `with.base`, else
 *    the remote's default branch, which `origin/HEAD` names. When a child's
 *    parent has no `bases` entry for the repo, the step first prepares the
 *    repo for the parent, as `parentBranch` says (F-184 Decision A4);
 * 2. takes the base tip (`baseTip`): a child's is its parent's local branch,
 *    with no fetch; any other item's is `origin/<base>`, after a fetch;
 * 3. uses again the worktree of the branch when it is at
 *    `<worktrees>/<branch>/<repo>`, and runs no stage, unless a prepare that
 *    did not end left it locked (`UNFINISHED`): then it removes it first;
 * 4. else adds that worktree with no files, locked, on the branch when it
 *    exists and on a new branch from the base tip when not, and runs
 *    `repo.pre-checkout`, `git checkout` and `repo.post-checkout` in it.
 *
 * Then it commits `bases`, repo name → base, in the item's `state.json` at
 * once (`commitState`), and only then unlocks the worktrees it added, so a
 * worktree that a prepare left unlocked always has its base recorded. It
 * gives `success`. Every fault is a crash: a repo with no entry or no git
 * repo at its path, no `origin/HEAD`, a failed fetch, the branch checked out
 * at another path or in the main checkout, a failed `git worktree add`,
 * checkout, stage, commit or unlock. A crash removes each worktree that the
 * step added and deletes each branch that it made, so the next `prepare`
 * cuts them again from their base. A worktree that git still lists stays
 * locked, and the next `prepare` removes it before anything else. When git
 * drops a worktree's record but cannot delete its files, the crash and the
 * next `prepare` name the path and the command that deletes it.
 */

import { existsSync } from 'fs';
import { describeExit, git, gitOut } from '../lib/child.js';
import { realOrResolved } from '../lib/real-path.js';
import { shellWord } from '../lib/shell-word.js';
import { findExistingWorktree, prepareWorktreeOnce } from '../lib/worktree.js';
import { readState } from '../store/item-json.js';
import { branchOf, existingItem } from '../store/items.js';
import { itemRepos, record } from '../store/record.js';
import { runStageOrCrash } from './stage.js';
import { commitState } from './state-fields.js';
import { baseTip, deleteLocalBranch, gitIn, localTip, parentUnit, repoContext, repoPaths } from './worktrees.js';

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

/**
 * The lines of `git worktree list --porcelain` for the worktree at `path` in
 * the repo of `repo_path`, or `null` when git lists no worktree there.
 * @param {string} repo_path
 * @param {string} path
 */
function worktreeEntry(repo_path, path) {
  for (const entry of gitOut(repo_path, ['worktree', 'list', '--porcelain']).split('\n\n')) {
    const lines = entry.split('\n');
    if (realOrResolved(lines[0].slice('worktree '.length)) === realOrResolved(path)) return lines;
  }
  return null;
}

/**
 * The lock reason of the worktree at `path` in the repo of `repo_path`, as
 * `git worktree list --porcelain` gives it, or `null` when it has none.
 * @param {string} repo_path
 * @param {string} path
 */
function lockReason(repo_path, path) {
  const locked = worktreeEntry(repo_path, path)?.find((line) => line === 'locked' || line.startsWith('locked '));
  return locked === undefined ? null : locked.slice('locked '.length);
}

/**
 * `worktreeEntry` for a rollback, which goes on past a failed lookup: the
 * entry, `null`, or, when git cannot list the worktrees, the fault text that
 * says so and gives the command that lists them.
 * @param {string} repo_path
 * @param {string} path
 * @returns {string[]|null|string}
 */
function entryForUndo(repo_path, path) {
  try {
    return worktreeEntry(repo_path, path);
  } catch (error) {
    return (
      `git could not list the worktrees of ${repo_path}, so ${path} may still be there ` +
      `(${/** @type {Error} */ (error).message}): check \`git -C ${shellWord(repo_path)} worktree list\`, then run bl resume`
    );
  }
}

/**
 * The fault text for a path that is in the way of the worktree at `path`, or
 * `null` when nothing is there or git lists it as a worktree. git can drop a
 * worktree's record and leave files that it could not delete; no prepare
 * finds them again, so the text gives the command that deletes them. When git
 * cannot list the worktrees, the text says so (`entryForUndo`).
 * @param {RepoContext} context
 * @returns {string|null}
 */
function strayPath({ repo_path, worktree_path: path }) {
  if (!existsSync(path)) return null;
  const entry = entryForUndo(repo_path, path);
  if (typeof entry === 'string') return entry;
  if (entry !== null) return null;
  return (
    `${path} is there, and git does not list it as a worktree of ${repo_path}: ` +
    `delete it by hand (\`chmod -R u+w ${shellWord(path)} && rm -rf ${shellWord(path)}\`), then run bl resume`
  );
}

/**
 * Undo what a prepare added for `context`: remove its worktree when `added`,
 * then delete the branch when that prepare `made` it. It tries both, since
 * git can drop a worktree's record and still fail to delete its files. A
 * failed removal says what happens to the worktree: git still lists it, and
 * the next prepare removes it first, or it names the path that is left
 * (`strayPath`). The branch goes only while it is at the tip that its lookup
 * gave (`localTip`, `deleteLocalBranch`): a branch that moved after the
 * lookup stays, and the refused delete is a fault. A failed lookup, of the
 * worktree or the branch, is a fault too, with the command that checks it, and
 * the undo goes on, so a rollback undoes every repo and names what stays.
 * @param {RepoContext} context
 * @param {{ added: boolean, made: boolean }} what
 * @returns {string[]}  why each part could not be undone
 */
function undo(context, { added, made }) {
  const { repo, repo_path, worktree_path, branch } = context;
  /** @type {string[]} */
  const faults = [];
  if (added) {
    const args = ['worktree', 'remove', '--force', '--force', worktree_path];
    const r = git(repo_path, args);
    if (r.error || r.status !== 0) {
      const fault = `${repo}: git ${args.join(' ')}: ${describeExit(r, 'git worktree')}`;
      const entry = entryForUndo(repo_path, worktree_path);
      const left =
        typeof entry === 'string' ? entry : entry !== null ? 'the next prepare removes it first' : strayPath(context);
      faults.push(left === null ? fault : `${fault}; ${left}`);
    }
  }
  if (made) {
    /** @type {string|null} */
    let tip;
    try {
      tip = localTip(repo, repo_path, branch);
    } catch (error) {
      const check = `git -C ${shellWord(repo_path)} branch --list ${shellWord(branch)}`;
      faults.push(
        `git could not look up the branch ${branch} in ${repo_path}, so it may still be there ` +
          `(${/** @type {Error} */ (error).message}): check \`${check}\`, then run bl resume`,
      );
      return faults;
    }
    try {
      deleteLocalBranch(repo, repo_path, branch, tip, 'prepare');
    } catch (error) {
      faults.push(/** @type {Error} */ (error).message);
    }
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
  const { repo, repo_path, worktree_path, branch } = context;
  const { ref } = baseTip(ctx, context);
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
  // A lookup that git fails is a crash here, before prepare adds anything.
  const entry = { context, added: false, made: localTip(repo, repo_path, branch) === null };
  // In `added` first: a failed `git worktree add -b` can leave the branch it made.
  added.push(entry);
  const lock = ['--lock', '--reason', entry.made ? UNFINISHED.made : UNFINISHED.kept];
  try {
    gitIn(
      repo,
      repo_path,
      entry.made
        ? ['worktree', 'add', '--no-checkout', ...lock, '-b', branch, worktree_path, ref]
        : ['worktree', 'add', '--no-checkout', ...lock, worktree_path, branch],
    );
  } catch (error) {
    // Files that an undo could not delete are in the way, and no record finds them: name them.
    const stray = strayPath(context);
    if (stray === null) throw error;
    throw new Error(`${/** @type {Error} */ (error).message}; ${stray}`, { cause: error });
  }
  entry.added = true;
  const contexts = [context];
  await runStageOrCrash(ctx, 'repo.pre-checkout', 'pre-checkout', contexts);
  gitIn(repo, worktree_path, ['checkout']);
  await runStageOrCrash(ctx, 'repo.post-checkout', 'post-checkout', contexts);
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
 * Prepare the worktree of the item of `ctx` in each repo of `repos`, on its
 * branch. The caller holds the item branch's prepare locks in those repos.
 * Then commit those repos' `bases` in the item's `state.json` (`commitState`),
 * over the ones it holds, and only then unlock the worktrees it added. A
 * crash undoes what this call added.
 * @param {StepContext} ctx
 * @param {Array<{ repo: string, repo_path: string }>} repos
 * @param {(repo: string, repo_path: string) => Promise<string>} baseOf  the base of a repo that `bases` does not name
 * @returns {Promise<void>}
 */
async function prepareRepos(ctx, repos, baseOf) {
  const item = existingItem(ctx, ctx.id);
  const branch = branchOf(item);
  // A repo that an earlier prepare cut keeps the base it was cut from, whatever with.base and origin/HEAD say
  // now. It is read under the locks, so it holds the bases of a prepare that ended while this one waited.
  const { bases: recorded = {} } = /** @type {{ bases?: Record<string, string> }} */ (readState(ctx, item));
  /** @type {Record<string, string>} */
  const bases = {};
  /** @type {Added[]} */
  const added = [];
  try {
    for (const { repo, repo_path } of repos) {
      const base = recorded[repo] ?? (await baseOf(repo, repo_path));
      await prepareRepo(ctx, repoContext(ctx, repo, branch, base), added);
      bases[repo] = base;
    }
    // Committed before any worktree is unlocked, so an unlocked worktree always has its base recorded.
    await commitState(ctx, 'bases', (state) => ({ bases: { ...state.bases, ...bases } }));
    for (const { context } of added)
      gitIn(context.repo, context.repo_path, ['worktree', 'unlock', context.worktree_path]);
  } catch (error) {
    // A crash undoes what this prepare added, newest first. Each fault says what happens to what stays (`undo`).
    const faults = added.toReversed().flatMap((entry) => undo(entry.context, entry));
    if (faults.length === 0) throw error;
    const why = /** @type {Error} */ (error).message;
    throw new Error(`${why}; and prepare could not undo: ${faults.join('; ')}`, { cause: error });
  }
}

/**
 * The base of a child's repo `repo`: the branch of its parent `parent`
 * (F-184 D4). When the parent's `state.json` has no `bases.<repo>`, the
 * parent's repo is prepared first (Decision A4), under the prepare lock of
 * the parent's branch: its branch and worktree are cut from the remote's
 * default branch, with the checkout stages, and its `bases.<repo>` is
 * committed in the parent's `state.json`. The child's step context, with the
 * parent's id and record, does that, so the stages see the parent and
 * `commitState` writes the parent's field. The caller holds the child's own
 * locks, so the lock order is the child's branch, then the parent's.
 * @param {StepContext} ctx  the child's step context
 * @param {string} parent
 * @param {string} repo
 * @param {string} repo_path
 * @returns {Promise<string>}
 */
async function parentBranch(ctx, parent, repo, repo_path) {
  const item = existingItem(ctx, parent);
  const branch = branchOf(item);
  await prepareWorktreeOnce(repo_path, branch, async () => {
    const { bases = {} } = /** @type {{ bases?: Record<string, string> }} */ (readState(ctx, item));
    if (Object.hasOwn(bases, repo)) return;
    /** @type {StepContext} */
    const parentCtx = {
      ...ctx,
      id: parent,
      type: item.type,
      record: /** @type {StepContext['record']} */ (record(ctx, parent)),
      commit: async (message, fn) => await ctx.commit(`${message} of ${parent}`, fn),
    };
    await prepareRepos(parentCtx, [{ repo, repo_path }], async () => defaultBranch(repo, repo_path));
  });
  return branch;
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
    const parent = parentUnit(ctx);
    await underPrepareLocks(
      repos,
      branch,
      async () =>
        await prepareRepos(ctx, repos, async (repo, repo_path) =>
          parent === null
            ? (args?.base ?? defaultBranch(repo, repo_path))
            : await parentBranch(ctx, parent, repo, repo_path),
        ),
    );
    return 'success';
  },
});
