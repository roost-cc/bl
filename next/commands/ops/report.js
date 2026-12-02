/**
 * report.js — `bl report`: render the shop's partial `report` and write it as
 * `reports/index.md` (F-174 Decisions A1 and A4, D6; commands.md, the `report` line).
 *
 * The op knows no figure. Each figure of the page is a `{{#bl}}` line of the
 * partial, which runs a generic command in this process (`ctx.bl`), and each
 * chart is the view of that command (Decision A3). The op runs these steps:
 *
 * 1. Partial: `ctx.config.partial('report')`, the operator's over the shop's
 *    (D-441). If no layer has it, the error names `config/partials/report.mustache`
 *    and the op writes nothing.
 * 2. Render: `renderAsync` over an empty view, with the configuration's partials and `ctx.bl`.
 * 3. Write: `reports/.gitignore` (`*`) and `reports/index.md` in the backlog's root, each
 *    through `atomicWriteFile`, which stages under the ignored `.bl/tmp/` and renames into
 *    place. A rename replaces the file in one step, so two runs at once leave one whole page.
 *    The page is gitignored output, not backlog data, so the op writes no store file and
 *    takes no lock.
 *
 * Its record is `{ path }`, the absolute path of `index.md`.
 */

import { mkdirSync } from 'fs';
import { join } from 'path';
import { renderAsync } from '../../config/template.js';
import { atomicWriteFile } from '../../lib/atomic-write.js';

/** The partial that the op renders, and the file that holds it in the shop's layer. */
const PARTIAL = 'report';
const PARTIAL_FILE = `config/partials/${PARTIAL}.mustache`;

const SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'report-record.schema.json',
  type: 'object',
  required: ['path'],
  additionalProperties: false,
  properties: {
    path: { type: 'string', description: 'The absolute path of the report page, `reports/index.md`.' },
  },
});

/** @type {import('./index.js').Op} */
export const report = {
  args: {},
  schema: SCHEMA,
  run: async (_args, ctx) => {
    const text = ctx.config.partial(PARTIAL);
    if (text === undefined) throw new Error(`no partial ${PARTIAL}: add ${PARTIAL_FILE}`);
    const page = await renderAsync(text, {}, { partial: ctx.config.partial, bl: ctx.bl });
    const dir = join(ctx.backlogDir, 'reports');
    mkdirSync(dir, { recursive: true });
    atomicWriteFile(ctx.backlogDir, join(dir, '.gitignore'), '*\n');
    const path = join(dir, 'index.md');
    atomicWriteFile(ctx.backlogDir, path, page);
    return { path };
  },
};
