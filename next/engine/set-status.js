/**
 * set-status.js — the `set_status` step and its start check (S-2134).
 *
 * A box of a flow runs `set_status` with `{ created_in, children, types }`. The step changes the
 * status of other items than the one whose flow runs. It takes each item that
 *
 *   - has a type that `types` names, the status `from` of that type, the run state `idle`, and no
 *     process that holds its item lock (a flow that starts on it); and
 *   - was created in a session of this item at a box that `created_in` names (the `by` and `box` of
 *     its `created` entry, which `bl new` writes), or, with `children`, is a child of this item, or,
 *     with `unit`, has this item as its work unit (`workUnit`), at any depth (S-2135).
 *
 * An item that the session found but did not plan (`found_by` in its `created` entry, from
 * `bl new --found-by`) is not taken, unless it is such a child or an item of the work unit (S-2134, Decision 11), or
 * its type's change has `found_by: true` (S-2135: a task is light, so it moves too).
 *
 * The status becomes `to`, with a `set_status` entry in the item's log. An item that fails the status
 * gate of `to` (a dependency entry, for example) stays at `from`, and the step's note names it and
 * the failing entries. The outcome is `success` in each case.
 *
 * The step decides with no lock, so that a gate's predicate may run `bl`, which takes the backlog
 * lock. Then it commits in one store write of its own (`ctx.commit`), under the backlog lock, only
 * when no other `bl` command committed since the decision and no item to change was edited; else it
 * decides again. So it commits on what it read (the states, the logs, the containment and the
 * dependencies), and keeps every other change. That commit comes before the box's: a crash between the two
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
import { headOf } from '../store/commit.js';
import { childrenOf, graphValues, workUnit } from '../store/graphs.js';
import { STATE, readState } from '../store/item-json.js';
import { backlogText, listItems } from '../store/items.js';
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
 * @property {boolean} [unit]  also each item whose work unit is this item, whoever created it
 * @property {Record<string, { from: string, to: string, found_by?: boolean }>} types  item type → its
 *   change; `found_by` also takes an item that the session filed with `--found-by`
 */

/** The step's name in the catalogue (`STEPS` of `flow-set.js`). */
const SET_STATUS = 'set_status';

/** How many times the step decides again when the backlog changed between its decision and its commit. */
const TRIES = 5;

/**
 * @typedef {object} Move  an item that the step changes
 * @property {import('../store/items.js').Item} item
 * @property {Record<string, any>} state  its `state.json`, as the decision read it
 * @property {{ from: string, to: string }} change
 * @property {Array<{ path: string, text: string|null }>} files  its `state.json` and `log.jsonl`, as
 *   the backlog held them before the decision read them
 */

/**
 * The step's decision on the backlog as it is now: the items to change, and a note for each item
 * that the status gate holds. It takes no lock, so a gate's predicate may run `bl`.
 * @param {import('../steps/index.js').StepContext} step
 * @param {SetStatus} args
 * @returns {Promise<{ moves: Move[], held: string[] }>}
 */
async function decide(step, { created_in, children, unit = false, types }) {
  const graphs = graphValues(step);
  const own = new Set(children ? childrenOf(graphs, step.id) : []);
  const read = recordReader(step);
  /** @type {Move[]} */
  const moves = [];
  const held = [];
  for (const item of listItems(step)) {
    const change = Object.hasOwn(types, item.type) ? types[item.type] : undefined;
    if (change === undefined) continue;
    // The texts before the reads: a change after them shows at the commit (`setStatus`).
    const files = [STATE, LOG].map((file) => ({ path: `${item.path}/${file}`, text: '' }));
    for (const file of files) file.text = backlogText(step, file.path);
    const state = /** @type {Record<string, any>|null} */ (readState(step, item));
    if (state?.status !== change.from || state.run !== 'idle' || itemHolder(step.backlogDir, item.id) !== null) {
      continue;
    }
    if (!own.has(item.id) && !(unit && item.id !== step.id && workUnit(step, graphs, item.id) === step.id)) {
      const created = newest(readJsonl(step, item, LOG), ['created']);
      if (created?.by !== step.id || !created_in.includes(created.box)) continue;
      if (created.items?.found_by !== undefined && change.found_by !== true) continue;
    }
    const failing = await statusGate(step, engineRecord(step, read(item.id)), change.to);
    if (failing.length > 0) {
      held.push(`${item.id} stays ${change.from}: ${failing.map(({ text }) => text).join(', ')}`);
      continue;
    }
    moves.push({ item, state, change, files });
  }
  return { moves, held };
}

/**
 * The step (`decide`), then its commit, in one store write of its own (`step.commit`). Under the
 * backlog lock, the commit first checks that no other store write committed since the decision
 * (the backlog's `HEAD`), that no item to change has a flow that holds its item lock, and that its
 * `state.json` and `log.jsonl` hold what they held before the decision read them (a hand edit). If
 * one check fails, it writes nothing and the step decides again on the changed backlog, up to
 * `TRIES` times. So the commit holds what the decision read, with every other change kept.
 * @type {NonNullable<Step['run']>}
 */
async function setStatus(step, /** @type {SetStatus} */ args) {
  for (let tries = 1; ; tries += 1) {
    const head = headOf(step.backlogDir);
    const { moves, held } = await decide(step, args);
    let stale = false;
    await step.commit(SET_STATUS, (w) => {
      stale =
        headOf(step.backlogDir) !== head ||
        moves.some(
          ({ item, files }) =>
            itemHolder(step.backlogDir, item.id) !== null ||
            files.some(({ path, text }) => backlogText(step, path) !== text),
        );
      if (stale) return;
      for (const { item, state, change } of moves) {
        w.state(item.id, { ...state, status: change.to });
        w.log(item.id, {
          at: now(),
          event: SET_STATUS,
          from: change.from,
          status: change.to,
          by: step.id,
          box: step.box,
        });
      }
    });
    if (!stale) {
      const note = [...moves.map(({ item, change }) => `${item.id} to ${change.to}`), ...held].join('; ');
      return note === '' ? 'success' : { outcome: 'success', note };
    }
    if (tries === TRIES) {
      throw new Error(`the backlog changed before each of ${TRIES} commits of the step, so it changed no item`);
    }
  }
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
      ...(!Object.hasOwn(ctx.flowSet.flows, type)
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
      unit: { type: 'boolean' },
      types: {
        type: 'object',
        minProperties: 1,
        additionalProperties: {
          type: 'object',
          properties: { from: NAME, to: NAME, found_by: { type: 'boolean' } },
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
