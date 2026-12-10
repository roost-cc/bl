#!/usr/bin/env bash
# node-test.sh <name> <file or glob>... — the one runner of bl's node:test
# suites (F-218 Design §2). It runs `node --test` on the files through
# without-repo-env.sh, at the concurrency BL_TEST_CONCURRENCY (default 8), with
# coverage on. The spec report goes to stdout, the JUnit report to
# reports/<name>.xml and the LCOV report to reports/<name>.lcov.
#
# Coverage counts bl's own files only: the test files, test/, next/test/ and
# node_modules/ are left out, and so are the scripts that tests write to temp directories.
# The reporter flags come before the files: `node --test` ignores a reporter
# flag after them.
set -euo pipefail
name=$1
shift
# The real path: Node reports coverage by real path, so a symlinked checkout
# would match no include pattern.
root=$(cd "$(dirname "$0")/../.." && pwd -P)
cd "$root"
mkdir -p reports
exec bash test/helpers/without-repo-env.sh node --test \
  --test-concurrency="${BL_TEST_CONCURRENCY:-8}" \
  --experimental-test-coverage \
  --test-coverage-include="$root/**" \
  --test-coverage-exclude='**/*.test.js' \
  --test-coverage-exclude="$root/test/**" \
  --test-coverage-exclude="$root/next/test/**" \
  --test-coverage-exclude="$root/node_modules/**" \
  --test-reporter=spec --test-reporter-destination=stdout \
  --test-reporter=junit --test-reporter-destination="reports/$name.xml" \
  --test-reporter=lcov --test-reporter-destination="reports/$name.lcov" \
  "$@"
