#!/usr/bin/env bash
# E2E lifecycle test (no git involved):
#   scaffold backlog → bl new → edit body → bl done → bl sync.
# Asserts the story stays where it is with status done (F-49 D3), and that the
# root page (`bl view`) does not list it.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
source "$SCRIPT_DIR/../helpers/tempdir.sh"

mk_temp_backlog

# --- bl new -----------------------------------------------------------------

INDEX_REL=$("$BL" new C00 --title "Lifecycle Story" --points 1 2>/dev/null)
INDEX_ABS="$TMPDIR_ROOT/$INDEX_REL"
if [[ -f "$INDEX_ABS" ]]; then pass; else fail "bl new did not create $INDEX_ABS"; fi

# --- Edit body in place -----------------------------------------------------

printf '\n## Notes\n\nManual body edit.\n' >> "$INDEX_ABS"

# --- bl done ----------------------------------------------------------------

"$BL" done S-1 deadbeef >/dev/null 2>&1
ARCHIVED="$INDEX_ABS"
if [[ -f "$ARCHIVED" ]]; then pass; else fail "the done story should stay at $INDEX_REL"; fi
if [[ ! -e "$TMPDIR_ROOT/stories/.completed" ]]; then pass; else fail "bl done should move nothing to .completed/"; fi

# bl status reads the status from the story's transitions. No pipe into
# `grep -q`: grep stops at the first match, and with pipefail a writer killed
# by SIGPIPE fails the check.
STATUS=$("$BL" status S-1)
if grep -q '^status: done ' <<<"$STATUS"; then pass; else fail "bl status S-1 should say status: done"; fi
if grep -q '^commit: deadbeef' "$ARCHIVED"; then pass; else fail "archived story missing commit"; fi

# Body edit should still be there.
if grep -q 'Manual body edit' "$ARCHIVED"; then pass; else fail "body edit was lost during done"; fi

# --- bl sync (idempotent after done) ----------------------------------------

"$BL" sync >/dev/null 2>&1
"$BL" sync >/dev/null 2>&1   # second run must be a no-op

# The root page should not render completed stories or carry a Completed
# section — those tables were dropped in S-395. sync writes no index.md: bl
# view renders the page.
ROOT_PAGE=$("$BL" view)
if [[ "$ROOT_PAGE" == *Priority* ]]; then pass; else fail "bl view should print the root page"; fi
if grep -q '^## Completed' <<<"$ROOT_PAGE"; then
  fail "root page should not contain a ## Completed heading"
else
  pass
fi
if grep -q 'S-1.*Lifecycle Story' <<<"$ROOT_PAGE"; then
  fail "root page should not list completed S-1 Lifecycle Story"
else
  pass
fi

summary_and_exit
