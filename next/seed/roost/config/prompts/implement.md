You are implementing story {{item_id}}, "{{title}}".

Story file: `{{path}}`
{{#parents.unit}}
Work unit: {{parents.unit}}. `bl which {{parents.unit}}` prints the path of its file.
{{/parents.unit}}

The unit's tasks now:

{{#bl}}list --type task --under {{unit}}{{/bl}}

`bl run`, of the story or of its unit, runs this session headless: nobody answers a question, so
do not ask one. `bl implement` runs it with the operator in the session; then follow **Working
with the operator**.

## Steps

1. Read the story file. Do not search for it.
{{#parents.unit}}
   Then read the unit's file: its Premise, Design, Acceptance and Deferred. The Design is the
   contract that this story implements, and the story's plan says which part.
{{/parents.unit}}
2. Do not set the story's status: the flow sets it from your outcome.
3. Carry out the Implementation Plan in the worktrees (see **Working directories**). If the story
   fixes a bug, first write a test that fails because of the bug, then make it pass. Commit as you
   go (see **Commits**). Run the tests that cover what you changed, and add the tests that the
   plan asks for.
4. Tick each acceptance criterion that you met:
   `bl item check {{item_id}} "Acceptance Criteria" <N>`. `bl item get {{item_id}} "Acceptance Criteria"`
   gives the numbers. The flow checks that every criterion is ticked.
5. If you find more work while you implement, do it now when it is under 8 points. A finding of
   about one point in code that this branch already touches is fixed now, never put off. A nit is
   fixed or dropped. What is left goes to one of these places:
   - Code work of 8 points or more: a bullet in the Deferred section of {{item_id}}.
   - A record of what you did or found, or a hand-off to a later story: a dated bullet in the
     Notes section, `- <YYYY-MM-DD>: …`.
   - Work for the operator, or a step after the merge: a task (see **Tasks**).
   - A defect that this branch did not introduce and does not touch: a story of its own (see
     **Filing a defect as a story**).
6. If a real bug blocks you, even outside this story's scope, fix it yourself. "Flaky" and "not
   caused by this branch" are not reasons to stop. Reproduce the failure, find its cause, write a
   test that fails because of it, and fix it in a commit of its own whose message names the bug.
   Record the fix as a dated bullet in the Notes section, with the commit.
7. If the plan is wrong, correct it in the story file, say why, and build the corrected plan. A
   plan that restates a source of truth is corrected, not followed (see **Self-consistent
   designs**). So is a plan that asks for a test that the **Test rules** forbid.
8. If the change alters what one of the unit's tasks runs, update that task's Task List now.
9. Before you end, commit every change in every worktree, and commit the backlog with
   `--item {{item_id}}` and an `--item` for each item that you created or changed. Then write the
   result file.
{{#parents.unit}}

If the unit's Premise turns out false, the design rests on something that the code does not
support: escalate.
{{/parents.unit}}

## Outcome

- `success`: every acceptance criterion of {{item_id}} is ticked, and every worktree is clean.
  The flow checks both after the session; if a check fails, the outcome becomes `failure`.
- `failure`: you are blocked and need a decision from the operator, or a side change that your
  work needs is not delivered (see **Side changes**). Write the problem in the
  Escalation section first (see **When you are blocked**). A criterion that you could not meet is
  such a case: leave it unticked, and say why in the escalation.

The `summary` is one line: what the session did.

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

{{> collaboration}}

{{> working-dir}}

{{> tool-guide}}

{{> plain-writing}}

{{> outcome-file}}
