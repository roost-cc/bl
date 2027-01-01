#!/usr/bin/env bash
# node-test.sh <name> <file or glob>... — the one runner of bl's node:test
# suites. It runs `node --test` on the files through without-repo-env.sh, at the
# concurrency BL_TEST_CONCURRENCY (default 8), with coverage on. The spec report
# goes to stdout, the JUnit report to reports/<name>.xml and the LCOV report to
# reports/<name>.lcov.
#
# Coverage counts bl's own files only: the test files, test/, next/test/ and
# node_modules/ are left out, and so are the scripts that tests write to temp directories.
# The reporter flags come before the files: `node --test` ignores a reporter
# flag after them.
#
# --disable-warning=MaxListenersExceededWarning: with the three reporters, Node
# adds 11 `end` listeners to its own TestsStream, one more than the default
# limit of 10, and prints this warning at every run. It is not a leak. Node
# copies the flag to the process of each test file, so the warning type is
# off there too. A process that a test starts does not get the flag.
#
# --import no-force-color.js: on a terminal, `node --test` sets FORCE_COLOR=1
# in each test file's process, after without-repo-env.sh ran, so the wrapper
# cannot remove it. The module removes it in each test file's process, so a
# test and its children print the same output on a terminal as in a pipe. The
# runner's report keeps its colors.
set -euo pipefail
name=$1
shift
# The real path: Node reports coverage by real path, so a symlinked checkout
# would match no include pattern.
root=$(cd "$(dirname "$0")/../.." && pwd -P)
# The patterns are globs, so a glob character in the path must not act as one.
# A one-character class ([[], [*]) matches the character itself. A comma
# becomes ?, because Node's glob expands "{a,b}" before it reads the classes.
glob=$(printf '%s\n' "$root" | sed 's/[[*?({]/[&]/g; s/,/?/g')
cd "$root"
mkdir -p reports
exec bash test/helpers/without-repo-env.sh node --test \
  --disable-warning=MaxListenersExceededWarning \
  --import ./test/helpers/no-force-color.js \
  --test-concurrency="${BL_TEST_CONCURRENCY:-8}" \
  --experimental-test-coverage \
  --test-coverage-include="$glob/**" \
  --test-coverage-exclude='**/*.test.js' \
  --test-coverage-exclude="$glob/test/**" \
  --test-coverage-exclude="$glob/next/test/**" \
  --test-coverage-exclude="$glob/node_modules/**" \
  --test-reporter=spec --test-reporter-destination=stdout \
  --test-reporter=junit --test-reporter-destination="reports/$name.xml" \
  --test-reporter=lcov --test-reporter-destination="reports/$name.lcov" \
  "$@"
