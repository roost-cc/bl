/**
 * set-status.js — the `set_status` step and its start check (S-2134).
 *
 * A box of a flow runs `set_status` with `{ created_in, children, types }`. The step changes the
 * status of other items than the one whose flow runs. It takes each item that
 *
 *   - has a type that `types` names, the status `from` of that type, and the run state `idle`; and
 *   - was created in a session of this item at a box that `created_in` names (the `by` and `box` of
 *     its `created` entry, which `bl new` writes), or, with `children`, is a child of this item.
 *
 * An item that the session found but did not plan (`found_by` in its `created` entry, from
 * `bl new --found-by`) is not taken, unless it is such a child (S-2134, Decision 11).
 *
 * The status becomes `to`, with a `set_status` entry in the item's log. An item that fails the status
 * gate of `to` (a dependency entry, for example) stays at `from`, and the step's note names it and
 * the failing entries. The outcome is `success` in each case.
 *
 * The step stages its changes through `ctx.stage`, so they go into the box's one commit: after a
 * crash, either each status changed and the box has its outcome, or nothing changed and the box runs
 * again.
 *
 * It lives in `engine/`, because it evaluates status gates, and `steps/` may not import `engine/` (the
 * layer rule).
 */

import { childrenOf, graphValues } from '../store/graphs.js';
import { readState } from '../store/item-json.js';
import { listItems, statusesOf } from '../store/items.js';
import { LOG, newest, readJsonl } from '../store/jsonl.js';
import { recordReader } from '../store/record.js';
import { now } from '../store/write.js';
import { engineRecord } from './conditions.js';
import { statusGate } from './gates.js';

/**
 * @typedef {import('../steps/index.js').Step} Step
 * @typedef {object} SetStatus  the `with` of a `set_status` box
 * @property {string[]} created_in  the boxes of this flow whose sessions created the items
 * @property {boolean} children  also the item's own children, whoever created them
 * @property {Record<string, { from: string, to: string }>} types  item type → its change
 */

/** A non-empty string of the `with` schema. */
const NAME = Object.freeze({ type: 'string', minLength: 1 });

/** The step's name in the catalogue (`STEPS` of `flow-set.js`). */
const SET_STATUS = 'set_status';

/** Whether an item in `state` can take the change from the status `from`. */
const takes = (/** @type {Record<string, any>|null} */ state, /** @type {string} */ from) =>
  state?.status === from && state.run === 'idle';

/** @type {NonNullable<Step['run']>} */
async function setStatus(step, /** @type {SetStatus} */ { created_in, children, types }) {
  const own = new Set(children ? childrenOf(graphValues(step), step.id) : []);
  const read = recordReader(step);
  const moved = [];
  const held = [];
  for (const item of listItems(step)) {
    const change = types[item.type];
    if (change === undefined || !takes(readState(step, item), change.from)) continue;
    if (!own.has(item.id)) {
      const created = newest(readJsonl(step, item, LOG), ['created']);
      if (created?.by !== step.id || !created_in.includes(created.box)) continue;
      if (created.items?.found_by !== undefined) continue;
    }
    const failing = await statusGate(/** @type {any} */ (step), engineRecord(step, read(item.id)), change.to);
    if (failing.length === 0) moved.push({ item, ...change });
    else held.push(`${item.id} stays ${change.from}: ${failing.map(({ text }) => text).join(', ')}`);
  }
  // The note comes from the states read now. The staged write reads each one again under the backlog
  // lock, and throws when another writer changed it since, so the note says what the commit holds.
  step.stage((/** @type {import('../store/write.js').Writer} */ w) => {
    for (const { item, from, to } of moved) {
      const state = /** @type {any} */ (readState(step, item));
      if (!takes(state, from)) {
        throw new Error(`${item.id}: another writer changed its status or run state while the set_status step ran`);
      }
      w.state(item.id, { ...state, status: to });
      w.log(item.id, { at: now(), event: 'set_status', from, status: to, by: step.id, box: step.box });
    }
  });
  const note = [...moved.map(({ item, to }) => `${item.id} to ${to}`), ...held].join('; ');
  return note === '' ? 'success' : { outcome: 'success', note };
}

/**
 * The start faults of a flow set's `set_status` boxes: a `created_in` entry that is no box of the
 * flow, a type with no item definition, and a `from` or `to` that is no status of its type.
 * `start.js` calls it after `buildFlowSet`, as it calls the other box checks.
 * @param {import('../store/items.js').StoreContext} storeCtx
 * @param {import('./flow-set.js').FlowSet} flowSet
 * @returns {import('../config/files.js').Fault[]}
 */
export function setStatusFaults(storeCtx, flowSet) {
  /** @type {Map<string, import('../config/files.js').Fault>} */
  const faults = new Map();
  for (const [name, flow] of Object.entries(flowSet.flows)) {
    for (const node of Object.values(flow.nodes)) {
      if (node.step !== SET_STATUS) continue;
      const { created_in, types } = /** @type {SetStatus} */ (node.with);
      const problems = created_in
        .filter((box) => !Object.hasOwn(flow.nodes, box))
        .map((box) => `created_in '${box}' is not a box of the flow '${name}'`);
      for (const [type, change] of Object.entries(types)) {
        if (storeCtx.config.file('items', `${type}.yaml`) === undefined) {
          problems.push(`the type '${type}' has no item definition`);
          continue;
        }
        for (const key of /** @type {const} */ (['from', 'to'])) {
          if (!statusesOf(storeCtx, type).all.includes(change[key]))
            problems.push(`${key} '${change[key]}' is not a status of the type '${type}'`);
        }
      }
      // A subflow that two boxes run gives its box twice in the flat graph: one fault per problem of a box.
      const { file, path } = node.source;
      for (const message of problems) {
        faults.set(`${file}\0${path}\0${message}`, { file, path, rule: SET_STATUS, message });
      }
    }
  }
  return [...faults.values()];
}

/** @type {Step} */
export const set_status = Object.freeze({
  outcomes: Object.freeze(/** @type {const} */ (['success'])),
  with: {
    type: 'object',
    properties: {
      created_in: { type: 'array', items: NAME, minItems: 1 },
      children: { type: 'boolean' },
      types: {
        type: 'object',
        minProperties: 1,
        additionalProperties: {
          type: 'object',
          properties: { from: NAME, to: NAME },
          required: ['from', 'to'],
          additionalProperties: false,
        },
      },
    },
    required: ['created_in', 'children', 'types'],
    additionalProperties: false,
  },
  run: setStatus,
});
