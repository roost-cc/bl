/**
 * children.js — which children of a parent run, and which start next (F-184
 * D2; children.md, "Running children" and "Choosing among ready children",
 * D-57, D-62). The `run_children` step reads both functions; neither writes.
 *
 *   - `childStates(ctx, parent, { type, entry, until })` sorts each child of
 *     `parent` of the type `type` into finished, running, ready and stuck.
 *     "Ready" is the runner's own entry check (`entryRefusal`), so a child is
 *     ready exactly when the entry would start on it.
 *   - `pickOrder(ctx, ready, others, pick)` orders the ready children by
 *     `critical_path` or by `id`.
 */

import { itemHolder } from '../lib/lock.js';
import { agentList } from '../steps/capacity.js';
import { repoContexts } from '../steps/worktrees.js';
import { acyclic, childrenOf, graphValues, waitsFor } from '../store/graphs.js';
import { readState } from '../store/item-json.js';
import { existingItem } from '../store/items.js';
import { recordReader } from '../store/record.js';
import { byId } from '../store/write.js';
import { engineRecord } from './conditions.js';
import { checkAgainstFlow, lockedRunState, parseRun } from './run-state.js';
import { entryOf, entryRefusal, flowOf } from './runner.js';

/**
 * @typedef {import('./conditions.js').EngineContext} EngineContext
 * @typedef {import('./run-state.js').State} State
 * @typedef {object} ChildStates  the children of one type, each list in id order
 * @property {string[]} finished  status `until`, or `closed`
 * @property {string[]} running  a process holds the item lock, or the run state is `active` on another host
 * @property {string[]} locked  the running children whose item lock a process held when it was read
 * @property {string[]} ready  the entry's checks pass
 * @property {Array<{ id: string, why: string }>} stuck  the rest, each with the entry's refusal
 */

/**
 * Sort each child of `parent` in the containment graph whose type is `type`
 * (F-184 D2):
 *
 *   1. finished: its status is `until`, or it is `closed` (statuses.md,
 *      "Terminal and closed are derived");
 *   2. running: not finished, and a process holds its item lock, or its run
 *      state is `active` on another host (D-4). It reads the lock before the
 *      stored run state, and reads that as `lockedRunState` does, so an
 *      `active` of this host counts only through the lock. `locked` lists the
 *      running children whose lock a process held, so a caller can watch for
 *      the release; every other running child is `active` on another host;
 *   3. ready: neither, and `entryRefusal` of `entry` gives undefined, over
 *      the state after the flow-change reset that the entry would make;
 *   4. stuck: the rest, each with `entryRefusal`'s reason, which names the run
 *      state when the run state refuses the entry.
 * @param {EngineContext} ctx
 * @param {string} parent  the parent's id in its printed form
 * @param {{ type: string, entry: string, until: string }} args  `entry`, an entry of the type's flow
 * @returns {Promise<ChildStates>}
 */
export async function childStates(ctx, parent, { type, entry, until }) {
  const read = recordReader(ctx);
  /** @type {ChildStates} */
  const states = { finished: [], running: [], locked: [], ready: [], stuck: [] };
  const records = childrenOf(graphValues(ctx), parent)
    .map((id) => engineRecord(ctx, ctx.flowSet, read(id)))
    .filter((record) => record.type === type)
    .sort((a, b) => byId(a.item_id, b.item_id));
  for (const record of records) {
    const id = record.item_id;
    if (record.status === until || record.closed) {
      states.finished.push(id);
      continue;
    }
    // The lock first, then the stored run state as a lock holder reads it: an `active` of this
    // host counts only through the lock, so a lock released meanwhile never leaves a running
    // child out of `locked`.
    const locked = itemHolder(ctx.backlogDir, id) !== null;
    const item = existingItem(ctx, id);
    const state = /** @type {State} */ (readState(ctx, item));
    if (locked || parseRun(lockedRunState(state)).kind === 'active') {
      states.running.push(id);
      if (locked) states.locked.push(id);
      continue;
    }
    const flow = flowOf(ctx, item);
    const stored = checkAgainstFlow(ctx.flowSet, type, state)?.state ?? state;
    const why = await entryRefusal(ctx, item, flow, entry, stored, {
      repos: repoContexts({ ...ctx, id }),
      agents: agentList(flow.nodes[entryOf(item, flow, entry).start]),
    });
    if (why === undefined) states.ready.push(id);
    else states.stuck.push({ id, why });
  }
  return states;
}

/**
 * The ready children `ready` in the order `run_children` starts them (D-62):
 *
 *   - `id`: by id (`byId`);
 *   - `critical_path`: first the child with the longest chain of unfinished
 *     children that wait on it, then by id. A child X waits on a child Y when
 *     X's dependency entries name Y (`waitsFor`). The chain's length is the
 *     number of children on the longest such path. The unfinished children
 *     are `ready` and `others`; a waiting item outside them does not count.
 * @param {EngineContext} ctx
 * @param {readonly string[]} ready  the ready children (`childStates`)
 * @param {readonly string[]} others  the other unfinished children of the type: running and stuck
 * @param {'critical_path'|'id'} pick
 * @returns {string[]}
 */
export function pickOrder(ctx, ready, others, pick) {
  if (pick === 'id') return [...ready].sort(byId);
  const graphs = graphValues(ctx);
  // A cycle would make the chain endless; the store refuses one, but a file changed by hand can hold one.
  acyclic(graphs, 'dependency');
  const unfinished = [...ready, ...others];
  /** @type {Map<string, string[]>} each child → the unfinished children that wait on it */
  const waiters = new Map(unfinished.map((id) => [id, []]));
  for (const id of unfinished) {
    for (const on of waitsFor(graphs, id)) waiters.get(on)?.push(id);
  }
  /** @type {Map<string, number>} */
  const chains = new Map();
  /** @type {(id: string) => number} */
  const chain = (id) => {
    if (!chains.has(id)) {
      chains.set(id, Math.max(0, ...(waiters.get(id) ?? []).map((waiter) => 1 + chain(waiter))));
    }
    return /** @type {number} */ (chains.get(id));
  };
  return [...ready].sort((a, b) => chain(b) - chain(a) || byId(a, b));
}
