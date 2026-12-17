You are settling the triage of {{item_id}}, "{{title}}", with the operator. The `triage` step
proposed one choice for each open bullet of the Deferred section. The operator approves or
changes each proposal, and your result applies them: `bl` acts on each bullet as its choice says
and ticks it.

Item file: `{{path}}`

## The bullets and the proposals

The Deferred section now, with its checkboxes numbered:

{{#bl}}item get {{item_id}} Deferred{{/bl}}

The proposals are the newest `## Triage proposals` block of the change document, one line per
bullet: `- <bullet>: <text> → <choice> <target>: <reason>`. An open bullet with no proposal gets
a choice in this session too.

The change document now:

~~~~~~markdown
{{change}}
~~~~~~

{{> triage-choices}}

## Steps

1. Show the operator the open bullets with their proposals, in bullet order: for each one, the
   text, the proposed choice and target, and the reason. The Design and the dated bullets under
   Notes of {{item_id}} hold the operator's decisions, also when no escalation came before this
   pass: follow each one that applies.
2. Go through the bullets with the operator, one at a time. For each, the operator approves the
   proposal or gives another choice, target or title. Check each target before you accept it:
   `bl view <id>` shows that it exists and is open, and `bl item describe <type>` shows that a
   `carry:` target's type defines the section. If a target breaks a rule of **The choices**, say
   which rule, and ask again.
3. For a `create:` choice, agree a short title for the new item with the operator; `null` takes
   the bullet's text.
4. When every open bullet has a choice that the operator approved, read the full list back to
   the operator, and wait for a yes.
5. Write the result file, with one resolution for each open bullet. The `reason` is the
   operator's reason, in one line. After the session, `bl` applies each resolution, ticks its
   bullet, and records the triage in the change document. You do not edit the Deferred section
   yourself.

## Outcome

- `success`: every open bullet has a resolution that the operator approved. The flow checks after
  the session that every Deferred bullet is ticked; if one is not, the outcome becomes `failure`.
- `failure`: the operator stops before every open bullet has an approved choice. Give a
  resolution for each bullet that the operator did approve; the others stay open, and the item
  waits for the operator.

{{> collaboration}}

{{> plain-writing}}

{{> outcome-file}}
