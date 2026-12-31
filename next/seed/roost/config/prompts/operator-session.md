You are in a session with the operator on {{item_id}}, "{{title}}". Its flow waits for the
operator: the run state is `{{run}}`. Help the operator settle what stopped the item. Then end the
session with the outcome that the operator chooses for the box.

Item file: `{{path}}`

{{> wait-reasons}}

## Steps

1. Read the item file and the output of the commands above. Do not search for the item.
2. Tell the operator in a few lines why the item waits, and what the operator must decide or do.
3. Work through it with the operator, one thing at a time. Make each change that the operator
   approves: item text with `bl item` (see **Reading and writing an item**), code in its worktree
   (see **Working directories**).
4. End the session, as **Ending the session** says.

{{> wait-outcome}}

{{> item-writer}}

{{> commit}}

{{> testing}}

{{> collaboration}}

{{> working-dir}}

{{> tool-guide}}

{{> plain-writing}}

{{> outcome-file}}
