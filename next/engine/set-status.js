/**
 * set-status.js — the `set_status` step and its start check (S-2134).
 *
 * A box of a flow runs `set_status` with `{ created_in, children, types }`. The step changes the
 * status of other items than the one whose flow runs. It takes each item that
 *
 *   - has a type that `types` names, the status `from` of that type, the run state `idle`, and no
 *     process that holds its item lock (a flow that starts on it); and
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
 * The step reads and writes in one store write of its own (`ctx.commit`), under the backlog lock, so
 * no other `bl` command changes what it reads (the states, the logs, the containment and the
 * dependencies) before its commit. That commit comes before the box's: a crash between the two
 * leaves the items moved and the box at `active`, and `bl resume` runs the step again, which finds
 * no item at `from` (Decision 10). A flow that starts on an item reads its state under its item lock
 * only, so the runner checks the state again in its first commit (`runner.js`).
 *
 * It lives in `engine/`, because it evaluates status gates, and `steps/` may not import `engine/` (the
 * layer rule).
 */

import { itemHolder } from '../lib/lock.js';
import { boxFaults, NAME, typeStatusProblems } from '../steps/box-faults.js';
import { SESSION_STEPS } from '../steps/capacity.js';
import { childrenOf, graphValues } from '../store/graphs.js';
import { readState } from '../store/item-json.js';
import { listItems } from '../store/items.js';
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

/** The step's name in the catalogue (`STEPS` of `flow-set.js`). */
const SET_STATUS = 'set_status';

/** @type {NonNullable<Step['run']>} */
async function setStatus(step, /** @type {SetStatus} */ { created_in, children, types }) {
  /** @type {string[]} */
  let notes = [];
  await step.commit(SET_STATUS, async (w) => {
    const own = new Set(children ? childrenOf(graphValues(step), step.id) : []);
    const read = recordReader(step);
    const moved = [];
    const held = [];
    for (const item of listItems(step)) {
      const change = types[item.type];
      if (change === undefined) continue;
      const state = /** @type {Record<string, any>|null} */ (readState(step, item));
      if (state?.status !== change.from || state.run !== 'idle' || itemHolder(step.backlogDir, item.id) !== null) {
        continue;
      }
      if (!own.has(item.id)) {
        const created = newest(readJsonl(step, item, LOG), ['created']);
        if (created?.by !== step.id || !created_in.includes(created.box)) continue;
        if (created.items?.found_by !== undefined) continue;
      }
      const failing = await statusGate(/** @type {any} */ (step), engineRecord(step, read(item.id)), change.to);
      if (failing.length > 0) {
        held.push(`${item.id} stays ${change.from}: ${failing.map(({ text }) => text).join(', ')}`);
        continue;
      }
      w.state(item.id, { ...state, status: change.to });
      w.log(item.id, {
        at: now(),
        event: SET_STATUS,
        from: change.from,
        status: change.to,
        by: step.id,
        box: step.box,
      });
      moved.push(`${item.id} to ${change.to}`);
    }
    notes = [...moved, ...held];
  });
  const note = notes.join('; ');
  return note === '' ? 'success' : { outcome: 'success', note };
}

/**
 * The problems of a `set_status` box's `with` (`problems` of a step): a `created_in` entry that is no
 * box of the flow, or a box that runs no agent session (only a session's `bl new` logs its box); a
 * type with no flow or no item definition; a `from` or `to` that is no status of its type; and a
 * `from` that equals its `to`, which would log a change that changes nothing.
 * @type {NonNullable<Step['problems']>}
 */
function problems(ctx, name, flow, /** @type {SetStatus} */ { created_in, types }) {
  return [
    ...created_in.flatMap((box) => {
      if (!Object.hasOwn(flow.nodes, box)) return [`created_in '${box}' is not a box of the flow '${name}'`];
      const { step } = flow.nodes[box];
      if (SESSION_STEPS.includes(/** @type {string} */ (step))) return [];
      return [
        `created_in '${box}' runs no agent session: its step is ${step ?? 'none'}, not ${SESSION_STEPS.join(' or ')}`,
      ];
    }),
    ...Object.entries(types).flatMap(([type, { from, to }]) => [
      // The run evaluates the status gate of `to`, which the type's flow defines.
      ...(ctx.flowSet.flows[type] === undefined
        ? [`the type '${type}' has no flow, so no status gate of '${to}'`]
        : []),
      ...typeStatusProblems(ctx, type, { from, to }),
      ...(from === to ? [`from and to of the type '${type}' are both '${from}'`] : []),
    ]),
  ];
}

/**
 * The start faults of a flow set's `set_status` boxes (`problems`). `start.js` calls it after
 * `buildFlowSet`, as it calls the other box checks.
 * @param {import('../store/items.js').StoreContext} storeCtx
 * @param {import('./flow-set.js').FlowSet} flowSet
 * @returns {import('../config/files.js').Fault[]}
 */
export function setStatusFaults(storeCtx, flowSet) {
  return boxFaults(storeCtx, flowSet, SET_STATUS, problems);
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
  problems,
  run: setStatus,
});
