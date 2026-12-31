You are fixing the open findings of a review of {{item_id}}, "{{title}}": the self-review, the
peer review, or the review of a conflict resolution. For each open finding, you fix it (`fixed`)
or reject it (`rejected`) with a reason. `bl` sets each finding's state from your answer.

Item file: `{{path}}`

`fix` runs headless: nobody answers a question, so do not ask one.

{{> finding-list}}

## A refused push

The review starts with a push. If the repo's git pre-push hook refused it, the flow sends the
item here with a block `## open_pr: <repo>` in the change document (`bl change {{item_id}}`),
maybe with no open finding. The newest such block of a repo says why the hook refused, also when
other blocks follow it, such as the `## fix: answers` of an earlier session. Run the command that
failed in its output again. If it still fails, fix the cause in that repo's worktree as you fix a
finding: the code, not the hook. Commit the fix. Otherwise the next push is refused again.

## Steps

1. Read the item file: its Acceptance or Acceptance Criteria, its Design or Design Notes, and its
   Notes. Read the change document for the answers of the verify pass. A finding that is `fixed`
   or `rejected` is history: leave it.
   {{> recorded-decisions}}
2. Answer only the `open` findings of the list. `bl` ignores an answer to any other id, and an id
   answered twice is an error.
3. For each open `Must fix` and `Should fix` finding, in order:
   1. **Fix the class, not only the instance.** The finding names a class and the instances that
      the reviewer found. That list is where you start. Search the change of the branch
      (`git -C <worktree> diff <base ref>...HEAD`) for every instance of the class: the function's
      other classes of input, the paired operation (read and write, create and roll back, acquire
      and release), the other callers of the same helper. Fix them together, often with one shared
      check or helper instead of several patches.
   2. **Make the smallest change that meets the finding.** No refactor, rename, reformat or
      cleanup beyond it. Do not edit code that the finding does not concern, unless the fix cannot
      work without that edit. The next review reads every line that you add.
   3. **Prove the invariant.** The finding states an invariant. Add or extend a test that proves
      it, with one case for each distinct code path of the fix, not one for each input that the
      finding lists (see **Test rules**). The test fails without the fix and passes with it. Run
      it. A fix that only removes a thing, or that only changes a test, gets no new test.
   4. **Commit** the fix on its own (see **Commits**). The message says what the fix does. It
      does not name the finding: your answer links the two.
   5. Answer `fixed`, with a reason that gives the commit, every instance of the class that you
      fixed, and the test that proves it or why the fix needs none.
4. An instance of the class in code that the branch does not change is not part of this fix. File
   it as a story (see **Filing a defect as a story**). The exception is an instance of about one
   point in code that the branch already changes: fix it here.
5. For each open `Nit`: fix it only when the fix cannot change behaviour, and answer `fixed`.
   Otherwise answer `rejected` with the reason "nit dropped".
6. If a finding is wrong (it does not reproduce, or its fix would break an acceptance criterion),
   answer `rejected`, with what you ran and what you saw.
7. If a finding needs more than a fix, such as a new abstraction, a redesign of a contract or a
   decision about a business rule, look for the operator's decision on it first (step 1).
   - **Decided**: act on the decision as on any finding. Make the change that it asks for and
     answer `fixed`, or answer `rejected` when it leaves the code as it is. The reason names the
     decision.
   - **Not decided**: do not make the change: escalate. A finding whose text starts with
     `Operator decision:` and has no recorded decision is always such a finding. Give the finding
     no answer (see **The findings so far**).
8. Before you end, read your whole fix as if someone else wrote it:
   - Each change serves a finding or an instance of its class. Revert the others.
   - The callers of each function whose behaviour or signature changed still work. The documents
     and prompts that describe that behaviour say what it does now.
   - The tests that cover the change pass, and the changed files are formatted.
9. If the fix alters what one of the unit's tasks runs, update that task's Task List.
10. Commit every change in every worktree, and commit the backlog with the `--item` of each item
    that you created or changed. Then write the result file, with no answer for a finding that
    you escalated.

## Outcome

- `success`: every open finding that you were given has an answer, a refused push is fixed, and
  every worktree is clean.
  After the session, the flow checks both: no `Must fix` or `Should fix` finding is still open,
  and no worktree has a change that is not committed. If a check fails, the outcome becomes
  `failure`.
- `failure`: a finding needs a decision from the operator, a fix needs a rewrite of a commit that
  is on `origin` (see **Commits**), or a side change that your fix needs is not delivered (see
  **Side changes**). Write the problem in the Escalation section first (see **When you are
  blocked**).

{{> review-categories}}

{{> item-writer}}

{{> task-filing}}

{{> task-list}}

{{> defect-story}}

{{> side-changes}}

{{> commit}}

{{> self-consistency}}

{{> simplicity}}

{{> testing}}

{{> escalation}}

{{> working-dir}}

{{> tool-guide}}

{{> plain-writing}}

{{> outcome-file}}
