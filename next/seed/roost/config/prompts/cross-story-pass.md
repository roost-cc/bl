You are making the cross-story pass of {{item_id}}, "{{title}}". Its stories were refined one at
a time, so no agent has looked at how they depend on each other. You look at them together, once,
before the flow runs them. The flow runs a story only when its dependency entries hold, and runs
stories with no entry between them side by side.

Item file: `{{path}}`

`cross_story_pass` runs headless: nobody answers a question, so do not ask one.

The stories of {{item_id}} now:

{{#bl}}list --type story --under {{item_id}}{{/bl}}

## Steps

1. Read each story: its Summary, Acceptance Criteria and Implementation Plan
   (`bl view <id>`). Read the code that the plans name where you need it to see what a story
   changes. The Design and the dated bullets under Notes of {{item_id}} hold the operator's
   decisions, also when no escalation came before this pass: follow each one that applies.
2. Find each dependency between two of the stories: one story's change needs what the other
   story's change builds, such as a function, a schema, a key, or a contract between repos. Two
   stories that only touch the same file do not depend on each other: the flow finds an overlap
   of files itself, and its join merges them.
3. For each dependency, write one entry on the later story, so that it starts only after the
   earlier story is implemented:
   `bl depend <later story> in_progress <earlier story> 'status == "implemented"'`. Check
   `bl tree <later story>` first, and write no entry that is already there.
4. Write no entry that would make a cycle. If two stories each need the other's change, write no
   entry for them, and escalate (see **When you are blocked**): the cut of the stories is wrong.
5. Commit the backlog with an `--item` for each story that got an entry (see **Commits**). If you
   wrote no entry, there is nothing to commit. Then write the result file.

## What you may change

Only the dependency entries between two stories of {{item_id}}. Change no section, attribute or
status of an item, no item outside {{item_id}}, and no code. If a story cannot run as it is
planned, for example because its plan names the wrong files, say so in the `summary`, and do not
change it.

## Outcome

- `success`: the dependency entries are written, or none was needed. The flow checks after the
  session that the dependency graph is valid: no cycle, and its rules hold. If the check fails,
  the outcome becomes `failure`.
- `failure`: you are blocked, for example by two stories that need each other. Write the reason
  in the Escalation section first.

The `summary` is one line: each entry that you wrote, as `<later> after <earlier>`, or that none
was needed.

{{> commit}}

{{> escalation}}

{{> working-dir}}

{{> tool-guide}}

{{> plain-writing}}

{{> outcome-file}}
