/**
 * history.js — `bl history <id>…`: each item's log and, with `--commits`, its commits and, with
 * `--commands`, its lines of the command history (F-151 D3, F-175 D6; commands.md, the `history`
 * line; history.md, "One history reader", D-618).
 *
 * The op checks every id with `existingItem` before it reads, then gives one record per item, in
 * the order given: `{ item_id, log, commits?, commands? }`. The two flags are independent. It
 * reads the logs with one `itemLogs` or, with `--commits`, the logs and the commits with one
 * `itemHistory`, so the commits of all the items cost one `git log` and one `git cat-file
 * --batch`, and each log comes from the same commit as the item's commits. With `--commands` it
 * reads the local machine's command history once, with `itemCommands`. Without `--commits` it
 * reads the files on disk under the backlog lock, so no store write lands between the reads. With
 * `--commits` it reads from a commit view (`commitView`, S-2110) and holds the backlog lock only
 * while `git rev-parse` reads `HEAD`.
 */

import { withLock } from '../../lib/lock.js';
import { commitView } from '../../store/commit-view.js';
import { itemCommands, itemHistory, itemLogs } from '../../store/history.js';
import { existingItem } from '../../store/items.js';

const objects = Object.freeze({ type: 'array', items: { type: 'object' } });

/** The record: the item, its log entries, and its commit entries and command lines when asked for. */
const SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'history-record.schema.json',
  type: 'object',
  additionalProperties: false,
  required: ['item_id', 'log'],
  properties: { item_id: { type: 'string' }, log: objects, commits: objects, commands: objects },
});

/** @type {import('./index.js').Op} */
export const history = {
  args: {
    ids: { nargs: '+', help: 'the items', complete: 'item' },
    '--commits': { action: 'store_true', help: "add each item's commits, with the status in each" },
    '--commands': { action: 'store_true', help: "add each item's commands from the command history" },
  },
  schema: SCHEMA,
  run: async ({ ids, commits: withCommits, commands: withCommands }, store) => {
    /** The records, from `ctx`: a commit view with `--commits`, else the backlog on disk. */
    const records = (/** @type {import('../../store/items.js').StoreContext} */ ctx) => {
      const items = /** @type {string[]} */ (ids).map((id) => existingItem(ctx, id));
      const history = withCommits ? itemHistory(ctx, items) : null;
      const logs = history ? null : itemLogs(ctx, items);
      const commands = withCommands ? itemCommands(ctx, items) : null;
      return items.map(({ id }) => ({
        item_id: id,
        ...(history ? history.get(id) : { log: logs?.get(id) }),
        ...(commands && { commands: commands.get(id) }),
      }));
    };
    return withCommits ? records(await commitView(store)) : await withLock(store.backlogDir, () => records(store));
  },
};
