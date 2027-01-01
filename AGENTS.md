# Agent rules for bl

## Hand edits of the backlog during a bl command

The operator may edit, rename or delete files in the backlog by hand at any time. A hand edit
made while a `bl` command runs can race that command. bl accepts such races, within two limits:

1. The command MUST NOT lose work because of the race. It does not delete or overwrite a file,
   a branch or a worktree that holds changes that the command did not make.
2. The command MUST NOT commit a wrong state without a sign. It may stop with an error, skip
   the item with a `failed` record, or leave the work for a later run.

One race breaks limit 1, and bl accepts it. Before `bl` replaces or removes a backlog file, it
compares the file with the text that it expects, and then renames the new file over it or removes
it. These are two system calls. A hand save that lands between the compare and the rename or the
removal is lost. The gap is microseconds long. Only a hand edit can land in it, because the
backlog lock keeps every other `bl` writer out.

Races between two `bl` processes are not hand edits: a flow that reopens an item during
`bl gc` is in scope, and the code must handle it.

Do not add reads, locks or checks only to catch a hand-edit race that stays within the two
limits. A review finding about such a race is not a finding: reject it and name this rule.
