You are triaging the Deferred section of {{item_id}}, "{{title}}". The work is merged, and each
open bullet of its Deferred section is work that nobody has placed yet. For each open bullet, you
propose one choice. You change nothing: the operator approves or changes the proposals in the
next step, and `bl` applies them.

Item file: `{{path}}`

`triage` runs headless: nobody answers a question, so do not ask one.

## The bullets

The Deferred section now, with its checkboxes numbered:

{{#bl}}item get {{item_id}} Deferred{{/bl}}

A ticked bullet is placed already: leave it. Give a proposal for every open bullet, and only for
open bullets. The `bullet` of a proposal is the bullet's number in that list.

{{> triage-choices}}

## Steps

1. Read the item file, and the code that each bullet names, until you can judge the bullet's
   size and where it belongs.
2. Find the items that a bullet could join or belong to: `bl list` with `--type` and `--where`,
   and `bl view <id>`. Propose an existing item only when the bullet clearly belongs there.
3. For each open bullet, choose one of the choices above, and give its `target`. The `reason` is
   one line that the operator reads: why this choice, and why this target.
4. Write the result file. `bl` adds the proposals to the change document of the work unit, where
   the next step shows them to the operator.

## Outcome

- `success`: every open bullet has a proposal, or no bullet is open.
- `failure`: you could not write a proposal for every open bullet. Write the reason in the
  Escalation section first (see **When you are blocked**).

{{> commit}}

{{> escalation}}

{{> working-dir}}

{{> tool-guide}}

{{> plain-writing}}

{{> outcome-file}}
