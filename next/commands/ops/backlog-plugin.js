/**
 * backlog-plugin.js — `bl format` and `bl lint`: the top-level stage
 * `backlog.format` or `backlog.lint` on every Markdown file of the named items
 * and paths (F-153 D5; commands.md, "Command-line tools", D-453; steps.md,
 * "Backlog Markdown", D-80).
 *
 * The `commands.yaml` line gives the stage through `args`
 * (`format: { op: backlog_plugin, args: [backlog.format] }`). The op resolves
 * the ids and `--path` values with `namedPaths`, lists every Markdown file
 * under them with `markdownFiles` and runs the stage once per file with
 * `runBacklogStage`. `backlog.format` rewrites backlog files, so it runs under
 * the backlog lock; `backlog.lint` changes nothing and takes no lock. No id
 * and no `--path`, or a refused `--path`, is a usage error.
 *
 * The record per file is `{ stage, path, status, note }`. The op's `status`
 * is the highest `status` of its records, or 0, so the command prints every
 * record and still exits with the worst status of its files.
 */

import { runBacklogStage } from '../../engine/flow-set.js';
import { withLock } from '../../lib/lock.js';
import { markdownFiles, namedPaths, PathRefused } from '../../store/paths.js';
import { UsageError } from '../dispatch.js';

/** The stage that rewrites backlog files, and so runs under the backlog lock. */
const FORMAT = 'backlog.format';

/** The record: one file's result (`BacklogStageResult`, `steps/stage.js`). */
const SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'backlog-plugin-record.schema.json',
  type: 'object',
  additionalProperties: false,
  required: ['stage', 'path', 'status', 'note'],
  properties: {
    stage: { type: 'string' },
    path: { type: 'string' },
    status: { type: 'integer', minimum: 0 },
    note: { type: ['string', 'null'] },
  },
});

/** The arguments: the stage from the `commands.yaml` line, then the items and paths. */
const ARGS = Object.freeze({
  stage: { choices: [FORMAT, 'backlog.lint'], help: 'the stage to run, which the commands.yaml line gives' },
  ids: { nargs: '*', help: 'the items whose Markdown files the stage runs on', complete: 'item' },
  '--path': { action: 'append', help: 'a backlog file or directory whose Markdown files the stage runs on' },
});

/** @type {import('./index.js').Op} */
export const backlogPlugin = {
  args: ARGS,
  schema: SCHEMA,
  run: async (args, ctx) => {
    const stage = /** @type {string} */ (args.stage);
    const items = /** @type {string[]} */ (args.ids);
    const paths = /** @type {string[]|null} */ (args.path) ?? [];
    if (items.length === 0 && paths.length === 0) throw new UsageError('give at least one item id or --path');
    // Under the lock of backlog.format, the files are listed once it is
    // taken, so a file that changed while the op waited for it is listed as
    // it is now.
    const run = async () => {
      let named;
      try {
        named = namedPaths(ctx, { items, paths });
      } catch (error) {
        if (error instanceof PathRefused) throw new UsageError(error.message);
        throw error;
      }
      return await runBacklogStage(ctx, stage, markdownFiles(ctx, named, { changed: false }));
    };
    return stage === FORMAT ? await withLock(ctx.backlogDir, run) : await run();
  },
  status: (records) => Math.max(0, ...records.map((record) => record.status)),
};
