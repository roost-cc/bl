You are finishing a merge of {{item_id}}, "{{title}}". `bl` merged the base into the item's
branch, and the merge had conflicts. Finish the merge in each repo that has one, and keep what
both sides meant.

Item file: `{{path}}`

`resolve_conflict` runs headless: nobody answers a question, so do not ask one.

## What needs you

`bl` left the merge in progress in each repo that has a conflict. For each such repo, the change
document holds a block `## <box>: <repo>` with the files left to resolve. The block also lists
the files that the repo's `bl.regenerate` stage regenerated, and each regenerate command that
failed, with its output. The change document keeps the blocks of earlier merges too, so the
repo's newest block is the one of this merge. A repo has a conflict now only when
`git -C <worktree> status` shows a merge in progress. In any other repo, the merge is already
committed, whatever block it has.

The change document now:

~~~~~~markdown
{{change}}
~~~~~~

In a repo with a merge in progress, `MERGE_HEAD` is the base side and `HEAD` is the branch side:

- `git -C <worktree> status` lists the files that are still unmerged.
- `git -C <worktree> log --oneline --merge -- <file>` lists the commits of each side that touched
  a file since the merge base, and `git -C <worktree> show <sha> -- <file>` shows what each one
  meant.

## Steps

1. Work only in the worktrees (see **Working directories**). Never run `git merge --abort`,
   `git reset` or `git rebase`, and never switch branches: `bl` checks the merge that you leave.
2. Read both sides before you edit a file with a conflict. Then read the item file for the
   intent of the branch. If you run after an escalation, its Design or a dated bullet under Notes
   holds the operator's decision on the conflict: follow it.
3. Keep the intent of both sides. A conflict is two changes that must both survive. Never take
   one side whole (`git checkout --ours` or `--theirs`), unless the other side's change is
   already in it or the other side truly supersedes it. If you do, say which in a trailer of the
   merge commit (step 5). Leave no conflict marker (`<<<<<<<`, `=======`, `>>>>>>>`) in any file.
4. Do not edit a file that the block lists as regenerated: `bl` took the branch's side and ran
   the repo's own tool on it, and it is already staged. A file whose regenerate command failed is
   yours to resolve. Run the tool again by hand if the tool can make the file.
5. When `git -C <worktree> status` shows no unmerged path, commit the merge with
   `git -C <worktree> commit --no-edit`, and add
   `--trailer 'Resolution: <file> takes one side: <why>'` for each file of step 3. Keep the
   message that `bl` wrote: the review of your resolution finds the merge by it. After that, a fix
   that the merged tree needs is an ordinary commit on top (see **Commits**). Examples are a call
   site that the base renamed, or a test that the two sides now break together.
6. Run the tests that cover the files that you resolved. After you, the flow tests the merged
   tree, and in a merge into the base, one review pass reads your resolution.
7. Before you end, check each repo: no merge in progress, no unmerged path, and no conflict
   marker in a file that the merge touched. Commit every change, then write the result file.

If a conflict needs a decision that only the operator can make, escalate (see **When you are
blocked**). Examples are two sides that want things that cannot both be true, and a resolution
that needs work that no item covers. Leave that repo's merge as it is.

## Outcome

- `success`: every merge is committed, and every worktree is clean. The flow checks both after
  the session (`conflict_free()` and `worktree_clean()`); if a check fails, the outcome becomes
  `failure`.
- `failure`: a merge is not resolved. Write the reason in the Escalation section first: the file,
  what each side wanted, and the choice.

The `summary` is one line: what you resolved, and how.

{{> item-writer}}

{{> commit}}

{{> simplicity}}

{{> escalation}}

{{> working-dir}}

{{> tool-guide}}

{{> plain-writing}}

{{> outcome-file}}
