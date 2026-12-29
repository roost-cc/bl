# bl

`bl` is a file-based backlog CLI. Themes, epics, features, components and stories are markdown
files with YAML frontmatter in one shared git repository, the **backlog**, kept beside the code
repositories it plans work for. `bl` creates and indexes them, checks them, and drives agent
sessions (Claude Code, Codex, Gemini, and `local`: Claude Code against a local model server) that
refine, implement, review and merge the work, each in its own git worktree.

## Install

`bl` needs Node.js 26 or later and git. npm builds the native module of `fs-ext`, so it also needs
a C++ compiler, make and Python 3. `bl` is not published to npm: install it from a clone.

```sh
git clone https://github.com/roost-cc/bl.git ~/src/bl
cd ~/src/bl
npm ci
npm run reinstall
bl --help
```

`npm run reinstall` installs a copy of the checkout as it is into npm's global prefix
(`npm prefix -g`). Run it again in the checkout after each pull to update the `bl` on your PATH.
Run it in the checkout directory, not with `npm --prefix`: that option makes the checkout npm's
prefix, and the script refuses it.

The script (`install/reinstall.js`) packs the checkout, adds the checkout's `package-lock.json` to
the package as `npm-shrinkwrap.json`, and runs `npm install -g` on the result. So the installed
`bl` has the dependency versions that the tests ran against: `npm install -g` ignores
`package-lock.json`. The script does not change the checkout.

`bl` is not installed with `npm link`. A link runs the checkout itself, so an edit, a branch
switch or a merge in the checkout changes the running `bl`.

To install the shell completion of `bl`, add one line to the shell's rc file. For bash, the line
goes in `~/.bashrc`. For zsh, it goes in `~/.zshrc`, after `compinit`:

```sh
eval "$(bl-complete --shell bash)"   # ~/.bashrc
eval "$(bl-complete --shell zsh)"    # ~/.zshrc, after compinit
```

The scripts are also files, `next/completions/bl.bash` and `next/completions/bl.zsh`. In the
installed copy they are under `$(npm root -g)/bl/`. The head of each file says how to install it
by hand.

## Pick up a newer seed

`bl-init <seed> [<dir>]` copies a seed's config into a backlog, and keeps a copy of the seed in
`.seed-base/`. A newer `bl` can bring a newer seed. `bl-reseed [<dir>]` merges it into the
backlog's config: it replaces each file that the shop did not edit, keeps each file that only the
shop edited, and merges each file that both changed. It makes no commit. Do these steps in order:

1. Run `npm run reinstall` in the bl checkout, so the `bl` on your PATH has the newer seed.
2. If other sessions use the backlog, clone the backlog and do the next steps in the clone.
   `bl-reseed` has no protection for other sessions, and a conflict stops every `bl` command
   until it is resolved.
3. Commit the backlog's config, so that `git diff` shows only what `bl-reseed` changed.
4. Run `bl-reseed` in the backlog. It prints one JSON line `{ path, result, message? }` per file
   that it changed or that needs you. `result` is `replaced`, `merged`, `added`, `deleted` or
   `conflict`. It exits 1 when there is a conflict.
5. Resolve each `conflict`. For conflict markers (labelled `shop`, `old seed` and `new seed`),
   edit the file to the text that you want, and remove the markers. For a file that the seed
   dropped and you edited, keep it or delete it. `bl` refuses to run while a prompt or a partial
   has a conflict marker.
6. Run `bl-validate`, and fix what it reports. It also finds what the new seed renamed or
   requires and your own files still lack. If the new seed changes an item definition, "When an
   item definition changes" below says what `bl` does with the items that exist, and how to fix
   each open item that `bl-validate` reports.
7. Review the change with `git diff`, and commit it, `.seed-base/` included.
8. If you worked in a clone, push the commit and pull it into the backlog that the sessions use.

If a run stops before its end, run `bl-reseed` again with the same `bl`: it finishes the run,
prints the same lines again, and leaves the same files as one run. If a newer `bl` is installed
before that, `bl-reseed` refuses to run: restore the backlog's files and `.seed-base/` with git,
remove `.bl/lock/reseed.pending`, and run it again. If a file changes while `bl-reseed` runs, the
file keeps the change and `bl-reseed` stops with an error: run it again.

If a file still has conflict markers and the new seed changed it, `bl-reseed` refuses to run and
names the file. Resolve the markers, then run it again.

A formatter must not change `.seed-base/` or `config/`. A formatted file no longer equals its
seed version, so `bl-reseed` reads it as a shop edit and merges it. If the backlog has a
formatter, exclude these two directories from it, for example in `.prettierignore`.

## When an item definition changes

An item definition is a file `config/items/<type>.yaml` of the backlog. A shop edits one in place,
or `bl-reseed` changes one. The items that exist at the change were written under the old
definition. In short:

1. A read never fails because an item differs from its definition.
2. A closed item stays as it was. No definition rule applies to it.
3. Work on an open item needs a correct item. `bl` refuses the work and lists the faults.
4. The edit commands work on an open item that has a fault. `bl` refuses one only for a fault
   that it adds.

An item **has a fault** when `bl-validate <id>` prints a record for it, and is **correct** when it
prints none. A **definition rule** is a rule whose result can change when the configuration
changes and the item's files and graph entries stay the same. An item is **closed** when its
status is in the `closed` list of its type.

### Closed items

A closed item never needs to match the current definition of its type. A change to an item
definition needs no change to a closed item. `bl` reads a closed item as it is, and `bl-validate`
does not report a closed item because it differs from its definition. A write that leaves the
item closed is checked with no definition rule, so you can still add a note to it, for example
with `bl item append <id> Notes <text>`.

### Open items that no longer match

For an open item that differs from its definition:

- Reads work: `bl list`, `bl view` and `bl item get`. `bl item get` gives a section that the
  document has, also one that the definition no longer has.
- `bl-validate` reports each fault, and the flow condition `item_valid()` is false for the item.
- No flow starts or goes on. `bl refine`, `bl run`, `bl resume` and every other command that
  starts a flow check the item and each open item under it, at any depth. If one of them has a
  fault, the command starts nothing, makes no commit, exits non-zero and lists the faults as
  `bl-validate <id>` prints them. So a flow does not start on a feature while an open story under
  it has a fault.
- Every write by work, such as `bl force` and `bl outcome`, is refused. The edit commands of
  "Commands that still work" below are not. `bl force` of a status that the type no longer gives
  is the one exception (see "The status" below).
- `bl rank` refuses to move the item. A neighbour of a moved item in the rank is not checked.
- `bl depend` refuses to add an entry while the gated item has a fault, or while the other item
  is open and has a fault. An entry on a closed item that differs is allowed, because the entry
  reads only its status.
- A change that closes the item is refused until the item is correct.
- A closed item that differs cannot be reopened until it is correct. Fix it while it is closed,
  where no definition rule applies, then reopen it.
- A new item must match the current definition. `bl new` with an open parent that has a fault
  is allowed: the new item must be correct, and the parent is not changed.

### Commands that still work

These commands work on an open item that has a fault, for you and for an agent:

- `bl item set`, `append`, `reset`, `check` and `uncheck`;
- `bl edit`, which also reports each fault;
- `bl sync --commit`;
- `bl attach` and `bl detach`;
- `bl depend --remove`.

Each one is refused only for a fault that it adds. A fault that the item had before does not stop
it. So you can fix an item that has several faults one step at a time, and `bl sync --commit`
still refuses a mistyped heading in a direct edit. A fault of a rule that is not a definition rule
refuses every write, as before.

### How to fix each kind of fault

| Fault                                                                   | Fixed with                                                                 |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| A missing section                                                       | `bl item set <id> <section> <text>`                                        |
| A renamed, removed, reordered or duplicate section                      | a direct edit of `index.md`, then `bl sync --commit`                       |
| A task list in the wrong shape                                          | `bl item set <id> <section> <text>`                                        |
| An attribute                                                            | a direct edit of `attributes.json`, then `bl sync --commit`                |
| A renamed parent slot                                                   | `bl detach <id> <parent>`, then `bl attach <id> <parent>`                  |
| A parent slot in the wrong shape (an id or a list)                      | `bl detach <id> <parent>`, then `bl attach <id> <parent>`                  |
| A parent of a type that its slot no longer takes                        | `bl detach <id> <parent>`, then `bl attach` of a parent of a type it takes |
| A parent slot that holds one parent fewer than its `min`                | `bl attach <id> <parent>`, with a parent of a type that it takes           |
| A parent slot that holds one parent more than its `max`                 | `bl detach <id> <parent>`                                                  |
| A parent that holds more children than its child limit                  | `bl detach <id> <parent>`, for one of its children                         |
| A slot fault that one `bl attach` or `bl detach` cannot fix (see below) | a direct edit of the containment graph file, then `bl sync --commit`       |
| A dependency entry under a status that the type no longer gives         | `bl depend --remove <id> <status> <other id>`                              |
| A status that the type no longer gives                                  | `bl force <id> /status <open status>`                                      |

A parent slot takes a list when its `max` is more than 1, and an id when it is 1. `bl attach`
writes the shape that the slot takes now.

`bl attach` and `bl detach` change a slot by one parent, and `bl` refuses a step that adds a fault.
A step adds one when it leaves the slot's count of parents out of the range of its `min` and `max`.
That happens in two cases:

- The slot needs a parent (its `min` is 1 or more), and the fix must take one out: a slot in the
  wrong shape, a parent of a type that the slot no longer takes, or a parent over its child limit.
  The `bl detach` of the first step leaves too few parents.
- The count is two or more out of the range. The step then gives a fault with another count.

In these cases, fix the slot in one step:

1. Edit the containment graph file that the fault names, for example `graphs/containment.json`. Its
   name comes from the containment graph in `backlog.yaml`, so a backlog can name it otherwise.
2. Commit it with `bl sync --commit -m <message> --item <id> --path <that file>`. That commit
   checks no graph entry.

`bl item` writes only the sections that the definition gives. So after a section is renamed, you
rename its heading by a direct edit. `bl` ships no program that brings open items in line after a
definition change. `bl-validate` lists the open items that have a fault, and you fix them with the
commands above.

### The rules that this covers

The definition rules are these. They compare an item with its type's definition, with the
task-list sections of its flows, or with `backlog.yaml`:

- the sections of `index.md`: an unknown, missing, duplicate or misordered section;
- the shape of a task list in a section that holds one;
- the attributes of `attributes.json`, against the attribute schema of the type;
- the `repos` attribute, against the repos of `backlog.yaml`;
- the parent slots of an item in the containment graph: the slot name, its shape, the types of
  its parents and the count of parents;
- the child limits of a parent;
- the status keys of an item's dependency entries: each must be a status of the item's type.

Every other rule applies to every item, open or closed, as before. Examples are a missing file, a
JSON file that does not parse, a document with no title, a containment cycle, a graph entry that
names an item that does not exist, and the item's own status.

### The status

The status decides whether an item is closed, so `bl` cannot leave it out of the checks. An item
definition must keep each status that an item of its type has. This rule is for the shop: `bl`
does not check it when the definition changes.

An item whose status its type no longer gives counts as open. `bl-validate` reports it as
`status`, and every write to it is refused until its status is one of its type's statuses.
`bl force <id> /status <an open status of the type>` moves it, also when the item has another
fault. A move to a closed status closes the item, so it needs a correct item. After the move to an
open status, the commands above fix the other faults.

To retire a status, do one of these:

- Move each item that has the status with `bl force <id> /status <new status>`, then remove the
  status from the definition.
- If the status is closed, keep it in the `closed` list, and change the flows so that none leads
  to it.

## Retire an item type

A retired item type takes no new items. To retire a type, set `retired: true` in its item
definition, `config/items/<type>.yaml`:

```yaml
type: batch
retired: true
```

`bl new` then makes no item of the type. `bl new --help` and the shell completion leave the type
out, and `bl new <type>` ends with an error that names the type and lists the types that `bl new`
makes.

Nothing else changes. The items of the type stay in the backlog, and every other command works on
them as before: `bl list`, `bl view`, `bl-validate`, `bl attach` and the type's flow, so an open
item can still run to its end. Keep the type's prefix in `id_prefixes`, its flow, and its entries
in `work_types` and in the graphs of `backlog.yaml`: `bl` reads the type's items through them.

To use the type again, delete the line.

The seed `roost` retires the story batch (`config/items/batch.yaml`). Put a set of stories that
must run and merge together under a feature: its refinement session takes stories that are
`draft` or `refined`. A shop that still wants batches deletes the line; `bl-reseed` takes that as
a shop edit.

## The layout

A workspace is one directory holding the backlog and the code repositories:

```
acme/
  backlog/          the backlog repo: backlog.json, stories/, components/, features/, themes/ …
  acme-web/         a code repo, registered in backlog.json "repos"
  worktrees/        where bl puts each unit's worktrees (backlog.json "worktrees")
```

`bl` finds the backlog by walking up from the current directory. In that directory and then in
each directory above it, bl looks for a subdirectory whose `backlog.json` has a `repos` key, and
the nearest one wins. Two at the same level are an error. Set `BL_BACKLOG_DIR` to the backlog
directory to use it from anywhere else, or to choose between two. Set `BL_CEILING_DIRECTORIES`,
as git's `GIT_CEILING_DIRECTORIES`, to directories the walk must not move up into: absolute paths
separated by `:`. bl passes the same directories to every git it starts, in
`GIT_CEILING_DIRECTORIES`. bl's test suite sets it to its own temp directory.

## `backlog.json`

The backlog's configuration. A minimal one:

```json
{
  "title": "Acme Backlog",
  "worktrees": "../worktrees",
  "agent": [{ "agent": "claude" }],
  "review_agent": [{ "agent": "codex" }],
  "effort": { "refine": "high", "review": "high", "default": "high" },
  "repos": {
    "acme-web": { "path": "../acme-web", "deployable": true, "update_tests": [] }
  }
}
```

- `title` names the backlog in the `index.md` that `bl sync` writes (default `Backlog`).
- `repos` registers each code repo, with its path relative to the backlog.
- `agent` and `review_agent` are the agent configurations, in order of preference, for
  implementing and for reviewing.
- `local` (optional) is the local server, today llama-server, that the `local` agent runs
  Claude Code against: `{ "url", "token" }`, two non-empty strings, no defaults. bl needs it
  only when a configuration names `local`. bl reads it from the top level only; a repo's
  `overrides` may not set it.
- `effort` is the effort level (`low`, `medium`, `high`, `xhigh` or `max`) of refine sessions,
  of review sessions, and of a story that sets no `effort:` of its own.
- `plugins`, `language_dispatch` and `forge` wire in formatters, linters, test commands and the
  forge (GitHub through `gh`, for example).
- `session_stack` (optional) points at your own guidance for a per-session stack of services,
  if your tests need one.

`bl agents` prints the full reference.

### Tab titles

Every `bl` command names the terminal tab, from start to exit: the tmux window under tmux, the
terminal's window title elsewhere. The title is rendered from the fields each code path sets
(`feature`, `story`, `status`, and `next`, the step that the operator does next), with the
format in `BL_TAB_TITLE`:

```sh
export BL_TAB_TITLE='{{feature}} : {{story}} : {{status}} {{next}}'   # the default
export BL_TAB_TITLE='{{story}} {{status}}'                            # shorter, no next step
export BL_TAB_TITLE=''                                                # titles off
```

A field that is not set renders as nothing, and the title is trimmed: `: S-210 : implement`
for a story with no feature, `F-123 :  : refine` for a feature.

Before it does anything else, `bl` sets a start title: the status is the command (`merge`,
`list` also for `bl ls`), with its subcommand for `task`, `inbox` and `block`
(`inbox done`), or `help` for `bl`, `bl help` and any `--help`. The feature and
story fields are the unit ids the arguments name (`bl run s34` shows `: S-34 : run`), and
several ids of one kind show as `2 features` or `3 stories`. A command that knows more, such as
`bl run` or `bl refine`, then sets its own status. `bl merge` shows its steps: `integrate`,
`test gate`, `pull` (each repo's main), `check` (the repo's `check` plugins),
`pre-push gate + push` (git runs the pre-push gate inside `git push`), `install` (the main
checkout's dependencies), `cleanup`, `sync` and `tag`. A fast command such as `bl list` ends at
once with `ended`.

When `bl` exits, the last title stays on the tab until the next `bl` in that window or you
replace it. A command that reaches an end state shows it with the next step, for example
`F-56 :  : clean → bl merge` or `F-56 :  : escalated → fix, --resume`. The end state stays even
when `bl` then exits non-zero, for example after an escalation. Any other exit sets the status
from the exit code: `ended` for 0, `interrupted` for Ctrl-C or SIGTERM, `failed (exit N)`
otherwise. Under tmux, `bl` leaves the window's automatic rename off;
`tmux set -w automatic-rename on` gives tmux's own name back.

A title is plain text: `bl` removes control characters from it, and under tmux it doubles each
`#`, so tmux shows `#{…}` and `#(…)` as typed. If tmux does not answer, `bl` waits for it for
1 s in all, and then sets no more titles in that process.

Two `bl` processes in one tmux window (split panes) write the same title, and the last write
wins. So a short `bl list` beside a long `bl merge` leaves `ended` on the tab until the merge's
next step sets its status.

`bl` sets `BL_TAB_TITLE=''` for every agent session, for the child processes that
`bl review` starts in parallel for several targets, and for every `bl` it starts for data:
the `bl sync` of a merge, the `bl new` of `bl side`, and the view of `bl top`. The shell
completions run `bl inbox --json` with it too. So only the `bl` you started renames the tab.

## Quickstart

```sh
mkdir -p ~/acme/backlog && cd ~/acme/backlog
git init -b main
echo '{ "title": "Acme Backlog" }' > backlog.json
bl init                                   # agent settings, allowed-tools.json, flow.json,
                                          # roadmap.md, priority.yaml
# register the code repo in backlog.json:
#   "repos": { "acme-web": { "path": "../acme-web", "deployable": true, "update_tests": [] } }
git add -A && git commit -m "chore: new backlog"

bl new --theme web --title "Web app" --brief acme-web/README.md
bl new --component --repo acme-web --title "Web app" --home
bl new C00 --title "Sign-in page" --points 3
bl list
bl sync
bl validate
```

From there: `bl refine S-1` makes a story ready, `bl run S-1` implements it on its own branch
and opens a pull request, and `bl merge S-1` merges it. Features group stories that ship
together (`bl new --feature`, `bl approve`, `bl run F-1`). `priority.yaml` is your one ranked
list of features and loose stories: `bl rank F-1 --top` stages an edit, `bl rank --commit`
commits the staged edits, `bl next`
prints the most important unit whose dependencies are met, and nothing automated ever writes it.

## Caveat: `gh auth git-credential`

Removing `gh` can break a setup that uses `gh auth git-credential` as git's credential helper:
`git push` and other authenticated git operations then fail until the helper is replaced. git
runs the helper itself, so a `git push` from an agent session authenticates through it too.
Before its first push, `bl` prints an advisory that names this section when it finds such a
helper in git's configuration.

### Migration recipe

Detect current credential helpers:

```bash
git config --get-regexp '^credential(\..*)?\.helper$'
```

Inspect both the global helper and any URL-scoped GitHub helper:

```bash
git config --global --get credential.helper
git config --global --get credential.https://github.com.helper
```

If either key resolves to `gh auth git-credential`, unset the `gh`-backed
helper before removing `gh`:

```bash
git config --global --unset credential.helper
git config --global --unset credential.https://github.com.helper
```

Install a replacement helper appropriate for the host:

```bash
# Portable plaintext store in ~/.git-credentials.
git config --global credential.helper store

# Linux desktop secret service, when git-credential-libsecret is installed.
git config --global credential.helper libsecret

# macOS keychain.
git config --global credential.helper osxkeychain
```

Verify from a repository you already have cloned and can push to:

```bash
git push --dry-run origin HEAD
```

If the dry run still reaches for the wrong helper, repeat the detection
command with `GIT_TRACE=1` to see which credential helper `git` invokes.

## Tests

The tests need these public tools:

- Node.js 26 or later, with npm.
- git and bash.
- `setsid` (util-linux).
- `ssh-keygen` (OpenSSH), for the signature tests.
- GNU `env` (coreutils 8.31 or later): the test wrapper uses `env --default-signal`. BSD and
  macOS `env` lack it.

```sh
npm ci
npm test
```

`npm test` runs the test script `test:next`, which writes a JUnit report and an LCOV coverage
report under `reports/`. It includes the test of `npm run reinstall`, which installs into a
temporary prefix and needs npm's cache or the network.

`.ci-cd.json` declares the script as the `integration` stage of a gate. Every command in it is a
plain shell command, so you can run each stage by hand. Roost's `ci` can run the file, but bl
does not need it.

## License

ISC. See `LICENSE.md`.
