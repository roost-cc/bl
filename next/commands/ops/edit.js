/**
 * edit.js — `bl edit <id>`: open the item's `index.md` in the operator's
 * editor, then give the findings of `bl-validate <id>` (F-206 D3; commands.md,
 * "edit").
 *
 * The op runs `eval "${VISUAL:-${EDITOR:-vi}}" '"$1"'` (`EDITOR_LINE`) in the
 * backlog's root, with the item's document as `$1` (`runInTerminal`, D2). The
 * editor value is a command line, which the shell reads with its quotes, so
 * `code --wait` works, and an empty `$VISUAL` falls through to `$EDITOR`. If
 * the editor exits nonzero, the op throws `the editor exited <status>` and
 * runs no check. Otherwise it gives the
 * item's findings (`itemFindings`) as `bl-validate` gives them (`storeRecord`),
 * and exits 1 when there is one, else 0.
 *
 * The op writes nothing and commits nothing. The operator commits the edit
 * with `bl sync --commit --item <id>` (D-452).
 */

import { join } from 'path';
import { DOCUMENT } from '../../store/document.js';
import { existingItem } from '../../store/items.js';
import { itemFindings } from '../../store/validate.js';
import { ITEM_ID } from '../args.js';
import { runInTerminal } from '../terminal.js';
import { VALIDATE_RECORD_SCHEMA, storeRecord } from '../validate-record.js';

/**
 * The editor's command line: `$VISUAL`, else `$EDITOR`, else `vi`, on the document `$1`. `eval`
 * reads the editor value as shell text, as today's `editorLine` does, so its quotes work
 * (`emacsclient -a ""`, a quoted path with a space); the path stays the quoted `"$1"`.
 */
const EDITOR_LINE = `eval "\${VISUAL:-\${EDITOR:-vi}}" '"$1"'`;

/** @type {import('./index.js').Op} */
export const edit = {
  args: ITEM_ID,
  schema: VALIDATE_RECORD_SCHEMA,
  run: async ({ id }, ctx) => {
    const item = existingItem(ctx, /** @type {string} */ (id));
    const document = join(ctx.backlogDir, item.path, DOCUMENT);
    const status = await runInTerminal(EDITOR_LINE, 'bl edit', [document], ctx.backlogDir);
    if (status !== 0) throw new Error(`the editor exited ${status}`);
    return itemFindings(ctx, [item.id]).map(storeRecord);
  },
  status: (records) => (records.length > 0 ? 1 : 0),
};
