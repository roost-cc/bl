/**
 * history.js — `bl history <id>…`: each item's log and, with `--commits`, its commits (F-151 D3;
 * commands.md, the `history` line; history.md, "One history reader", D-618).
 *
 * The op checks every id with `existingItem` before it reads, then gives one record per item, in
 * the order given: `{ item_id, log, commits? }`. It reads the logs with one `itemLogs` or, with
 * `--commits`, the logs and the commits with one `itemHistory`, so the commits of all the items
 * cost one `git log` and one `git cat-file --batch`, and each log comes from the same commit as
 * the item's commits. It reads under the backlog lock, so no store write lands between the reads.
 */

import { withLock } from '../../lib/lock.js';
import { itemHistory, itemLogs } from '../../store/history.js';
import { existingItem } from '../../store/items.js';

const objects = Object.freeze({ type: 'array', items: { type: 'object' } });

/** The record: the item, its log entries and, with `--commits`, its commit entries. */
const SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'history-record.schema.json',
  type: 'object',
  additionalProperties: false,
  required: ['item_id', 'log'],
  properties: { item_id: { type: 'string' }, log: objects, commits: objects },
});

/** @type {import('./index.js').Op} */
export const history = {
  args: {
    ids: { nargs: '+', help: 'the items', complete: 'item' },
    '--commits': { action: 'store_true', help: "add each item's commits, with the status in each" },
  },
  schema: SCHEMA,
  run: async ({ ids, commits: withCommits }, ctx) =>
    await withLock(ctx.backlogDir, () => {
      const items = /** @type {string[]} */ (ids).map((id) => existingItem(ctx, id));
      if (withCommits) {
        const history = itemHistory(ctx, items);
        return items.map(({ id }) => ({ item_id: id, ...history.get(id) }));
      }
      const logs = itemLogs(ctx, items);
      return items.map(({ id }) => ({ item_id: id, log: logs.get(id) }));
    }),
};
