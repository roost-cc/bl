/**
 * attach.js — `bl attach <child> <parent>` and `bl detach <child> <parent>`:
 * one containment edge added or taken out, in one store write (F-190 D4;
 * commands.md, "`attach` and `detach`", D-425). A move is a detach, then an
 * attach (D-426).
 *
 * Inside the store write, the op reads the child's record and refuses it when
 * its status has the property `started` (`statusHas`, D-769): the child's
 * commits are on a branch, so its parent must not change. Then it calls the
 * edge helper (`attachEdge` or `detachEdge`, F-190 D1), whose errors name a
 * slot that no parent type fits, a full slot and its holder, and a parent that
 * does not hold the child. The store write's graph checks run on the result.
 * An attach of an edge that is already there changes nothing, so the store
 * write makes no commit, and the op still gives its record. Each id must name
 * an item: the edge helpers trust their ids.
 */

import { statusHas } from '../../engine/conditions.js';
import { attachEdge, detachEdge } from '../../store/graphs.js';
import { existingItem } from '../../store/items.js';
import { record } from '../../store/record.js';
import { storeWrite } from '../../store/write.js';

/** The two arguments of each op. */
const ARGS = Object.freeze({
  child: Object.freeze({ help: 'the child item', complete: 'item' }),
  parent: Object.freeze({ help: 'the parent item', complete: 'item' }),
});

/** The JSON Schema of the record of each op. */
const SCHEMA = Object.freeze({
  type: 'object',
  required: ['item_id', 'parent', 'slot'],
  properties: {
    item_id: { type: 'string', description: 'the child' },
    parent: { type: 'string', description: 'the parent' },
    slot: { type: 'string', description: "the child's slot that holds or held the edge" },
  },
  additionalProperties: false,
});

/**
 * The op `verb`, which changes the edge with `edge` (`attachEdge` or
 * `detachEdge`), with `words` in its commit message: `<child>: <words>
 * <parent> (bl <verb>)`.
 * @param {string} verb
 * @param {string} words
 * @param {typeof attachEdge} edge
 * @returns {import('./index.js').Op}
 */
const edgeOp = (verb, words, edge) => ({
  args: ARGS,
  schema: SCHEMA,
  run: async (args, ctx) => {
    const child = existingItem(ctx, /** @type {string} */ (args.child)).id;
    const parent = existingItem(ctx, /** @type {string} */ (args.parent)).id;
    return await storeWrite(ctx, { message: `${child}: ${words} ${parent} (bl ${verb})` }, async (w) => {
      const current = record(ctx, child);
      if (await statusHas(ctx, current, 'started')) {
        throw new Error(
          `${child} is started (status ${current.status}); bl ${verb} changes no started item, because its commits are on a branch`,
        );
      }
      return { item_id: child, parent, slot: edge(ctx, w, child, parent) };
    });
  },
});

/** @type {import('./index.js').Op} */
export const attach = edgeOp('attach', 'attach to', attachEdge);

/** @type {import('./index.js').Op} */
export const detach = edgeOp('detach', 'detach from', detachEdge);
