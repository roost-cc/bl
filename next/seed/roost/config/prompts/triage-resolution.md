You are settling the triage of {{item_id}}, "{{title}}", with the operator. The `triage` step
proposed one choice for each open bullet of the Deferred section. The operator approves or
changes each proposal. You make the new items, and your result applies the choices: `bl` acts on
each bullet as its choice says and ticks it.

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
   text, the proposed choice and target, and the reason.
   {{> recorded-decisions}}
2. Go through the bullets with the operator, one at a time. For each, the operator approves the
   proposal or gives another choice or target. Check each target before you accept it:
   `bl view <id>` shows that it exists and is open, and `bl item describe <type>` shows that a
   `carry:` target's type defines the section. If a target breaks a rule of **The choices**, say
   which rule, and ask again.
3. For a `create:` choice, search for an item that covers the bullet already (see **Reading and
   writing an item**). If an open item of the type covers it, propose that item as the `target`.
   If none does, agree these parts of the new item with the operator:
   - a short title, and the container or none;
   - the text of each section that its type requires: `bl item describe <type>` lists the
     sections. A story gets no plan: it stays in `draft` until its own `bl refine`. A task's
     Task List follows **Writing a task list**: `bl` makes the task `refined` when this triage
     succeeds;
   - its attributes: `bl new <type> --help` lists them, and shows which ones `bl new` requires.
     For a story's `points`, give an estimate, which its refinement replaces. For a story that
     changes a repo, name that one repo in `repos`. A task's `owner` is `bl` when a command can
     do the work, else `operator`. A task that `bl` owns runs only when its work unit is merged,
     so choose `bl` only for a task with a container.
4. When every open bullet has a choice that the operator approved, read the full list back to
   the operator, with each new item's title, container, attributes and sections, and wait for a
   yes.
5. After the operator's yes, make each new item, with its sections in a file:
   `bl new <type> --title "<title>" [--parent <container>] --<attribute> <value> … --body-file <file>`.
   `bl new <type> --help` lists the attributes. The command commits the item and prints its id,
   which is the `target` of the bullet's resolution. If it refuses, correct what it names and run
   it again.
6. Write the result file, with one resolution for each open bullet. The `reason` is the
   operator's reason, in one line. After the session, `bl` applies each resolution, ticks its
   bullet, and records the triage in the change document. You do not edit the Deferred section
   yourself.

## Outcome

- `success`: every open bullet has a resolution that the operator approved. The flow checks after
  the session that every Deferred bullet is ticked; if one is not, the outcome becomes `failure`.
- `failure`: the operator stops before every open bullet has an approved choice. Give a
  resolution for each bullet that the operator did approve, and make the new items of those
  bullets first, as in step 5. The others stay open, and the item waits for the operator.

{{> item-writer}}

{{> task-list}}

{{> commit}}

{{> collaboration}}

{{> working-dir}}

{{> tool-guide}}

{{> plain-writing}}

{{> outcome-file}}
