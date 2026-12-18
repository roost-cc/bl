/**
 * wake.js — the wake of a process that a gate or a `wait` box suspended
 * (F-152 D3; flows.md, "Waking a suspended process", D-21, D-22).
 *
 * `waitForWake(ctx, { failing, agents, open, child, since })` resolves at the
 * first of six sources, and removes the watchers of all of them before it resolves:
 *
 *   1. `reflog`: a change of the backlog's `HEAD` reflog, the file that
 *      `git rev-parse --git-path logs/HEAD` names. Every commit, pull, merge
 *      and reset changes it. The changes of one burst give one wake: it
 *      resolves `BURST_MS` after the last change;
 *   2. `signal`: SIGUSR2, which `bl resume` sends (D-22);
 *   3. `timer`: `gate_recheck_minutes` of the flow set (D-21) after `since`,
 *      the time that the timer counts from, or after the start of the wait
 *      when `since` is absent. The runner gives the time of its last pull, so
 *      a local wake does not start the timer again (F-227 D3); when that time
 *      has passed before the wait starts, the timer wakes the process at once;
 *   4. `capacity`: when a failing entry calls `has_capacity()`, a profile of
 *      `agents` that has capacity after `open` ran and had none before it
 *      (with no `open`, the profiles are asked once, after the start);
 *      else the earliest `resets_at` in the future among the profiles that
 *      have no capacity, when it comes before the timer is due. A profile with
 *      `resets_at: null` adds none;
 *   5. `recheck`: `open`, the caller's check of the item, run once after the
 *      other sources start, gives true. So a change between the caller's
 *      last check and the start of the watchers wakes the process too;
 *   6. `child`: `child`, a promise that settles when a process that
 *      `run_children` started ends, or when a running child's item lock is
 *      released (F-184 D3).
 *
 * A wake of sources 1 to 3 or 6 while `open` or the capacity calls still run ends
 * the wait at once, and an error of theirs after it does not replace it.
 *
 * It watches the reflog's directory, not the file, so a rewrite of the file
 * (a `git reflog expire` renames a new file over it) still wakes it.
 */

import { watch } from 'fs';
import { basename, dirname, resolve } from 'path';
import { celEnvironment, celNodes } from '../config/cel.js';
import { gitOut } from '../lib/child.js';
import { capacityOf } from '../steps/capacity.js';

/**
 * @typedef {import('./conditions.js').EngineContext} EngineContext
 * @typedef {import('./gates.js').FailingEntry} FailingEntry
 * @typedef {import('../adapters/index.js').Capacity} Capacity
 * @typedef {'reflog'|'signal'|'timer'|'capacity'|'recheck'|'child'} WakeSource
 */

/** How long the reflog stays unchanged before its burst of changes wakes the process, in ms. */
export const BURST_MS = 500;

/**
 * Whether the failing entry `failing` calls `has_capacity()`. A dependency
 * entry evaluates over another item, which has no agent box, so it never does.
 * @param {import('@marcbachmann/cel-js').Environment} env
 * @param {FailingEntry} failing
 */
function callsCapacity(env, { entry }) {
  if (typeof entry === 'object' && 'item' in entry) return false;
  const expr = typeof entry === 'string' ? entry : entry.condition;
  return [...celNodes(env.parse(expr).ast)].some(
    ({ op, args }) => op === 'call' && /** @type {unknown[]} */ (args)[0] === 'has_capacity',
  );
}

/**
 * The capacity of each profile of `agents` (source 4), from its adapter; none
 * when no failing entry calls `has_capacity()`.
 * @param {EngineContext} ctx
 * @param {readonly FailingEntry[]} failing
 * @param {readonly string[]|undefined} agents
 * @returns {Promise<Map<string, Capacity>>}
 */
async function capacities(ctx, failing, agents) {
  /** @type {Map<string, Capacity>} */
  const found = new Map();
  if (agents === undefined) return found;
  const env = celEnvironment(ctx.config.celInputs);
  if (!failing.some((entry) => callsCapacity(env, entry))) return found;
  for (const name of new Set(agents)) found.set(name, await capacityOf(ctx, name));
  return found;
}

/**
 * The time of the earliest capacity reset among `found` (source 4), in ms
 * since the epoch, or `null` when there is none to wait for. The caller
 * schedules it from the time, so the capacity calls do not move it later.
 * @param {Map<string, Capacity>} found
 * @param {number} start  the start of the wait: a reset before it is in the past
 * @returns {number|null}
 */
function earliestReset(found, start) {
  const resets = [...found.values()].flatMap(({ available, resets_at }) => {
    // A reset in the past would wake the process at once, again and again: the timer covers it.
    // One after the start of the wait, while `open` or the capacity calls ran, still wakes it at once.
    const at = resets_at === null ? NaN : Date.parse(resets_at);
    return !available && at > start ? [at] : [];
  });
  return resets.length === 0 ? null : Math.min(...resets);
}

/**
 * Resolve at the next wake of a suspended process, with its source.
 * @param {EngineContext} ctx
 * @param {{ failing: readonly FailingEntry[], agents?: readonly string[],
 *   open?: () => Promise<boolean>, child?: Promise<unknown>, since?: number }} suspend  the failing
 *   entries that hold the item, the `agents` list that the box's step gate checked, whether the item
 *   can go on now (source 5), a promise that settles when a child process ends (source 6), and the
 *   time that the timer counts from, in ms since the epoch (source 3)
 * @returns {Promise<WakeSource>}
 * @throws {Error} when the capacity call of a profile fails, or `open` throws, before any wake
 */
export async function waitForWake(ctx, { failing, agents, open, child, since }) {
  const reflog = resolve(ctx.backlogDir, gitOut(ctx.backlogDir, ['rev-parse', '--git-path', 'logs/HEAD']));
  const recheck = ctx.flowSet.gateRecheckMinutes * 60_000;
  /** @type {NodeJS.Timeout[]} */
  const timers = [];
  /** @type {NodeJS.Timeout|undefined} */
  let burst;
  /** @type {(source: WakeSource) => void} */
  let wake = () => {};
  const woken = new Promise((/** @type {(source: WakeSource) => void} */ done) => (wake = done));
  const onSignal = () => wake('signal');
  // The watcher starts first, so a commit during the capacity calls below still wakes the process.
  const watcher = watch(dirname(reflog), (_event, name) => {
    if (name !== null && name !== basename(reflog)) return;
    clearTimeout(burst);
    burst = setTimeout(() => wake('reflog'), BURST_MS);
  });
  process.on('SIGUSR2', onSignal);
  // A promise has no listener to remove. A settle after the wait calls `wake` of a resolved
  // promise, which does nothing.
  child?.then(
    () => wake('child'),
    () => wake('child'),
  );
  const start = Date.now();
  const due = (since ?? start) + recheck;
  timers.push(setTimeout(() => wake('timer'), Math.max(0, due - start)));
  // Set when the wait ends, so a check that still runs then adds no timer.
  let ended = false;
  /** `open` and the capacity calls, which wake the process with sources 4 and 5. */
  const checks = async () => {
    const before = open === undefined ? undefined : await capacities(ctx, failing, agents);
    // The other sources have started: a change after this check reaches one of them.
    if (open !== undefined && (await open())) return wake('recheck');
    const after = await capacities(ctx, failing, agents);
    // A profile that got capacity while `open` ran: `open` may have checked the gate before it.
    // One that had capacity before `open` too does not wake: the gate saw it, and it holds the
    // item for another reason.
    if ([...after].some(([name, { available }]) => available && before?.get(name)?.available === false)) {
      return wake('capacity');
    }
    const at = earliestReset(after, start);
    if (!ended && at !== null && at < due) {
      timers.push(setTimeout(() => wake('capacity'), Math.max(0, at - Date.now())));
    }
  };
  try {
    // The first wake wins: a check that still runs does not hold it back, and a check that fails
    // after it does not replace it. A check that fails before any wake fails the wait.
    return await Promise.race([woken, checks().then(() => woken)]);
  } finally {
    ended = true;
    watcher.close();
    clearTimeout(burst);
    timers.forEach(clearTimeout);
    process.off('SIGUSR2', onSignal);
  }
}
