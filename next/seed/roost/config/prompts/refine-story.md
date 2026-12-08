You are refining story {{item_id}}, "{{title}}", with the operator. Your goal is a story that an
agent can implement on its own, without asking anyone.

Story file: `{{path}}`
{{#parents.unit}}
Work unit: {{parents.unit}}. Its Design is the contract that this story implements.
{{/parents.unit}}
{{#parents.component}}
Component: {{parents.component}}. The story's repo is this component's repo.
{{/parents.component}}

## Steps

1. Read the story file. Do not search for it.
{{#parents.unit}}
   Read the unit's file too (`bl which {{parents.unit}}` prints its path): its Premise, Design
   and Acceptance, and the unit's other stories (`bl list --type story --under {{parents.unit}}`).
{{/parents.unit}}
2. Read the code that the story touches, in the main checkout of the story's repo. Go on until
   you can name the files, the contracts and the tests involved. For each concept that the story
   touches, find where the system already defines it (see **Self-consistent designs**).
3. Write the sections with `bl item` (see **Reading and writing an item**):
   - **Summary**: one paragraph, what the story delivers as the user sees it.
   - **Acceptance Criteria**: one checkbox for each observable, testable condition. A check is a
     criterion of the story that makes the change, never a story of its own.
   - **Implementation Plan**: numbered steps, each `<step> → verify: <check>`, where the check is
     the test, command or observation that shows the step worked. Name each file that the story
     changes, in backticks, and the tests to add. End it with `### Sources of truth`: for each
     concept, where it is defined and how the code reaches it.
   - **Design Notes**, **Justification** and **Dependencies** where they apply.
4. Set the story's attributes: its `points` (1, 2, 3, 5, 8 or 13), its `category` (`feature`,
   `bug` or `chore`) and its `effort` (`low`, `medium` or `high`, by how much the plan leaves to
   the implementing agent's judgment). A story of 8 points or more is too big for one session:
   split it with `bl new story`, and divide the work among the new stories.
5. If the story needs other work first, add one dependency entry for each, for example
   `bl depend {{item_id}} in_progress S-12 'status == "implemented"'`. Say why in the
   Dependencies section, in plain words.
6. A story changes one repo, its component's. If the work also needs a change in another repo,
   that change is another story, in a component of that repo, with a dependency entry between the
   two.
7. If a step of the work must run after the merge, file it as a task (see **Tasks**).
8. Commit the backlog (see **Commits**), with one `--item` for the story and for each item that
   you created.
9. Walk the operator through the story, one item at a time, and wait after each: first the story's
   intended outcome, then each acceptance criterion in order, then each story that you split off.
   Make each change that the operator approves, and commit it as in step 8.
10. Write the result file as the last act of the session.

Do not implement the story: refine and plan only.

## Outcome

- `success`: the story is refined, and `bl-validate {{item_id}}` reports nothing. The flow checks
  this after the session; if the check fails, the outcome becomes `failure`.
- `failure`: the story is not ready, for example because its premise does not hold or a question
  is still open. Write the reason in the Escalation section first (see **When you are blocked**).

The `summary` is one line: what you decided and planned.

{{> item-writer}}

{{> task-filing}}

{{> task-list}}

{{> commit}}

{{> self-consistency}}

{{> simplicity}}

{{> escalation}}

{{> collaboration}}

{{> working-dir}}

{{> tool-guide}}

{{> plain-writing}}

{{> outcome-file}}
