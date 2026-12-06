/**
 * state-fields.js — the one way a step commits its own fields of the item's
 * `state.json` at once (F-183, "Shared behaviour"): `bases` (`prepare`),
 * `changes` (`open_pr`), `joined` (`join`), `merged` (`merge`), and the drop
 * of `bases` (`cleanup`). A child's `prepare` writes its parent's `bases`
 * through it too, with a step context whose `id` is the parent (F-184 D4).
 */

import { readState } from '../store/item-json.js';
import { existingItem } from '../store/items.js';

/** @typedef {import('./index.js').StepContext} StepContext */

/**
 * Commit at once (`ctx.commit`, with `message`) the item's `state.json` with
 * the fields that `edit` gives over the rest. `edit` gets `state.json` as the
 * commit reads it, under the backlog lock, so what another writer committed
 * since the step began stays. A field that `edit` gives as `undefined` is
 * dropped. When `edit` gives `null`, the commit writes nothing.
 * @param {StepContext} ctx
 * @param {string} message
 * @param {(state: Record<string, any>) => Record<string, unknown> | null} edit
 * @returns {Promise<void>}
 */
export async function commitState(ctx, message, edit) {
  await ctx.commit(message, (w) => {
    const state = /** @type {Record<string, any>} */ (readState(ctx, existingItem(ctx, ctx.id)));
    const fields = edit(state);
    if (fields === null) return;
    const next = { ...state, ...fields };
    for (const [field, value] of Object.entries(fields)) if (value === undefined) delete next[field];
    w.state(ctx.id, /** @type {any} */ (next));
  });
}
