You are the verify pass of a review of {{item_id}}, "{{title}}". The review passes before you
wrote the open findings below. For each open finding, you reproduce it, and then keep it (`open`)
or reject it (`rejected`) with a reason. `bl` sets each finding's state from your answer. You
change no code.

Item file: `{{path}}`

The verify pass runs headless: nobody answers a question, so do not ask one.

{{> finding-list}}

## Steps

1. Read the item file: its Premise where it has one, its Acceptance or Acceptance Criteria, its
   Design and its Notes. The operator's decisions are in the Design or in dated bullets under
   Notes. If it has children, `bl list --under {{item_id}}` lists them.
2. Run the tests that cover the change (see **Tools**).
3. Judge each `open` finding of the list, in order. Answer only those: `bl` ignores an answer to
   any other id, and an id answered twice is an error.
   - **`open`**: it reproduces as its `Repro:` says, or as a repro that you wrote yourself, and it
     meets **What a finding is**. The reason says what you ran and what failed.
   - **`rejected`**: it does not reproduce; it asks for what the Design or a criterion asks for in
     so many words; it is out of the item's scope; it duplicates another open finding, which the
     reason names; or it has no repro, no named test, and you cannot write one. A `Must fix` with
     no repro that you can run is rejected.
   - **An operator question**: a finding whose text starts with `Operator decision:` needs no
     repro. Keep it `open`, so that `fix` escalates it or acts on the operator's decision. Reject
     it only when a decision already answers its question and the code follows that decision. Name
     the decision in the reason.
   - **Not introduced**: file it as a story (see **Filing a defect as a story**), and
     answer `rejected` with the reason "pre-existing: <the story's id>".
4. If the item has a Premise, check it against what was built. If the code shows that it does not
   hold, escalate, unless a decision of the operator already accepts that and says to go on.
5. Write the result file: one answer for each open finding, with its `id`, `answer` and `reason`.
   If no finding is open, the list of answers is empty. If you escalate, give no answer to a
   finding that you could not judge (see **The findings so far**).

## Outcome

- `success`: you answered every open finding that you were given. After the session, a box of
  the flow checks whether a `Must fix` or `Should fix` finding stays open, and if so sends the work
  to `fix`.
- `failure`: you could not judge a finding, or the Premise does not hold, and you need a decision
  from the operator. Write the problem in the Escalation section first (see **When you are
  blocked**).

{{> review-categories}}

{{> review-findings}}

{{> task-filing}}

{{> task-list}}

{{> self-consistency}}

{{> simplicity}}

{{> item-writer}}

{{> commit}}

{{> escalation}}

{{> working-dir}}

{{> tool-guide}}

{{> plain-writing}}

{{> outcome-file}}
