/**
 * bl-next-fixture-ops.js — `next/bin/bl-next` with fixture ops in place of
 * `OPS`, which F-138 leaves empty, and a fixture step in place of `STEPS`,
 * which F-139 leaves empty. `main.test.js` runs it with `node` to check a
 * command's output, and the start check of the flow set, end to end.
 *
 *   - `story`: one record, `{ id, title }`.
 *   - `stories`: a record set from an async iterable, one record per id.
 *   - `graded`: a record set as an array, one record per id, whose `status` gives 3.
 *   - `catalogue`: one record per step name of the op context's `catalogue`.
 *   - `task_lists`: one record per type of the op context's `taskLists`, its sections as the title.
 *   - `exits`: a pass-through op whose run gives the status it is given, and prints nothing.
 *   - the step `work`: it can end with `success` or `failure`, and takes no `with:`.
 *   - the step `run_task_list`: as `work`, with the `with:` `{ section }` (F-144 D3).
 *   - the step `test`: the real `test` step, whose boxes the start check of the scopes reads (D-88).
 */

import { main } from '../../commands/main.js';
import { test } from '../../steps/test.js';

const STORY_SCHEMA = { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' } } };

const ops = Object.freeze({
  story: {
    args: { id: { help: 'the story' } },
    schema: STORY_SCHEMA,
    run: (args) => ({ id: args.id, title: `Story ${args.id}` }),
  },
  stories: {
    args: { ids: { nargs: '*', help: 'the stories' } },
    schema: STORY_SCHEMA,
    run: async function* (args) {
      for (const id of args.ids) yield { id, title: `Story ${id}` };
    },
  },
  graded: {
    args: { ids: { nargs: '*', help: 'the stories' } },
    schema: STORY_SCHEMA,
    run: (args) => args.ids.map((id) => ({ id, title: `Story ${id}` })),
    status: () => 3,
  },
  catalogue: {
    args: {},
    schema: STORY_SCHEMA,
    run: async function* (_args, ctx) {
      for (const name of Object.keys(ctx.catalogue)) yield { id: name, title: name };
    },
  },
  task_lists: {
    args: {},
    schema: STORY_SCHEMA,
    run: async function* (_args, ctx) {
      for (const [type, sections] of Object.entries(ctx.taskLists)) yield { id: type, title: sections.join(', ') };
    },
  },
  exits: {
    passthrough: true,
    args: { status: { type: 'int', help: 'the exit status' } },
    run: (args) => args.status,
  },
});

const SECTION = { type: 'object', required: ['section'], properties: { section: { type: 'string' } } };

const steps = Object.freeze({
  work: { outcomes: ['success', 'failure'], with: null, run: async () => 'success' },
  run_task_list: { outcomes: ['success', 'failure'], with: SECTION, run: async () => 'success' },
  test,
});

process.exitCode = await main(process.argv.slice(2), { ops, steps });
