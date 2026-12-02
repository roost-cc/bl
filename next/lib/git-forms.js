/**
 * git-forms.js — which git commands change state (F-175 D1, Decision A3).
 *
 * The one list of git forms in `next/`. The command history recorder
 * (`command-history.js`) records a git child when `recordsGit` says that its
 * form changes the state of a repository (`history.md`, "What is recorded"):
 * its subcommand is in `GIT_STATE`, and the subcommand with its next word is
 * not a read form in `GIT_READS`. A subcommand that is not in `GIT_STATE`
 * (`status`, `log`, `rev-parse`, `cat-file`, `merge-file`) is a read.
 *
 * The lists come from today's guard, `test/unit/backlog-write-guard.test.js`
 * (`gitCall`), with one read form added, `config --default`
 * (`ssh-signature.js` reads `user.signingKey` with it). That test keeps its
 * own copy, because `src/` and its tests are frozen and `next/` imports
 * nothing from `src/`; the cutover (F-146) deletes that copy with `src/`.
 */

/** The git subcommands that can change a repository's index, working tree, refs or config. */
export const GIT_STATE = new Set([
  'add',
  'commit',
  'checkout',
  'switch',
  'restore',
  'reset',
  'rebase',
  'merge',
  'pull',
  'push',
  'fetch',
  'stash',
  'rm',
  'mv',
  'clean',
  'cherry-pick',
  'revert',
  'am',
  'apply',
  'tag',
  'branch',
  'worktree',
  'config',
  'update-ref',
  'update-index',
  'read-tree',
  'symbolic-ref',
  'init',
  'clone',
  'remote',
]);

/** The read forms of subcommands in `GIT_STATE`: `git worktree list` changes nothing. */
export const GIT_READS = new Set([
  'worktree list',
  'remote get-url',
  'remote -v',
  'branch --show-current',
  'branch --list',
  'config --get',
  'config --get-all',
  'config --get-regexp',
  'config --list',
  'config --default',
  'stash list',
  'tag --list',
]);

/** Git's global options that take the next argument as their value (`git -C dir status`). */
export const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);

/**
 * Whether `git …args` changes state, and so is recorded: git's global options
 * are skipped, then the subcommand must be in `GIT_STATE` and the subcommand
 * with its next word must not be in `GIT_READS`. No subcommand is a read.
 * @param {readonly string[]} args  the arguments after `git`
 * @returns {boolean}
 */
export function recordsGit(args) {
  let i = 0;
  while (args[i]?.startsWith('-')) i += GIT_VALUE_OPTIONS.has(args[i]) ? 2 : 1;
  const sub = args[i];
  if (sub === undefined) return false;
  return GIT_STATE.has(sub) && !GIT_READS.has(`${sub} ${args[i + 1]}`);
}
