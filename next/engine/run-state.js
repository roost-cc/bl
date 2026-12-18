/**
 * run-state.js — reading an item's run state, and the flow-change reset
 * (F-139 D6).
 *
 *   - `readRunState(ctx, id, state)` gives the run state as `bl` reads it: a
 *     stored `active: <box>` of this host whose item lock no process holds is
 *     `interrupted: <box>` (D-3, D-50). The lock is local, so an `active` of
 *     another host reads as stored (D-4).
 *   - `checkAgainstFlow(ctx, type, state)` finds what the stored state names
 *     that the type's statuses (`statusesOf`) or its current flow no longer
 *     have, and gives the reset state and its `reset` log entry (D-46,
 *     Decision A3). It writes nothing: the runner writes the reset, under the
 *     item lock, before an invocation starts.
 */

import { hostname } from 'os';
import STATE_SCHEMA from '../config/schemas/state.schema.json' with { type: 'json' };
import { holderOf } from '../lib/kernel-lock.js';
import { itemLockPath } from '../lib/lock.js';
import { statusesOf } from '../store/items.js';

/** @typedef {import('./conditions.js').EngineContext} EngineContext */

/**
 * @typedef {object} State  an item's `state.json` (`config/schemas/state.schema.json`)
 * @property {string} status
 * @property {string} run  `idle`, `active: <box>`, `waiting: <box>`, `gated: <to status>` or `gated before: <box>`
 * @property {Record<string, { value?: number, threshold?: number }>} [counters]
 * @property {Record<string, Record<string, unknown>>} [changes]  repo name → its change on the forge
 * @property {Record<string, string>} [bases]  repo name → the base branch that `prepare` recorded (F-143 D3)
 * @property {Record<string, string>} [joined]  repo name → the base tip that `join` merged in (F-183 Decision A2)
 * @property {Record<string, string>} [merged]  repo name → the merge commit that `merge` pushed (F-183 Decision A2)
 * @property {string} [host]  with `active` only: the host that runs the box
 * @property {string} [next]  with `idle` only: the box where the next invocation starts
 * @property {{ box: string, outcome: string }} [held]  with `gated` only: the arrow that holds the transition
 * @property {{ box: string, profile: string, id: string, chosen?: true }} [session]  with `active`, `waiting`,
 *   `gated before` or `idle` only: the agent session of the box that runs (F-141 D8), of the session at the
 *   wait box (F-156 D3), or of the box of `gated before` or `next`, kept so that `bl resume` continues it
 *   (S-2136); `chosen` when an `--agent` override chose its profile (S-2136 Decision 5)
 * @property {{ box: string, outcome: 'success'|'failure', note?: string }} [applied]  with `active` only: the
 *   step result of the box's agent result, whose effects are committed (F-142 Decision A3)
 */

/**
 * The fields of `state.json` that the runner owns (F-143 D3): `status`, `run`,
 * and each field that goes only with a run state, which the state schema's
 * `dependentSchemas` lists (`host`, `next`, `held`, `session`, `applied`).
 */
const RUNNER_FIELDS = new Set(['status', 'run', ...Object.keys(STATE_SCHEMA.dependentSchemas)]);

/**
 * The fields of a `state.json` value that the runner does not own
 * (`RUNNER_FIELDS`), such as `counters`, `changes` and `bases` (F-143 D3):
 * the runner keeps them from the last commit, and a step's staged state
 * replaces only the ones it gives.
 * @param {Partial<State>} state
 * @returns {Record<string, unknown>}
 */
export const keptFields = (state) =>
  Object.fromEntries(Object.entries(state).filter(([field]) => !RUNNER_FIELDS.has(field)));

/**
 * @typedef {object} Reset  a flow-change reset (D-46)
 * @property {State} state  the state after the reset
 * @property {{ event: 'reset', run: string, status: string, from_status?: string, note: string }} entry
 *   the `reset` log entry without its `at`
 */

/**
 * A stored run state's kind (`idle`, `active`, `waiting`, `gated` or
 * `gated before`) and its box or `to` status (`''` for `idle`).
 * @param {string} run
 */
export function parseRun(run) {
  const at = run.indexOf(': ');
  return at === -1 ? { kind: run, arg: '' } : { kind: run.slice(0, at), arg: run.slice(at + 2) };
}

/**
 * The kinds of a held run state (`parseRun`): a suspended run, whose unit a live process holds
 * only while it holds the item lock (D-500). `bl next` skips such a unit, and `bl watch` gives a
 * `held` record for it (F-225 Decision A8).
 */
export const HELD_KINDS = new Set(['waiting', 'gated', 'gated before']);

/**
 * The run state of the item `id` as `bl` reads it (D-3, D-4, D-50): the
 * stored run state, except that a stored `active: <box>` of this host whose
 * item lock no process holds reads `interrupted: <box>`. An `active` whose
 * `host` is another host reads as stored: only `bl` on that host can tell a
 * live invocation from a crashed one, so the caller names `state.host`. An
 * `active` with no `host` is this host's. A `gated` or `gated before` with no
 * lock holder reads as stored.
 * @param {{ backlogDir: string }} ctx
 * @param {string} id  the item's id in its printed form, `S-123`
 * @param {State} state  the item's stored state
 * @returns {string}
 */
export function readRunState(ctx, id, state) {
  if (parseRun(state.run).kind !== 'active' || holderOf(itemLockPath(ctx.backlogDir, id)) !== null) return state.run;
  return lockedRunState(state);
}

/**
 * The run state of an item whose item lock the caller holds, as `bl` reads
 * it: no other process runs a stored `active: <box>` of this host, so it
 * reads `interrupted: <box>` (D-50). An `active` of another host reads as
 * stored (D-4). The runner reads it for an entry's checks (F-152 D6), and
 * `wayOn` for a resume (F-152 D2).
 * @param {State} state  the item's stored state
 * @returns {string}
 */
export function lockedRunState(state) {
  const { kind, arg } = parseRun(state.run);
  return kind === 'active' && (state.host ?? hostname()) === hostname() ? `interrupted: ${arg}` : state.run;
}

/**
 * The flow-change reset of an item of the type `type` (D-46), or `null` when
 * everything its stored state names exists: the status and the `to` status
 * of `gated` among the type's statuses (`statusesOf`); in the type's flat
 * flow, the node of `active`, `waiting` or `gated before`, the arrow that
 * `held` names, and that arrow's `status`, which must be `to`; the node of
 * `next`. Otherwise the state becomes `idle` with no `next`, `held` or
 * `host`, the status stays or, when it is gone, becomes the type's `initial`,
 * and every field that the runner does not own stays (`keptFields`).
 * @param {EngineContext} ctx
 * @param {string} type  an item type that has a flow
 * @param {State} state  the item's stored state
 * @returns {Reset|null}
 */
export function checkAgainstFlow(ctx, type, state) {
  const flow = ctx.flowSet.flows[type];
  const statuses = statusesOf(ctx, type);
  const hasStatus = (/** @type {string} */ status) => statuses.all.includes(status);
  const hasNode = (/** @type {string} */ id) => Object.hasOwn(flow.nodes, id);
  /** @type {string[]} */
  const gone = [];
  if (!hasStatus(state.status)) gone.push(`the status '${state.status}'`);
  const { kind, arg } = parseRun(state.run);
  if (kind === 'gated') {
    if (!hasStatus(arg)) gone.push(`the status '${arg}'`);
    else if (state.held !== undefined) {
      const { box, outcome } = state.held;
      const arrows = hasNode(box) ? flow.nodes[box].arrows : {};
      const arrow = Object.hasOwn(arrows, outcome) ? arrows[/** @type {'success'|'failure'} */ (outcome)] : null;
      if (arrow == null) gone.push(`the ${outcome} arrow of the box '${box}'`);
      else if (arrow.status !== arg) gone.push(`the status '${arg}' on the ${outcome} arrow of the box '${box}'`);
    }
  } else if (kind !== 'idle' && !hasNode(arg)) gone.push(`the box '${arg}'`);
  if (state.next !== undefined && !hasNode(state.next)) gone.push(`the box '${state.next}'`);
  if (gone.length === 0) return null;

  const status = hasStatus(state.status) ? state.status : statuses.initial;
  return {
    state: { status, run: 'idle', ...keptFields(state) },
    entry: {
      event: 'reset',
      run: state.run,
      status,
      ...(status === state.status ? {} : { from_status: state.status }),
      note: `no longer in the ${type} flow: ${[...new Set(gone)].join(', ')}`,
    },
  };
}
