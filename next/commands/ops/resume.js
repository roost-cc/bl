/**
 * resume.js — `bl resume <id> [--agent <profile>]`: open the session at the
 * wait box where the item waits, wake the process that holds the item, or
 * continue the item from its stored run state.
 *
 *   - First, on a closed item, the op refuses with `closedRefusal`'s
 *     message, whatever its run state: it opens no session, signals no
 *     process and writes nothing. A status that cannot be read is not closed.
 *   - Then, when the item or an open item under it has a fault that
 *     `bl-validate <id>` reports, the op refuses in the same way and lists the
 *     faults (`refuseFlow`): a `state.json` that is missing, cannot be read or
 *     fails its schema is one of them.
 *   - When the run state is `waiting: <box>` and the item's last log entry is
 *     no outcome for the box (`outcomeFor`), the op runs the interactive
 *     session at the box in its own terminal (`openSession`), whether or not
 *     a process holds the item, and streams the entries that the session
 *     committed. The outcome is the session's, or one that
 *     `bl outcome` logged during it, as the session's end write reads it
 *     (`ended`). With no outcome, it prints `<id>: no outcome; the item waits
 *     at <box>`, or `<id>: no outcome; the run state is <run>` when another
 *     write moved the item, and ends. When the item already went on from the
 *     outcome (`pending` is false), it prints `<id>: <outcome> recorded for
 *     <box>; the run state is <run>`, and ends.
 *     Else, with a holder it prints `<id>: <outcome> recorded for <box>;
 *     process <pid> goes on`: the outcome commit wakes the holder, which
 *     follows the box's arrow. With no holder it goes on as below, with
 *     `runFlow`.
 *   - Otherwise, when a process holds the item lock (`signalHolder`), the op
 *     sends it SIGUSR2, prints `<id>: woke process <pid>` on stderr, and gives
 *     no records. A suspended process checks its gate again; a running step
 *     goes on (`runFlow` listens for SIGUSR2 while it holds the lock).
 *   - Otherwise it runs `runFlow` with `resume: true`, which goes on where
 *     `wayOn` says and suspends at a gate or a wait box with
 *     `waitForWake`. It streams the log and usage entries that the flow
 *     writes, with `item_id`, as an entry command does (`flowRecords`).
 *     For an `idle` item with no `next`, it prints `<id>: nothing to continue;
 *     entries from <status>: <names>` and gives no records.
 *
 * `--agent <profile>` replaces the `agents` of each box that runs the start
 * box's defined step: an override with `steps` set to that defined step.
 * At a wait box that is the session's list. A start box
 * that runs no defined step has nothing for `steps` to name, so the op refuses
 * `--agent` there.
 */

import { closedRefusal } from '../../engine/conditions.js';
import { outcomeFor } from '../../engine/continuation.js';
import { refuseFlow, runFlow } from '../../engine/runner.js';
import { parseRun, readRunState } from '../../engine/run-state.js';
import { waitForWake } from '../../engine/wake.js';
import { openSession } from '../../engine/wait-session.js';
import { info } from '../../lib/stderr.js';
import { itemHolder, signalHolder } from '../../lib/lock.js';
import { readState } from '../../store/item-json.js';
import { existingItem } from '../../store/items.js';
import { LOG, lastState, readJsonl } from '../../store/jsonl.js';
import { statusOnDiskOf } from '../../store/validate.js';
import { ITEM_ID } from '../args.js';
import { ENTRY_RECORD_SCHEMA, flowRecords } from '../entry.js';

/**
 * @typedef {import('../../engine/run-state.js').State} State
 * @typedef {import('../../engine/overrides.js').Override} Override
 */

/**
 * The box where a resume of the stored state `state` starts, or undefined for
 * `idle` with no `next` and for `gated` with no `held` (`wayOn`'s cases).
 * @param {State} state
 * @returns {string|undefined}
 */
function startBox(state) {
  const { kind, arg } = parseRun(state.run);
  if (kind === 'idle') return state.next;
  if (kind === 'gated') return state.held?.box;
  return arg;
}

/** @type {import('./index.js').Op} */
export const resume = {
  args: {
    ...ITEM_ID,
    '--agent': { metavar: 'profile', help: 'the agent profile for the box where the item goes on' },
  },
  schema: ENTRY_RECORD_SCHEMA,
  run: ({ id, agent }, ctx) => {
    const item = existingItem(ctx, /** @type {string} */ (id));
    // A status that cannot be read is not closed: the check of the faults lists its file, before the
    // strict read of the run state.
    const closed = closedRefusal(ctx, item.id, item.type, statusOnDiskOf(ctx, item));
    if (closed !== undefined) throw new Error(closed);
    refuseFlow(ctx, item.id);
    const state = /** @type {State} */ (readState(ctx, item));
    const box = startBox(state);
    /** The override of `--agent`, built only on the path that uses it. */
    const overrides = () => {
      /** @type {Override[]} */
      const list = [];
      // A box that the flow no longer has gets the flow-change reset, and the resume starts nowhere.
      const node = box === undefined ? undefined : ctx.flowSet.flows[item.type]?.nodes[box];
      if (agent != null && node !== undefined) {
        if (node.defined === null) {
          throw new Error(`${item.id}: --agent needs a start box that runs a defined step, and ${box} runs none`);
        }
        list.push({ sets: 'agents', value: [agent], steps: [node.defined] });
      }
      return list;
    };
    /** Continue the item from its stored run state. */
    const continueFlow = async (
      /** @type {(record: Record<string, unknown>) => void} */ emit,
      /** @type {Override[]} */ list,
    ) => {
      const result = await runFlow(ctx, {
        id: item.id,
        by: 'operator',
        resume: true,
        overrides: list,
        wake: waitForWake,
        emit,
        catalogue: ctx.catalogue,
      });
      if ('entries' in result) {
        const { status } = /** @type {{ status: string }} */ (readState(ctx, item));
        info(`${item.id}: nothing to continue; entries from ${status}: ${result.entries.join(', ')}`);
      }
    };
    const { kind } = parseRun(readRunState(ctx, item.id, state));
    /** The outcome logged for the wait box: the item's last log entry, when it is one (`outcomeFor`). */
    const logged = () => outcomeFor(lastState(readJsonl(ctx, item, LOG)), /** @type {string} */ (box));
    if (kind === 'waiting' && logged() === undefined) {
      // The interactive session at the wait box.
      const list = overrides();
      return flowRecords(async (emit) => {
        const session = await openSession(ctx, item, { catalogue: ctx.catalogue, overrides: list });
        const { ended, pending, run } = session;
        for (const record of session.records) emit(record);
        // The outcome that ended the wait is the session's, or one that `bl outcome` logged during it,
        // as the session's end write read it. With none, or once the item went on from it, nothing
        // goes on from here.
        if (ended === null && run === `waiting: ${box}`) {
          info(`${item.id}: no outcome; the item waits at ${box}`);
          return;
        }
        if (!pending) {
          const what = ended === null ? 'no outcome' : `${ended} recorded for ${box}`;
          info(`${item.id}: ${what}; the run state is ${run}`);
          return;
        }
        const holder = itemHolder(ctx.backlogDir, item.id);
        if (holder === null) {
          await continueFlow(emit, list);
          return;
        }
        info(`${item.id}: ${ended} recorded for ${box}; process ${holder} goes on`);
      });
    }
    const holder = signalHolder(ctx.backlogDir, item.id, 'SIGUSR2', 'bl resume');
    if (holder !== null) {
      info(`${item.id}: woke process ${holder}`);
      return [];
    }
    const list = overrides();
    return flowRecords(async (emit) => await continueFlow(emit, list));
  },
};
