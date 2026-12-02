/**
 * git-forms.js — which git commands change state (F-175 D1, Decision A3).
 *
 * The one list of git forms in `next/`. The command history recorder
 * (`command-history.js`) records a git child when `recordsGit` says that its
 * form changes the state of a repository (`history.md`, "What is recorded"):
 * its subcommand is in `GIT_STATE`, and, without the options that only shape
 * a listing (`GIT_LIST_OPTIONS`), the subcommand with its next word is not a
 * read form in `GIT_READS` and the whole command is not a read in
 * `GIT_READ_COMMANDS`. A subcommand that is not in `GIT_STATE` (`status`,
 * `log`, `rev-parse`, `cat-file`, `merge-file`) is a read. The old one-key
 * read `git config <name>` is recorded, because its words are those of the
 * write `git config <name> <value>` with any name; `next/` reads config with
 * `--get` and `--default`.
 *
 * The lists come from today's guard, `test/unit/backlog-write-guard.test.js`
 * (`gitCall`), with read forms added: `config --default` (`ssh-signature.js`
 * reads `user.signingKey` with it), the bare and option read forms of
 * `branch`, `tag`, `remote`, `symbolic-ref`, `config` and `stash`, and the
 * listing options (F-175 review). That test keeps its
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
 * The options of a subcommand in `GIT_STATE` that only shape or scope what
 * it prints, and go with a read and a write alike: `git branch -v` lists the
 * branches, `git branch -v x` makes one. `recordsGit` leaves them out before
 * it looks for a read form, so `branch --sort=refname` is the read `branch`
 * and `config --name-only --list` is the read `config --list`. An option in
 * `valued` takes the next word as its value unless it has `=value`
 * (`--sort refname`). Short flags written as one word (`-av`) are left out
 * too.
 * @type {Record<string, { flags: Set<string>, valued: Set<string> }>}
 */
export const GIT_LIST_OPTIONS = {
  branch: {
    flags: new Set([
      '-a',
      '--all',
      '-r',
      '--remotes',
      '-v',
      '-vv',
      '--verbose',
      '-q',
      '--quiet',
      '-i',
      '--ignore-case',
      '--omit-empty',
      '--color',
      '--no-color',
      '--column',
      '--no-column',
      '--abbrev',
      '--no-abbrev',
    ]),
    valued: new Set(['--sort', '--format']),
  },
  tag: {
    flags: new Set(['-i', '--ignore-case', '--omit-empty', '--color', '--no-color', '--column', '--no-column']),
    valued: new Set(['--sort', '--format']),
  },
  remote: { flags: new Set(['-v', '--verbose']), valued: new Set() },
  'symbolic-ref': { flags: new Set(['-q', '--quiet', '--short', '--recurse', '--no-recurse']), valued: new Set() },
  config: {
    flags: new Set([
      '--global',
      '--system',
      '--local',
      '--worktree',
      '--show-origin',
      '--show-scope',
      '--name-only',
      '-z',
      '--null',
      '--includes',
      '--no-includes',
      '--bool',
      '--int',
      '--bool-or-int',
      '--path',
      '--expiry-date',
    ]),
    valued: new Set(['-f', '--file', '--blob', '--type']),
  },
};

/**
 * The read forms of subcommands in `GIT_STATE`, as the subcommand and its
 * next word after the `GIT_LIST_OPTIONS`: `git worktree list` changes
 * nothing. An option word is matched without its `=value`
 * (`branch --contains=main` is `branch --contains`), and `tag -n<num>` is
 * `tag -n`. Only an option that
 * makes git list or read whatever follows is here.
 */
export const GIT_READS = new Set([
  'worktree list',
  'remote get-url',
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
  'config --get-urlmatch',
  'config --get-color',
  'config --get-colorbool',
  'config --list',
  'config -l',
  'config --default',
  'config get',
  'config list',
  'stash list',
  'stash show',
  'tag --list',
  'tag -l',
  'tag -n',
  'tag -v',
  'tag --verify',
  'tag --contains',
  'tag --no-contains',
  'tag --merged',
  'tag --no-merged',
  'tag --points-at',
]);

/**
 * Whole commands of subcommands in `GIT_STATE` that read, after the
 * `GIT_LIST_OPTIONS`, where a longer command with the same words writes:
 * bare `git branch` lists the branches, `git branch x` makes one;
 * `git symbolic-ref HEAD` reads HEAD, `git symbolic-ref HEAD refs/heads/x`
 * sets it.
 */
export const GIT_READ_COMMANDS = new Set(['branch', 'tag', 'remote', 'symbolic-ref HEAD']);

/** Git's global options that take the next argument as their value (`git -C dir status`). */
const GIT_VALUE_OPTIONS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);

/**
 * Whether `git …args` changes state, and so is recorded: git's global options
 * are skipped, then the subcommand must be in `GIT_STATE`. Without its
 * `GIT_LIST_OPTIONS`, the subcommand with its next word must not be in
 * `GIT_READS`, and the command from the subcommand on must not be in
 * `GIT_READ_COMMANDS`. No subcommand is a read.
 * @param {readonly string[]} args  the arguments after `git`
 * @returns {boolean}
 */
export function recordsGit(args) {
  let i = 0;
  while (args[i]?.startsWith('-')) i += GIT_VALUE_OPTIONS.has(args[i]) ? 2 : 1;
  const sub = args[i];
  if (sub === undefined || !GIT_STATE.has(sub)) return false;
  const words = withoutListOptions(sub, args.slice(i + 1));
  const form = words[0]?.split('=')[0].replace(/^-n\d+$/, '-n');
  return !GIT_READS.has(`${sub} ${form}`) && !GIT_READ_COMMANDS.has([sub, ...words].join(' '));
}

/**
 * `words`, the arguments after the subcommand `sub`, without its
 * `GIT_LIST_OPTIONS` and their values. The words from `--` on are kept.
 * @param {string} sub
 * @param {readonly string[]} words
 * @returns {string[]}
 */
function withoutListOptions(sub, words) {
  const { flags, valued } = GIT_LIST_OPTIONS[sub] ?? { flags: new Set(), valued: new Set() };
  const kept = [];
  for (let j = 0; j < words.length; j++) {
    const word = words[j];
    if (word === '--') return [...kept, ...words.slice(j)];
    const name = word.split('=')[0];
    if (valued.has(name)) j += word.includes('=') ? 0 : 1;
    else if (!flags.has(name) && !isFlagBundle(word, flags)) kept.push(word);
  }
  return kept;
}

/**
 * Whether `word` is short flags written as one word, each in `flags`
 * (`branch -av` is `branch -a -v`).
 * @param {string} word
 * @param {Set<string>} flags
 */
const isFlagBundle = (word, flags) =>
  /^-[a-zA-Z]{2,}$/.test(word) && [...word.slice(1)].every((c) => flags.has(`-${c}`));
