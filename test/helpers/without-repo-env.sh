#!/usr/bin/env bash
# Run "$@" without git's repository variables (`git rev-parse --local-env-vars`:
# GIT_DIR, GIT_INDEX_FILE, GIT_WORK_TREE, ...). Git exports GIT_DIR to a
# pre-push hook in a linked worktree, and the pre-push gate runs the suite.
# With it set, every git call a test makes in its temp repo acts on that
# worktree's repo instead (S-1330).
#
# Also run it without tmux's variables and bl's title variables (S-1388). A
# test `bl` that inherited TMUX and BL_TMUX_WINDOW_ID renamed the operator's
# real tmux window and left its title there. BL_TAB_TITLE is
# unset, not emptied, so tests see the default format.
#
# Also run it without BL_BACKLOG_DIR, and refuse a temporary directory inside a
# git repository (S-1394). A review session ran the suite with TMPDIR inside
# the backlog's working tree: git in a test's temp dir found the real
# backlog's .git, and the tests took its main sync lock and pushed to its
# origin. A test that does not set BL_BACKLOG_DIR itself would act on the
# backlog it inherited.
#
# Also run it without BL_ITEM and BL_BOX (S-2134): `bl new` logs them in the item
# that it makes, so a test in an agent session would log the session's item.
#
# Also run it in a temp directory of its own (S-1392). TMPDIR names a new
# bl-test-XXXXXX directory, so every mktemp, os.tmpdir() and bl process of the
# suite writes inside it, and the wrapper removes it when "$@" ends, also on
# SIGINT, SIGTERM or SIGHUP. A suite run then leaves /tmp as it found it.
# CLAUDE_CONFIG_DIR, where the claude provider writes its settings, is a
# directory inside it. BL_CEILING_DIRECTORIES names it too, so bl's walk for
# a backlog never looks above it (S-1155). "$@" runs as a child, not by exec,
# so that the EXIT trap can run. The child runs in the background and the
# wrapper waits for it, so a signal to the wrapper's pid alone runs its trap
# at once. The trap sends the signal on to the child and waits for it before
# the EXIT trap removes the directory. bash makes a background child ignore
# SIGINT and SIGQUIT, and `env --default-signal=INT,QUIT` gives them back;
# `<&0` keeps its stdin, which bash would set to /dev/null.
#
# A process of the suite can outlive "$@": a detached child of a test, or a
# file process of a `node --test` that crashed, which still writes its
# coverage. Such a writer makes the directory again after an `rm -rf`, and the
# directory then stays in /tmp (about 1 GB a run). So the EXIT trap first
# waits, for at most 10 s, until no process has this TMPDIR in its
# environment (Linux /proc). The wrapper's own /proc environ is the one it was
# started with, which does not hold it.
#
# Requires GNU env (coreutils 8.31 or later) for --default-signal. BSD and
# macOS env lack it, so there every suite fails at once; install coreutils
# and put its env first on PATH.
# shellcheck disable=SC2046 # one variable name per word
unset $(git rev-parse --local-env-vars)
unset TMUX TMUX_PANE BL_TMUX_WINDOW_ID BL_TAB_TITLE BL_BACKLOG_DIR BL_ITEM BL_BOX
# The temporary directory the wrapper inherits: os.tmpdir(), which
# test/helpers/tempdir.js uses (TMPDIR, else /tmp). mktemp takes the same one,
# and the suite's own directory below is made inside it.
dir=$(node -p 'os.tmpdir()')
if git -C "$dir" rev-parse --git-dir >/dev/null 2>&1; then
  # Inside a .git directory there is no top level; name the git dir instead.
  repo=$(git -C "$dir" rev-parse --show-toplevel 2>/dev/null) ||
    repo=$(git -C "$dir" rev-parse --absolute-git-dir)
  {
    echo "Error: the temporary directory $dir is inside the git repository $repo."
    echo "A test that runs git there would act on that repository."
    echo "Unset TMPDIR, or set it to a directory outside every git repository."
  } >&2
  exit 1
fi
TMPDIR=$(mktemp -d -t bl-test-XXXXXX) || exit 1
export TMPDIR
# bl's walk for a backlog stops below the suite's directory (S-1155), so no test
# finds a backlog outside it, real or another suite's.
export BL_CEILING_DIRECTORIES="$TMPDIR"
child=
pending=()
# remove_tmpdir: wait until no process of the suite is left, then remove TMPDIR.
# grep runs without TMPDIR, so it does not find itself.
remove_tmpdir() {
  local i
  for ((i = 0; i < 100; i++)); do
    env -u TMPDIR grep -qszxF "TMPDIR=$TMPDIR" /proc/[0-9]*/environ || break
    sleep 0.1
  done
  rm -rf -- "$TMPDIR"
}
trap remove_tmpdir EXIT
# stop SIG STATUS: send SIG to the child, wait for it, and exit with STATUS.
# Before `child` is set, only record the signal: the child may already run,
# and the line after `child=$!` stops it.
stop() {
  if [[ -z "$child" ]]; then
    pending=("$1" "$2")
    return
  fi
  # Until the child runs exec, it is a copy of this shell: it still has these
  # traps (or ignores SIGINT), and it can lose the signal. While its command
  # line is still the wrapper's own (Linux /proc), wait for the exec, and give
  # env time to restore SIGINT, before the signal goes out.
  if cmp -s "/proc/$$/cmdline" "/proc/$child/cmdline"; then
    while cmp -s "/proc/$$/cmdline" "/proc/$child/cmdline"; do sleep 0.01; done
    sleep 0.01
  fi
  kill -s "$1" "$child" 2>/dev/null
  wait "$child"
  exit "$2"
}
trap 'stop INT 130' INT
trap 'stop TERM 143' TERM
trap 'stop HUP 129' HUP
CLAUDE_CONFIG_DIR=$(mktemp -d) || exit 1
export CLAUDE_CONFIG_DIR
env --default-signal=INT,QUIT "$@" <&0 &
child=$!
if ((${#pending[@]})); then stop "${pending[@]}"; fi
wait "$child"
