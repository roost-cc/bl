/**
 * git-forms.js — which git commands change state (F-175 D1, Decision A3).
 *
 * The one list of git forms in `next/`. The command history recorder
 * (`command-history.js`) records a git child when `recordsGit` says that its
 * form changes the state of a repository (`history.md`, "What is recorded"):
 * its subcommand is in `GIT_STATE`, the subcommand with its next word is
 * not a read form in `GIT_READS`, and the whole command is not a read in
 * `GIT_READ_COMMANDS`. A subcommand that is not in `GIT_STATE` (`status`,
 * `log`, `rev-parse`, `cat-file`, `merge-file`) is a read. The old one-key
 * read `git config <name>` is recorded, because its words are those of the
 * write `git config <name> <value>` with any name; `next/` reads config with
 * `--get` and `--default`.
 *
 * The lists come from today's guard, `test/unit/backlog-write-guard.test.js`
 * (`gitCall`), with read forms added: `config --default` (`ssh-signature.js`
 * reads `user.signingKey` with it), the bare and option read forms of
 * `branch`, `tag`, `remote` and `symbolic-ref` (F-175 review). That test keeps its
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

/**
 * The read forms of subcommands in `GIT_STATE`, as the subcommand and its
 * next word: `git worktree list` changes nothing. An option word is matched
 * without its `=value` (`branch --contains=main` is `branch --contains`).
 * Only an option that makes git list whatever follows is here: an option
 * such as `branch -v` or `tag --sort` also goes with a write
 * (`git branch -v x` makes a branch), so it is a read only as a whole
 * command in `GIT_READ_COMMANDS`.
 */
export const GIT_READS = new Set([
  'worktree list',
  'remote get-url',
  'remote -v',
  'remote show',
  'branch --show-current',
  'branch --list',
  'branch -l',
  'branch --contains',
  'branch --no-contains',
  'branch --merged',
  'branch --no-merged',
  'branch --points-at',
  'config --get',
  'config --get-all',
  'config --get-regexp',
  'config --list',
  'config --default',
  'config get',
  'config list',
  'stash list',
  'tag --list',
  'tag -l',
  'tag -n',
  'tag --contains',
  'tag --no-contains',
  'tag --merged',
  'tag --no-merged',
  'tag --points-at',
]);

/**
 * Whole commands of subcommands in `GIT_STATE` that read, where a longer
 * command with the same words writes: bare `git branch` lists the branches,
 * `git branch x` makes one; `git symbolic-ref HEAD` reads HEAD,
 * `git symbolic-ref HEAD refs/heads/x` sets it.
 */
export const GIT_READ_COMMANDS = new Set([
  'branch',
  'branch -a',
  'branch --all',
  'branch -r',
  'branch --remotes',
  'branch -v',
  'branch -vv',
  'branch --verbose',
  'tag',
  'remote',
  'remote --verbose',
  'symbolic-ref HEAD',
  'symbolic-ref --short HEAD',
  'symbolic-ref -q HEAD',
  'symbolic-ref --quiet HEAD',
]);

/** Git's global options that take the next argument as their value (`git -C dir status`). */
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);

/**
 * Whether `git …args` changes state, and so is recorded: git's global options
 * are skipped, then the subcommand must be in `GIT_STATE`, the subcommand
 * with its next word must not be in `GIT_READS`, and the command from the
 * subcommand on must not be in `GIT_READ_COMMANDS`. No subcommand is a read.
 * @param {readonly string[]} args  the arguments after `git`
 * @returns {boolean}
 */
export function recordsGit(args) {
  let i = 0;
  while (args[i]?.startsWith('-')) i += GIT_VALUE_OPTIONS.has(args[i]) ? 2 : 1;
  const sub = args[i];
  if (sub === undefined) return false;
  return (
    GIT_STATE.has(sub) &&
    !GIT_READS.has(`${sub} ${args[i + 1]?.split('=')[0]}`) &&
    !GIT_READ_COMMANDS.has(args.slice(i).join(' '))
  );
}
