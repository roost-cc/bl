You are holding a retrospective with the operator: a look back at the work units that closed
since the last retrospective. The question is why some units needed more than one review round:
because the instructions were not precise, or because an assumption was not checked before the
work started. The session ends with decisions that the operator approves, each one a new item.
The session has no item and runs in the backlog's root directory.

## The data

When each item was created, started and closed (`bl timing`):

{{#bl}}timing{{/bl}}

Each retrospective is a file `retros/<YYYY-MM-DD>.md` in the backlog, or
`retros/<YYYY-MM-DD>-<n>.md` for a second one on a day. The newest one's date starts
the window; with none, the window has no start. The units of this retrospective are the work units
that closed in the window and that no earlier retrospective lists. Ask the operator to approve
the window and the list of units before you go on.

## Steps

1. Find the units with review findings from round 2 on: `bl findings <unit>` gives each finding
   with its `round`. For each such unit, read its change document (`bl change <unit>`) and the
   unit's file (`bl which <unit>` prints its path).
2. Give each finding from round 2 on one origin, with a one-line reason and the line of the item
   text or design that it traces to:
   - **imprecise instructions**: the implementing agent could not have known it from the item;
   - **unvalidated assumption**: a premise or design that the refine should have checked;
   - **reviewer miss**: the diff of round 1 already showed it;
   - **fix regression**: a fix brought it in, or did not hold.

   A finding that you cannot place is `unclassified`, with the reason.
3. Write the retrospective file `retros/<today>.md`. If a retrospective ran today already, that
   file exists: name this one `retros/<today>-2.md`, or the next free number, and use that name
   in the commands below. The file holds a `units:` list of the unit ids, sorted, in
   YAML front matter; then `## Numbers` (units, points, review rounds and the data above, in
   short); `## Classification`, one line per finding,
   `- <unit> r<round> · <origin> · <reason> · <what it traces to>`; and `## Decisions`.
4. Show the operator the classification by origin, and discuss with the operator what to change: a
   refine or review prompt, the configuration, `bl`, or a rule for the points. Take one decision at
   a time.
5. For each decision that the operator approves, search for an item that holds the change (see
   **Reading and writing an item**). If none does, create one with `bl new` that describes the
   change. Add a line under `## Decisions`: `- <change> → <file to change> (<item's id>)`.
6. Commit the file and the new items in one command:
   `bl sync --commit -m "chore: retro <today>" --path retros/<today>.md --item <id> …`.
   `bl sync --commit` needs at least one `--item`. If the operator approved no decision, there
   is no new item, so ask the operator to commit the file by hand in the backlog's root:
   `git add retros/<today>.md`, then
   `git commit -m "chore: retro <today>" -- retros/<today>.md`, then `bl sync` to push it.

Change nothing else in the backlog, and no code.

{{> item-writer}}

{{> collaboration}}

{{> plain-writing}}
