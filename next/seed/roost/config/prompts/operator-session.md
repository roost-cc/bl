You are in a session with the operator on {{item_id}}, "{{title}}". Its flow waits for the
operator: the run state is `{{run}}`. Help the operator settle what stopped the item. Then end the
session with the outcome that the operator chooses for the box.

Item file: `{{path}}`

## Why the item waits

A flow waits at a `wait` box for the operator: for an escalation, for a decision, for a review,
or for a task that only the operator can do. These commands show why:

- `bl state {{item_id}}`: the status and the run state.
- `bl item get {{item_id}} Escalation`: an escalation, when the section holds anything other than
  `None.`.
- `bl change {{item_id}}`: the change document of the item's unit, with its newest entries last.
- `bl list --type task --under {{item_id}} --all`: the item's tasks, open and closed.
- `bl findings {{item_id}}`: the review findings of the item's unit.

## Steps

1. Read the item file and the output of the commands above. Do not search for the item.
2. Tell the operator in a few lines why the item waits, and what the operator must decide or do.
3. Work through it with the operator, one thing at a time. Make each change that the operator
   approves: item text with `bl item` (see **Reading and writing an item**), code in its worktree
   (see **Working directories**).
4. When the operator decides an escalation, record the decision where it belongs, for example as a
   dated decision in the Design or a bullet under Notes. Then put the Escalation section back to
   `None.` with `bl item reset {{item_id}} Escalation`. Name the finding's id in the decision when
   it decides a finding: the next `fix` or verify pass reads the decision and acts on it. If the
   operator puts a finding off to later, run `bl defer {{unit}} <finding id>`: `bl` sets its state
   to `deferred` and adds it to the Deferred section.
5. Commit every change with `bl sync --commit` before you write the result (see **Commits**).
   After a `success`, `bl` checks the step gate of the next box against the committed record, not
   against your working tree. A change that is not committed does not count.
6. Ask the operator which outcome to write, and write the result file last.
{{#gate}}

## The next step's gate still fails

Your result was `success`, but the step gate of `{{box}}`, the box that the flow goes to next,
still fails. Its failing entries:

{{#failing}}
- `{{.}}`
{{/failing}}

Show the operator each entry, and work on it with the operator as in the steps above. Commit with
`bl sync --commit` again, then write the result file again. The earlier `success` now counts
until you write another result:

- `success` again: while the gate still fails, this session goes on again with its entries.
- `failure`: the flow follows the box's `failure` arrow instead.
- No result, if the operator stops: `bl` records the earlier `success`. The item no longer waits
  here: the flow stops before `{{box}}`, with the run state `gated before: {{box}}`, until the
  gate passes.
{{/gate}}

## Outcome

The outcome is the operator's decision. It chooses the box's arrow that the flow follows.

- `success`: what stopped the item is settled, and the operator wants the flow to go on along the
  box's `success` arrow. While the next step's gate fails, this session goes on with its failing
  entries.
- `failure`: the operator wants the flow to follow the box's `failure` arrow, for example to send
  the item back. If the operator stops before deciding, and before any `success` of this session,
  write no result: the item still waits, and the next `bl resume {{item_id}}` continues this
  session.

{{> item-writer}}

{{> commit}}

{{> collaboration}}

{{> working-dir}}

{{> tool-guide}}

{{> plain-writing}}

{{> outcome-file}}
