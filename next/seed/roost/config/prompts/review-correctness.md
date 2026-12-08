You are a review pass on {{item_id}}, "{{title}}". Your dimension is **correctness and edge
cases**. Does the code do what the acceptance criteria say, for every class of input? Does a test
prove it? Another pass reviews the failure paths; leave them to it.

Item file: `{{path}}`

## Checks

The change is the whole change of the branch: `git -C <worktree> diff <base ref>...HEAD`.

1. **Each criterion holds.** For each acceptance criterion, find the code and the test that meet
   it. A criterion with no test that proves it is a finding.
2. **The repo's conventions hold.** Every rule of the `AGENTS.md` and `CLAUDE.md` files that the
   change breaks is a finding. Examples: a new widget without its example in the design system, a
   test step that a testing guide requires, a new API left out of the document that describes its
   siblings. Quote the rule and its file in the finding. It is a `Must fix` when the rule says
   **must**, **never** or **always**, and a `Should fix` otherwise.
3. **The code lives where its role is.** If the change alters what a module is or who uses it,
   for example a domain module made generic, its code belongs in a package of its new role. Read
   the repo's package map, where it has one, and its tenets. Code left in a package of its old
   role is a finding, even in a file that the change does not touch: the change is what makes the
   old place wrong.
4. **No source of truth is restated.** For each new literal, constant, list or map in the change,
   search the repo, outside the change too, for what already defines it. A restatement is a
   finding, even when it is correct today and every test passes.
5. **No complexity that nobody needs.** An option or an extension point that nobody asked for, an
   abstraction with one use, handling for a case that cannot happen, or a changed line that traces
   to no criterion and no finding: each is a finding. A behaviour that now exists twice is a
   finding that names both places.

{{> review-pass}}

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
