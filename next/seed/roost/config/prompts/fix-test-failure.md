You are fixing a failed test run of {{item_id}}, "{{title}}". Make the tests pass without
weakening them.

Item file: `{{path}}`

`fix_test_failure` runs headless: nobody answers a question, so do not ask one.

## The failure

The `test` step runs each repo's `repo.test` command for one scope. When a command fails, the step
writes a summary to the change document: a block `## <box>: <repo>` with the command, its exit
code, an excerpt of the lines around each failure marker, and the last lines of its output. The
newest such block is the failure to fix. A block of the `open_pr` box has the same shape: the
repo's git pre-push hook refused the push, and its output says why.

{{> change-document}}

Another story of the work unit can add a newer block of the same shape while you work. The failure
to fix is the one that the command shows in the worktree of {{item_id}} (step 2).

## Steps

1. Read the failure before you change anything. Start with the excerpt, then find the assertion
   or error, the code it runs, and the commit on the branch that changed that code
   (`git -C <worktree> log --oneline <base ref>..HEAD -- <file>`).
   {{> recorded-decisions}}
2. Run the failing command, or the one failing test, in the repo's worktree, and redirect its
   output to a scratch file. If a service that the tests run against exited at startup, read its
   log first.
3. Fix the code, not the test. There are two exceptions. The first is a test that encodes an
   expectation that the design of {{item_id}} or its work unit changes on purpose. The second is
   a failing assertion that breaks a rule of **Test rules**, such as one that checks that a
   removed thing stays gone, or one that compares a whole message where a caller depends on one
   part: change the assertion so that it follows the rule. In each case, say so in the commit
   body, and name the design decision or the rule. Otherwise, never delete, skip or loosen an
   assertion to get a pass.
4. A failure that this branch did not cause is still a bug, and it is yours to fix. That covers a
   failure that happens only sometimes, a timeout, a race, and a failure that the base has too.
   Do not stop at a label such as "flaky". Find the cause: run the test many times, run it at the
   worker count of the suite (a timeout only under parallel load is often contention), and read
   the trace or the service logs. Fix it in a commit of its own whose message names the bug.
5. Run the failing command until it passes, then run the whole command once more. Commit the fix
   (see **Commits**). The flow runs the tests again after this session.
6. Commit every change in every worktree, and commit the backlog with the `--item` of each item
   that you created or changed. Then write the result file.

## Outcome

- `success`: you committed a fix, or the failure did not reproduce after a real attempt. In the
  `summary`, name the cause that you fixed, or the runs that you made. The flow then runs the
  tests again, and a new failure comes back to this step within its cap.
- `failure`: nothing in this work's worktrees can make the tests pass. There are only three
  cases: the tests run against code other than this worktree's (for example, a service that runs
  another checkout); infrastructure outside the repos is down, such as an expired certificate or
  a registry that does not answer; or a side change that the fix needs is not delivered (see
  **Side changes**). Write the explanation in the Escalation section first (see **When you are
  blocked**). "Flaky", "intermittent", "timeout" and "not caused by this branch" are never
  reasons for `failure`.

The flow checks after the session that every worktree is clean. If one is not, the outcome
becomes `failure`.

{{> item-writer}}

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
