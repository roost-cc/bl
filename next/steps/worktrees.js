/**
 * worktrees.js — the repo contexts of an item, and the worktree snapshot
 * (F-141 D6, F-143 D1 and D3).
 *
 *   - `repoPaths(ctx, repo)` gives a repo's main checkout and the worktree
 *     root, from `backlog.yaml`'s `repos.<repo>.path` and `worktrees`, each
 *     resolved against the backlog root. Nothing else reads the two keys.
 *   - `repoContext(ctx, repo, branch, base)` gives one repo context
 *     (`RepoContext`, F-140 D4), with the worktree `<worktrees>/<branch>/<repo>`.
 *   - `repoContexts(ctx)` gives the item's repo contexts: one for each repo of
 *     the `bases` that `prepare` recorded in its `state.json`, sorted by repo
 *     name, on the item's branch (`branchOf`). An item that has not run
 *     `prepare` has no `bases`, and so no repo contexts.
 *   - `parentUnit(ctx)` gives the parent of a child: the item's work unit when
 *     that is another item (F-184 D4); else null.
 *   - `baseRef(ctx, context)` gives the ref of a repo context's base: for a
 *     child, its parent's local branch; else `origin/<base>` (F-184 D4).
 *   - `baseTip(ctx, context)` gives the commit that a repo context's branch
 *     is cut from and joins, and the name of its ref (F-184 D4): a child's
 *     base is its parent's local branch, with no fetch; any other item's is
 *     on `origin`, fetched first.
 *   - `removeIfEmpty(dir)` removes the directory `dir` when it is empty.
 *   - `isWorktree(context)` is true when the context's worktree has its
 *     `.git` file, the main checkout's worktree record lists it
 *     (`isRecorded`), and git in it finds the main checkout's repository.
 *   - `snapshot(repos)` gives each repo's `HEAD`, `git status --porcelain`
 *     and a hash of its uncommitted content; a worktree that is gone, or that
 *     `isWorktree` does not take, has none (F-183 Decision A4).
 *   - `changed(before, repos)` is true when a repo's `HEAD`, status or content
 *     differs from the snapshot `before`; `clean(repos)` is true when no repo has an
 *     uncommitted change.
 *   - `conflictFree(repos, joined)` is true when no repo has a merge in
 *     progress (`mergeInProgress`), an unmerged index entry or a conflict
 *     marker that the branch added since the base tip `joined[repo]` (F-183).
 *   - `gitIn(repo, cwd, args)` runs a git command that must succeed in a repo,
 *     and names the repo when it fails; `gitYes(repo, cwd, args)` runs one that
 *     answers yes (0) or no (1), and any other end is an error;
 *     `gitAnswer(repo, cwd, args)` gives the stdout of a yes, or null.
 *   - `localTip(repo, cwd, branch)` gives a local branch's tip, or null when
 *     there is none; `deleteLocalBranch(repo, cwd, branch, tip, step)` deletes
 *     it only while it is at that tip, then its configuration while no branch
 *     of that name is there (F-221 D3).
 *
 * The runner takes a snapshot before each step, and the `agent` step takes it
 * again after `repo.pre-agent` (F-143 Decision A4). `worktree_unchanged()` and
 * the D-120 rule of the `agent` step compare with the step's snapshot, so
 * both use one comparison.
 */

import { createHash } from 'crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { checkValue } from '../config/check.js';
import BACKLOG_SCHEMA from '../config/schemas/backlog.schema.json' with { type: 'json' };
import { describeExit, git, gitOut } from '../lib/child.js';
import { lockGitFile } from '../lib/git-lock.js';
import { listWorktrees } from '../lib/worktree.js';
import { readState } from '../store/item-json.js';
import { branchOf, existingItem } from '../store/items.js';

/**
 * @typedef {import('../store/items.js').StoreContext} StoreContext
 * @typedef {import('./stage.js').RepoContext} RepoContext
 * @typedef {{ repo: string, head: string|null, status: string, content: string }} RepoSnapshot  one repo's state;
 *   `content` is the hash of its uncommitted content (`contentOf`); `head` is `null` when the worktree is gone
 */

/** The rule of a repo name in `backlog.yaml`'s `repos`: one path segment, not `.` or `..`. */
const REPO_NAME = BACKLOG_SCHEMA.properties.repos.propertyNames;

/**
 * The main checkout of the repo `repo` (`repo_path`) and the worktree root
 * (`worktrees`), each resolved against the backlog root (F-143 D1). A repo
 * that the merged `repos` map does not name, or whose name is not one path
 * segment (`REPO_NAME`), is an error that names it.
 * @param {StoreContext} ctx
 * @param {string} repo
 * @returns {{ repo_path: string, worktrees: string }}
 */
export function repoPaths(ctx, repo) {
  const { repos, worktrees } = ctx.config.scope(null);
  if (!Object.hasOwn(repos, repo)) throw new Error(`backlog.yaml has no repo entry ${repo} under repos`);
  // The schema's rule, checked here too: the worktree path joins the name, so it must stay one path segment.
  const [fault] = checkValue(REPO_NAME, repo);
  if (fault !== undefined) throw new Error(`the repo name ${repo} is not one path segment: ${fault.message}`);
  return { repo_path: resolve(ctx.backlogDir, repos[repo].path), worktrees: resolve(ctx.backlogDir, worktrees) };
}

/**
 * The repo context of `repo` for the item's branch `branch` and the base
 * `base`: its worktree is `<worktrees>/<branch>/<repo>` (F-143 D3).
 * `repoContexts` and the `prepare` step, which has no `bases` yet, both make
 * contexts through it.
 * @param {StoreContext} ctx
 * @param {string} repo
 * @param {string} branch
 * @param {string} base
 * @returns {RepoContext}
 */
export function repoContext(ctx, repo, branch, base) {
  const { repo_path, worktrees } = repoPaths(ctx, repo);
  return { repo, repo_path, worktree_path: join(worktrees, branch, repo), branch, base };
}

/**
 * The repo contexts of the item of `ctx` (F-143 D3): one for each repo of the
 * `bases` of its `state.json`, sorted by repo name. Its branch names the
 * worktree, `<worktrees>/<branch>/<repo>`. With no `bases`, none.
 * @param {StoreContext & { id: string }} ctx  the item's context
 * @returns {RepoContext[]}
 */
export function repoContexts(ctx) {
  const item = existingItem(ctx, ctx.id);
  const { bases = {} } = /** @type {{ bases?: Record<string, string> }} */ (readState(ctx, item));
  const branch = branchOf(item);
  return Object.keys(bases)
    .sort()
    .map((repo) => repoContext(ctx, repo, branch, bases[repo]));
}

/**
 * The commit name `sha` as a progress message shows it: its first 12 characters (F-225 D12).
 * @param {string} sha
 */
export const shortSha = (sha) => sha.slice(0, 12);

/**
 * The git command `args` in `cwd`, which must succeed: its trimmed stdout;
 * else an error that names the repo `repo` and the command. The steps that
 * run git in a repo (`prepare`, `open_pr`, `join`, `fast_forward`, `merge`,
 * `cleanup`) use it.
 * @param {string} repo
 * @param {string} cwd
 * @param {string[]} args
 * @returns {string}
 */
export function gitIn(repo, cwd, args) {
  try {
    return gitOut(cwd, args);
  } catch (error) {
    throw new Error(`${repo}: git ${args.join(' ')}: ${/** @type {Error} */ (error).message}`);
  }
}

/**
 * The parent of the item of `ctx` when the item is a child: its work unit
 * (`workUnit`, as `ctx.record.unit` holds it) when that is another item
 * (F-184 D4). A loose item and a work unit have none: null.
 * @param {{ id: string, record: { unit: string|null } }} ctx
 * @returns {string|null}
 */
export function parentUnit(ctx) {
  const { unit } = ctx.record;
  return unit === null || unit === ctx.id ? null : unit;
}

/**
 * The ref of the base of `context` for the item of `ctx`, the one place that
 * says where a base lives (F-184 D4). A child's base is its parent's branch,
 * which is local while the children run: the ref is the branch. Any other
 * item's base is on `origin`: the ref is `origin/<base>`. `baseTip` reads it,
 * and the prompts see it as `base_ref` (`renderPrompt`).
 * @param {{ id: string, record: { unit: string|null } }} ctx
 * @param {{ base: string }} context
 * @returns {string}
 */
export function baseRef(ctx, { base }) {
  return parentUnit(ctx) === null ? `origin/${base}` : base;
}

/**
 * The base tip of `context` for the item of `ctx` (F-184 D4): `prepare` cuts
 * the branch from it and `join` merges it. `ref` is `baseRef`: a child's is
 * read in the main checkout with no fetch, and any other item's is fetched
 * first. `tip` is the commit of `ref`. A failed fetch or a missing ref is an
 * error that names the repo.
 * @param {{ id: string, record: { unit: string|null } }} ctx
 * @param {RepoContext} context
 * @returns {{ ref: string, tip: string }}
 */
export function baseTip(ctx, context) {
  const { repo, repo_path, base } = context;
  const ref = baseRef(ctx, context);
  if (parentUnit(ctx) !== null) {
    return { ref, tip: gitIn(repo, repo_path, ['rev-parse', '--verify', `refs/heads/${base}`]) };
  }
  gitIn(repo, repo_path, ['fetch', 'origin', base]);
  return { ref, tip: gitIn(repo, repo_path, ['rev-parse', `refs/remotes/origin/${base}`]) };
}

/** The `git status --porcelain` of the worktree `cwd`. */
const statusIn = (/** @type {string} */ cwd) => gitOut(cwd, ['status', '--porcelain']);

/** The `git status --porcelain` of the worktree of `repo`. */
const statusOf = (/** @type {RepoContext} */ repo) => statusIn(repo.worktree_path);

/** The NUL-separated names that `git <args>` prints in `cwd`, which must succeed. */
export function namesOf(/** @type {string} */ cwd, /** @type {string[]} */ args) {
  const r = git(cwd, args);
  if (r.error || r.status !== 0) throw new Error(describeExit(r, `git ${args.join(' ')}`));
  return String(r.stdout).split('\0').filter(Boolean);
}

/**
 * A hash of the uncommitted content of the worktree `cwd`: the staged and the
 * unstaged diff, the name and content of each untracked file that git does not
 * ignore, and the state of each nested repository. A second edit of a file
 * that is already modified or untracked leaves `git status` as it was, and
 * changes this hash.
 *
 * A nested repository is an untracked directory with its own `.git`, which
 * git lists by its name only, or a gitlink (a submodule entry) whose directory
 * is checked out. Its outer status and diff stay the same while files inside
 * it change, so its `HEAD`, status and content go into the hash too, at every
 * depth.
 * @param {string} cwd
 * @returns {string}
 */
function contentOf(cwd) {
  const hash = createHash('sha256')
    .update(gitOut(cwd, ['diff', '--cached', '--binary']))
    .update('\0')
    .update(gitOut(cwd, ['diff', '--binary']));
  /** @type {string[]} */
  const nested = [];
  for (const name of namesOf(cwd, ['ls-files', '-z', '--others', '--exclude-standard'])) {
    const path = join(cwd, name);
    const stat = lstatSync(path);
    if (stat.isDirectory()) nested.push(name);
    else {
      const data = stat.isSymbolicLink() ? readlinkSync(path) : readFileSync(path);
      hash.update(`${name}\0${data.length}\0`).update(data);
    }
  }
  for (const line of namesOf(cwd, ['ls-files', '-z', '--stage'])) {
    // `<mode> <object> <stage>\t<name>`; mode 160000 is a gitlink.
    if (line.startsWith('160000 ')) nested.push(line.slice(line.indexOf('\t') + 1));
  }
  for (const name of nested) {
    const path = join(cwd, name);
    if (!existsSync(join(path, '.git'))) continue;
    const head = git(path, ['rev-parse', '--verify', '-q', 'HEAD']);
    hash.update(`${name}\0${String(head.stdout).trim()}\0${statusIn(path)}\0${contentOf(path)}\0`);
  }
  return hash.digest('hex');
}

/**
 * The answer of a git command that exits 0 for yes and 1 for no (`rev-parse -q --verify`,
 * `merge-base --is-ancestor`): its trimmed stdout for yes, null for no. Any other end, such as a git
 * that cannot start or a fatal error, is an error that names the repo `repo` and the command, never a no.
 * @param {string} repo
 * @param {string} cwd
 * @param {string[]} args
 * @returns {string | null}
 */
export function gitAnswer(repo, cwd, args) {
  const r = git(cwd, args);
  if (!r.error && r.status === 0) return String(r.stdout).trim();
  if (!r.error && r.status === 1) return null;
  throw new Error(`${repo}: git ${args.join(' ')}: ${describeExit(r, `git ${args[0]}`)}`);
}

/** Whether the git command `args` answers yes (`gitAnswer`). */
export const gitYes = (/** @type {string} */ repo, /** @type {string} */ cwd, /** @type {string[]} */ args) =>
  gitAnswer(repo, cwd, args) !== null;

/**
 * The tip of the local branch `branch` in the repo of `cwd`, or null when it has none (F-221 D3). A lookup
 * that git fails is an error that names the repo `repo` and the command (`gitAnswer`), never "no branch".
 * `rev-parse` also says no for a ref that is there and does not resolve, such as a symbolic ref to a
 * missing branch: so only a ref that `git show-ref --exists` finds missing (exit 2) is no branch. A ref
 * that it finds is resolved once more, because another caller may have made the branch in between.
 * @param {string} repo
 * @param {string} cwd
 * @param {string} branch
 * @returns {string | null}
 */
export function localTip(repo, cwd, branch) {
  const ref = `refs/heads/${branch}`;
  const lookup = () => gitAnswer(repo, cwd, ['rev-parse', '-q', '--verify', ref]);
  const tip = lookup();
  if (tip !== null) return tip;
  const r = git(cwd, ['show-ref', '--exists', ref]);
  if (!r.error && r.status === 2) return null;
  const made = !r.error && r.status === 0 ? lookup() : null;
  if (made !== null) return made;
  const why =
    !r.error && r.status === 0 ? `${ref} is there, but git cannot resolve it` : describeExit(r, 'git show-ref');
  throw new Error(`${repo}: git show-ref --exists ${ref}: ${why}`);
}

/**
 * Delete the local branch `branch` in the repo of `cwd` only while it is at `tip`, the tip that its
 * lookup (`localTip`) gave, and then its configuration (F-221 D3). git refuses the delete when the
 * branch moved after the lookup, so a commit that another caller added stays; the refusal is an error.
 * A branch that a worktree has checked out is an error too, and it stays. With `tip` null (no branch),
 * only the configuration goes, so a run again after a crash between the two removes what is left.
 * The configuration goes only while no branch of that name is there, under git's config lock and the
 * lock of the branch's ref (`lockGitFile`), which bl takes only when the branch has a section: a branch
 * that another caller made, or made again, after the lookup or the delete keeps its configuration, and a
 * ref or configuration write of that caller fails while bl holds the locks and says so.
 * `cleanup` and the prepare `undo` use it; `step` names the caller in the error of a checked-out branch.
 * @param {string} repo
 * @param {string} cwd
 * @param {string} branch
 * @param {string | null} tip
 * @param {string} step
 */
export function deleteLocalBranch(repo, cwd, branch, tip, step) {
  if (tip !== null) {
    // `git branch -D` refuses a branch that a worktree has checked out; `update-ref -d` does not check it.
    // Decision A9: this guard sees only a checkout. It does not detect a branch that a worktree rebases or
    // bisects (git lists that worktree as detached), and the delete can remove such a branch.
    if (gitIn(repo, cwd, ['worktree', 'list', '--porcelain']).split('\n').includes(`branch refs/heads/${branch}`)) {
      throw new Error(`${repo}: the branch ${branch} is checked out in a worktree of ${cwd}, so ${step} keeps it`);
    }
    gitIn(repo, cwd, ['update-ref', '-d', `refs/heads/${branch}`, tip]);
  }
  // `git branch -D` deletes the branch's configuration (its upstream) too; `update-ref -d` leaves it.
  const hasSection = () =>
    gitIn(repo, cwd, ['config', '--local', '--name-only', '--list'])
      .split('\n')
      .some((key) => key.startsWith(`branch.${branch}.`));
  // With no section, bl takes no lock, so a configuration write of another caller does not make this fail.
  if (!hasSection()) return;
  const gitPath = (/** @type {string} */ name) =>
    gitIn(repo, cwd, ['rev-parse', '--path-format=absolute', '--git-path', name]);
  const config = lockGitFile(gitPath('config'));
  try {
    // The ref's lock too: no other caller makes the branch between the lookup and the removal.
    const ref = gitPath(`refs/heads/${branch}`);
    // git makes the directory of a ref with a `/` in its name when it locks it, and so does bl.
    mkdirSync(dirname(ref), { recursive: true });
    const refLock = lockGitFile(ref);
    try {
      if (!hasSection() || localTip(repo, cwd, branch) !== null) return;
      config.replace((copy) => gitIn(repo, cwd, ['config', '--file', copy, '--remove-section', `branch.${branch}`]));
    } finally {
      refLock.release();
    }
  } finally {
    config.release();
  }
}

/**
 * Whether the worktree record of the main checkout `repo_path` lists the directory `worktree_path`, and
 * that path is a directory, not a symlink. git lists the main checkout first, so it counts too. A record
 * can outlive its directory, so it proves nothing about what is at the path now (`isWorktree`). A failed
 * `git worktree list` is an error that names the repo.
 * @param {RepoContext} context
 */
function isRecorded({ repo, repo_path, worktree_path }) {
  if (!lstatSync(worktree_path, { throwIfNoEntry: false })?.isDirectory()) return false;
  const real = realpathSync(worktree_path);
  try {
    const linked = listWorktrees(repo_path, { detached: true, strict: true });
    return real === realpathSync(repo_path) || linked.some(({ path }) => path === real);
  } catch (error) {
    throw new Error(`${repo}: git worktree list: ${/** @type {Error} */ (error).message}`);
  }
}

/**
 * Whether the directory `worktree_path` is a worktree of its repo: it has its `.git` file, the record
 * lists it (`isRecorded`), and git, run in it, finds the main checkout's repository
 * (`--git-common-dir`) with the directory as the top of its work tree. A worktree removal that failed or
 * stopped partway can leave the directory without git's record of it, or without its `.git` file; then
 * it is not a worktree (F-183 Decision A4). A directory that replaced the worktree while the record
 * stayed is not one either: another repository has its own common directory, and an invalid `.git` file
 * makes git fail, which is an error that names the repo.
 * @param {RepoContext} context
 */
export function isWorktree(context) {
  const { repo, repo_path, worktree_path } = context;
  if (!existsSync(join(worktree_path, '.git')) || !isRecorded(context)) return false;
  const absolute = ['rev-parse', '--path-format=absolute', '--git-common-dir'];
  const [common, top] = gitIn(repo, worktree_path, [...absolute, '--show-toplevel']).split('\n');
  const own = gitIn(repo, repo_path, absolute);
  return realpathSync(common) === realpathSync(own) && realpathSync(top) === realpathSync(worktree_path);
}

/**
 * Remove the directory `dir` when it is empty; one that is gone or not empty stays, and so does a
 * file or a symlink at `dir`. `cleanup` and
 * `bl gc` remove an item's directory under the worktree root, `<worktrees>/<branch>`, with it.
 * @param {string} dir
 */
export function removeIfEmpty(dir) {
  try {
    rmdirSync(dir);
  } catch (error) {
    const { code } = /** @type {NodeJS.ErrnoException} */ (error);
    if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST' && code !== 'ENOTDIR') throw error;
  }
}

/**
 * Each repo's `HEAD`, status and uncommitted content. A repo whose worktree is
 * gone, or is no longer a worktree (`isWorktree`), has the `HEAD` `null` and an
 * empty status and content (F-183 Decision A4): a `cleanup` that crashed during
 * or after a worktree removal still runs again.
 * @param {readonly RepoContext[]} repos
 * @returns {RepoSnapshot[]}
 */
export const snapshot = (repos) =>
  repos.map((repo) =>
    isWorktree(repo)
      ? {
          repo: repo.repo,
          head: gitOut(repo.worktree_path, ['rev-parse', 'HEAD']),
          status: statusOf(repo),
          content: contentOf(repo.worktree_path),
        }
      : { repo: repo.repo, head: null, status: '', content: '' },
  );

/**
 * Whether a repo of `repos` has a `HEAD`, a status or an uncommitted content
 * that differs from the snapshot `before`, or is not in it.
 * @param {readonly RepoSnapshot[]} before
 * @param {readonly RepoContext[]} repos
 */
export function changed(before, repos) {
  return snapshot(repos).some((now) => {
    const then = before.find(({ repo }) => repo === now.repo);
    return then === undefined || then.head !== now.head || then.status !== now.status || then.content !== now.content;
  });
}

/**
 * Whether no repo of `repos` has an uncommitted change.
 * @param {readonly RepoContext[]} repos
 */
export const clean = (repos) => repos.every((repo) => statusOf(repo) === '');

/** Whether a merge is in progress in the worktree `cwd` of `repo`: it has a `MERGE_HEAD`. */
export const mergeInProgress = (/** @type {string} */ repo, /** @type {string} */ cwd) =>
  gitYes(repo, cwd, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']);

/**
 * An added conflict marker in a `git diff -U0` text: a `+<<<<<<<` or `+>>>>>>>` line, the seven
 * characters followed by a space or the line end. git writes all three markers for every
 * conflict, so the `=======` line, which a Markdown underline can be, is not needed.
 */
const ADDED_MARKER = /^\+(<{7}|>{7})( |$)/m;

/**
 * Whether every repo of `repos` is free of conflicts (F-183, "`conflict_free()`"): no merge in
 * progress, no unmerged index entries, and no conflict marker in what the branch changed since
 * the base tip that `join` recorded in `joined`. A repo with no `joined` entry is an error that
 * names it: `conflict_free()` then runs before `join`.
 * @param {readonly RepoContext[]} repos
 * @param {Readonly<Record<string, string>>} joined  repo name to the base tip B
 */
export function conflictFree(repos, joined) {
  // Every repo first: a conflict in an earlier repo must not hide a later repo's missing entry.
  for (const { repo } of repos) {
    if (!Object.hasOwn(joined, repo)) throw new Error(`${repo}: no joined base tip; conflict_free() runs after join`);
  }
  return repos.every(({ repo, worktree_path: cwd }) => {
    if (mergeInProgress(repo, cwd)) return false;
    if (gitIn(repo, cwd, ['ls-files', '-u']) !== '') return false;
    return !ADDED_MARKER.test(gitIn(repo, cwd, ['diff', '-U0', '--no-color', joined[repo]]));
  });
}
