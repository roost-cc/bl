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
# Each run writes its reports in a directory of its own under reports/ and
# renames them into place when node ends. Node's reporters open their files at
# the start and write the coverage only at the end, so two runs in one checkout
# that wrote to the same paths would leave the first run with the second run's
# unfinished files: a JUnit report that holds only its header, and an empty
# LCOV report.
#
# --disable-warning=MaxListenersExceededWarning: with the three reporters, Node
# adds 11 `end` listeners to its own TestsStream, one more than the default
# limit of 10, and prints this warning at every run. It is not a leak. Node
# copies the flag to the process of each test file, so the warning type is
# off there too. A process that a test starts does not get the flag.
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
run=$(mktemp -d "reports/.run-$name.XXXXXX")
trap 'rm -rf "$run"' EXIT
status=0
bash test/helpers/without-repo-env.sh node --test \
  --disable-warning=MaxListenersExceededWarning \
  --test-concurrency="${BL_TEST_CONCURRENCY:-8}" \
  --experimental-test-coverage \
  --test-coverage-include="$glob/**" \
  --test-coverage-exclude='**/*.test.js' \
  --test-coverage-exclude="$glob/test/**" \
  --test-coverage-exclude="$glob/next/test/**" \
  --test-coverage-exclude="$glob/node_modules/**" \
  --test-reporter=spec --test-reporter-destination=stdout \
  --test-reporter=junit --test-reporter-destination="$run/$name.xml" \
  --test-reporter=lcov --test-reporter-destination="$run/$name.lcov" \
  "$@" || status=$?
# A report that this run did not write removes the older one: no report of an
# earlier run stays in its place.
for report in "$name.xml" "$name.lcov"; do
  if [ -f "$run/$report" ]; then
    mv -f "$run/$report" "reports/$report"
  else
    rm -f "reports/$report"
  fi
done
exit "$status"
