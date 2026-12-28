/**
 * depend.js — `bl depend <item> <status> <other> [<expression>] [--remove]`:
 * the entries of one item under one status of the dependency graph, added or
 * taken out in one store write.
 *
 * Without `--remove`, the op adds the entry `{ <other>: <expression> }` under
 * `<status>` of `<item>` (`addDependency`): `<item>` may not take `<status>`
 * while the expression on `<other>` is false. An entry that is already there
 * changes nothing, so the store write makes no commit, and the op still gives
 * its record. With `--remove`, it takes out every entry of `<other>` under
 * `<status>` (`removeDependencies`), and gives one record per removed entry.
 * The store write's graph checks run on the result: an id that names no item,
 * a node type that the graph does not take, a status that the item's type does
 * not have, a cycle, and an expression that does not compile as `bool`.
 *
 * Before it adds an entry, under the backlog lock, the op refuses when the
 * gated item has a fault that `bl-validate <id>` reports, or the other item
 * does and its status is not in its type's `closed` list (`refuseWork`): the
 * gate reads only the status of a closed item. `--remove` makes no such check,
 * so it can take out an entry that a change to the definition made wrong.
 */

import { addDependency, removeDependencies } from '../../store/graphs.js';
import { statusReader } from '../../store/item-json.js';
import { backlogText, existingItem, isClosedStatus } from '../../store/items.js';
import { refuseWork } from '../../store/validate.js';
import { storeWrite } from '../../store/write.js';
import { UsageError } from '../dispatch.js';

/** @type {import('./index.js').Op} */
export const depend = {
  args: {
    item: { help: 'the gated item', complete: 'item' },
    status: { help: 'the status that the entry gates' },
    other: { help: 'the item that the entry names', complete: 'item' },
    expression: { nargs: '?', help: 'the CEL condition on the other item; not with --remove' },
    '--remove': { action: 'store_true', help: 'remove every entry of the other item under the status' },
  },
  schema: {
    type: 'object',
    required: ['item_id', 'status', 'item', 'expression'],
    properties: {
      item_id: { type: 'string', description: 'the gated item' },
      status: { type: 'string', description: 'the status that the entry gates' },
      item: { type: 'string', description: 'the item that the entry names' },
      expression: { type: 'string', description: "the entry's CEL condition" },
    },
    additionalProperties: false,
  },
  run: async (args, ctx) => {
    const expression = /** @type {string|null} */ (args.expression ?? null);
    if (args.remove && expression !== null) throw new UsageError('--remove takes no expression');
    if (!args.remove && expression === null) throw new UsageError('an expression is required without --remove');
    const gated = existingItem(ctx, /** @type {string} */ (args.item)).id;
    const otherItem = existingItem(ctx, /** @type {string} */ (args.other));
    const other = otherItem.id;
    const status = /** @type {string} */ (args.status);
    const entry = (/** @type {string} */ expr) => ({ item_id: gated, status, item: other, expression: expr });
    if (expression !== null) {
      const message = `${gated}: depend on ${other} before ${status} (bl depend)`;
      return await storeWrite(ctx, { message }, (w) => {
        // The gate reads only the status of a closed other item, so it may differ from its definition.
        const otherStatus = statusReader(
          () => otherItem,
          (path) => backlogText(ctx, path),
        )(other);
        const otherClosed = isClosedStatus(ctx, otherItem.type, otherStatus);
        const worked = otherClosed ? [gated] : [gated, other];
        refuseWork(ctx, worked, `${gated}: bl depend adds no entry while ${worked.join(' or ')} has these faults:`);
        addDependency(ctx, w, gated, status, other, expression);
        return entry(expression);
      });
    }
    const message = `${gated}: remove the entries of ${other} before ${status} (bl depend --remove)`;
    return await storeWrite(ctx, { message }, (w) => removeDependencies(ctx, w, gated, status, other).map(entry));
  },
};
