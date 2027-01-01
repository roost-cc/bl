/**
 * runner.js — one flow invocation: an item from a node of its flat
 * flow to `stop` or to a failing gate.
 *
 * `runFlow(ctx, { id, by, entry | resume, catalogue })` holds the item
 * lock for the whole invocation. Each invocation first finishes the journal
 * that a killed `bl` left (`underBacklogLock`), when its file is there, so it
 * reads its item as `main` holds it. The first invocation, and one after any
 * wake but a local commit's (`reflog`), first pulls the backlog
 * (`pullBacklog`), so its checks see what other clones pushed: a
 * pull that fails is a warning and the invocation goes on from the local
 * backlog. Then it applies the
 * flow-change reset. An entry starts at its `start` box, after the entry checks
 * (`entryRefusal`): the run state as `bl` reads it is `idle` or one of the entry's
 * `run_states`, never `active`; the status is in the entry's `from`; the
 * start box's step gate with its entry gates passes; and the status gate of
 * the status that the start box's `success` arrow sets passes. A check that
 * fails is a refusal that says why, with no commit but the reset's. An entry
 * on a `waiting`, `gated` or `interrupted` item drops its run state, `held`
 * and `next`, and its `flow_start` names the stored run state in `replaced`.
 * A resumed invocation takes no entry:
 * `wayOn` gives where it goes on from the stored run state and the newest
 * state entry, or that the item is still held, or the entries of an item
 * with nothing to continue; then `runFlow` gives that and commits nothing.
 * After each commit, `runFlow` gives `emit` each log entry and each usage
 * entry of the item that the commit wrote, with `item_id`.
 * While it holds the item lock, every child that the command history records
 * names the item in its line's `items` (`recordingFor`).
 * Once it holds the lock, it writes a `run_start` record to the command
 * history, with one run id for the whole call, also across a suspend.
 * A box whose step runs gets a `box_start` record just before the step, and
 * the step runs in that box (`inBox`), so each command that the step
 * starts names it. The `box_end` record, with the outcome, the time and the
 * note of the box's commit, comes after that commit; a crash after the
 * `box_start` gives one with the outcome `crash` and the crash's message. A
 * box that runs no step (a wait box, a failing step gate, a resumed start
 * with an outcome, an interactive step with no terminal) gets no box records.
 * Its first commit holds the `flow_start` and `active: <start>`. The checks
 * read the item's state through a read view (`readView`), and the commit gets
 * that view, so it fails with `ECHANGED` and writes nothing when another
 * writer changed the item's `state.json` since (a `set_status` box of another
 * item's flow changes it without the item lock). A resumed start reads its
 * gates through that view too, and on `ECHANGED` it decides again on a new
 * view, as a box does, so a woken process does not end on another writer's
 * commit; an entry fails instead. A resumed invocation keeps
 * there the agent `session` of its start box and the step result `applied`
 * that the box kept. A resumed start with an outcome (a logged outcome, or a
 * held transition) runs no step there: the `flow_start` goes in the commit of
 * that outcome's arrow, and the node is never `active`. Then, for each node:
 *
 *   1. the visit limit (`max_box_visits`);
 *   2. the step gate with the entry gates of the subflows the flow enters;
 *      a failing entry ends the invocation at
 *      `gated before: <box>`, with the agent `session` of the box that
 *      `state.json` keeps, if it has one, and the process suspends. The gate and the step
 *      see one `with`: the node's, with the invocation's overrides that apply
 *      to it (`applyOverrides`), so in an `agent` box
 *      `has_capacity()` reads the list that the step runs (`agentList`);
 *      a box whose step `waits` (`wait`) runs no step: the invocation ends at
 *      `waiting: <box>`, and the process suspends until an `outcome` entry for
 *      the box is the newest state entry;
 *   3. an interactive step with no terminal does not start: the invocation
 *      ends `idle` with that box `next`, and `state.json`
 *      keeps the agent `session` of the box, if it has one; a resumed start box
 *      that keeps a step result (`applied`) skips 2 and 3, because its step
 *      gives that result again with no session;
 *   4. the step from the catalogue, with that `with`, and with
 *      `ctx.evaluate`, `ctx.from`,
 *      `ctx.repos` and `ctx.snapshot`, the item's repo contexts and their state
 *      before the step, which an `agent` step takes again after
 *      `repo.pre-agent`, `ctx.session`, which commits the agent
 *      session id at once, and `ctx.commit`, which commits the
 *      effects of an agent's result at once; a note it
 *      gives is printed as `<box>: <note>` and goes first in the box's notes,
 *      so a `flow_end` at this box holds it; a `flow_end`
 *      at a later wait box of the invocation holds the notes of the newest
 *      box that had any, whatever that box's outcome;
 *      a step that gives `{ outcome: null, note }` ended with no outcome (an
 *      interactive agent session that the operator ended);
 *   5. the box's decision (`decide`), on one read view (`readView`): a staged
 *      view of the box's writes (`stagedView`) when it has any, the item as
 *      the box's commit will leave it, with the stored status and run state.
 *      When the item's newest state entry is an `outcome` for the box that
 *      `bl outcome` wrote while the step ran, that outcome wins over the
 *      step's, with no post-conditions; the box's commit then logs a
 *      `flow_start` with `resume` after it, as a resume that follows a logged
 *      outcome does, so the run state may leave the box. Else a step with no
 *      outcome ends the invocation as in 3, in one commit with the step's
 *      staged writes, and the box's `box_end` has the outcome `none` and the
 *      note. Else, after `success`, the post-conditions, with the step's
 *      `ctx.snapshot`: a failing entry makes the outcome `failure`;
 *   6. the arrow of the outcome, through any return nodes: a
 *      missing arrow commits an `outcome` entry and crashes; an arrow with a
 *      `status` makes the transition, unless the status is not in the arrow's
 *      derived `from` (the invocation stops) or the status gate fails (the
 *      invocation ends at `gated: <to>`, and the process suspends).
 *      The status gate reads the same view, so the wake, which reads the
 *      committed record, reads what the first check read;
 *   7. one commit for the box, whose store write gets the view and fails
 *      when a file that the view read changed since (`boxCommit`). Then the
 *      box makes a new view, makes its whole decision (5 and 6) again on it,
 *      and commits what the new decision gives; the step does not run again.
 *      So an outcome that `bl outcome` commits after the first decision read
 *      the log still wins. The commit holds the step's staged writes, the
 *      status and the run state that follows, `active: <next node>` with
 *      `host`, or at the end the end run state and a `flow_end`. It holds no
 *      `session`, so a session id lasts only while its box runs, or until a
 *      resume of an `idle` end at the box (3) or of a `gated before` end at
 *      the box (2). Every field of `state.json` that the runner does not own
 *      (`counters`, `changes`, `bases`) is kept from the last commit, and a
 *      staged `state.json` of the item replaces only the ones it gives
 *      (`keptFields`).
 *
 * So the stored run state names each step before the step starts, and a crash
 * leaves `active: <box>` of a box that has not finished; the item then reads
 * `interrupted: <box>`. A crash writes no `flow_end`: the runner throws
 * `FlowCrash`, and the command layer prints it.
 *
 * **Suspend and wake.** An invocation that ends at a
 * gate or a wait box has committed its gated or waiting run state and its
 * `flow_end`. With a `wake` option, `runFlow` then keeps the item lock and
 * suspends: it prints `<id>: suspended at <run state>: <failing entries>`
 * (at a wait box, the `bl resume` and the `bl outcome` that end the wait),
 * waits for `wake`
 * (`waitForWake`), and runs a new invocation with `resume: true` and the
 * first `by`. That invocation pulls unless the wake's source is `reflog`: a
 * local commit brings nothing from `origin`. The wake gets the
 * time of the last pull as `since`, so its recheck timer counts from that
 * pull and a local wake does not start it again. The
 * wake checks the item once after its watchers start
 * (`open`), so a change before them wakes the process at once. That
 * invocation goes on where `wayOn` says, or finds the item
 * still held, commits nothing, and suspends again. An invocation that goes on
 * first prints `<id>: woke (<source>), going on from <run state>`; a wake that
 * finds the item still held prints no such line. After a wake that finds the
 * item still held, the suspend line is printed again only when it changed;
 * after an invocation that went on, the next suspend line is always printed.
 * When the stored run state is no longer the one the process suspended at
 * (a `bl force`), the process prints so and returns.
 * A resumed invocation on a closed item throws `closedRefusal`'s message and
 * writes nothing, so a `bl force` that closes the item of a suspended
 * process wakes it (`open`) and ends it with that error.
 * Every invocation, the first and each one after a wake, then checks the item
 * and each open item under it (`refuseFlow`), after the pull and before the
 * flow-change reset: when one has a fault that `bl-validate <id>` reports, it
 * throws a `StoreCheckError` that lists the faults, and writes nothing. A
 * fault wakes a suspended process (`open`), as a close does, and the new
 * invocation ends it with that error.
 * Each invocation, and the wake check `open`, read one configuration for all
 * of their decisions: the one that the files hold after the pull
 * (`currentContext`), with the flow set and every check of a start. The
 * store write of each commit reads it again under the backlog lock. So a
 * change of an item definition while the process runs or waits counts as a
 * fault too: it ends a suspended process, and refuses the commit of a box
 * that is running. A definition that a start would refuse ends the process
 * with its faults. A `state.json` that cannot be read wakes the process, and
 * the next invocation lists its fault (`refuseFlow`).
 * Without `wake`, `runFlow` returns at the first suspend. While it holds the
 * item lock, `runFlow` keeps a SIGUSR2 listener that does nothing, so the
 * signal of `bl resume` does not end a running step.
 *
 * After the commit of a gated end the runner sends the `gated` alert, after
 * a `flow_end` at `stop` the `ended.normal` alert, and before it throws
 * `FlowCrash` the `ended.crash` alert. An alert that
 * fails prints one line and changes neither the result nor the crash.
 */

import { existsSync } from 'fs';
import { join, relative } from 'path';
import { hostname } from 'os';
import { ConfigurationFaults } from '../config/check.js';
import { BL_CHILD_PATH } from '../lib/child.js';
import { historyRecord, inBox, recordingFor, runId } from '../lib/command-history.js';
import { release, tryLockOnce } from '../lib/kernel-lock.js';
import { ensureLockDir, itemLockPath } from '../lib/lock.js';
import { info } from '../lib/stderr.js';
import { agentList } from '../steps/capacity.js';
import { sendAlert } from '../steps/notify.js';
import { repoContexts as itemRepoContexts, snapshot as takeSnapshot } from '../steps/worktrees.js';
import { TRAILER } from '../store/commit.js';
import { JOURNAL, underBacklogLock } from '../store/follow.js';
import { readState } from '../store/item-json.js';
import { currentContext, existingItem, readView } from '../store/items.js';
import { LOG, lastState, readJsonl } from '../store/jsonl.js';
import { record as readRecord } from '../store/record.js';
import { pullBacklog, reportPull } from '../store/sync.js';
import { refuseWork, statusOnDiskOf } from '../store/validate.js';
import { now, stagedView, storeWrite } from '../store/write.js';
import { arrowsFrom, previousOf } from './arrows.js';
import { bindConditions, closedRefusal, engineRecord, hasTerminal } from './conditions.js';
import { loggedOutcome, wayOn } from './continuation.js';
import { OUTCOMES, STOP } from './flow-set.js';
import { postConditions, statusGate, stepGate } from './gates.js';
import { applyOverrides, overriddenKeys, overrideFaults } from './overrides.js';
import { checkAgainstFlow, keptFields, lockedRunState, parseRun } from './run-state.js';

/**
 * @typedef {import('./conditions.js').EngineContext} EngineContext
 * @typedef {import('./flow-set.js').Flow} Flow
 * @typedef {import('./gates.js').FailingEntry} FailingEntry
 * @typedef {import('../steps/index.js').Step} Step
 * @typedef {import('../steps/index.js').StepContext} StepContext
 * @typedef {import('../store/items.js').Item} Item
 * @typedef {import('../store/write.js').Writer} Writer
 */

/**
 * @typedef {object} FlowResult  how the invocation ended, as its `flow_end` gives it
 * @property {string} ended  `stop`, `gated: <to status>`, `gated before: <box>` or `waiting: <box>`
 * @property {string} status  the status at the end
 * @property {string} [outcome]  the outcome of the last step that gave one; absent when no step
 *   ran or gave one, as at an end with no outcome at the invocation's first box
 */

/**
 * @typedef {object} Decision  what a box decides after its step, on one read view
 * @property {string|null} outcome  the outcome that the box follows; `null` when the step ended
 *   with no outcome and none was logged: the invocation ends `idle` at the box
 * @property {string|undefined} note  the notes of the box's commit; at a `null` outcome, the step's note
 * @property {boolean} resumed  a logged outcome won over the step's
 * @property {string} status  the status that the walk of the arrows reached
 * @property {{ ended: string, held?: { box: string, outcome: string }, gated?: FailingEntry[] } | null} end
 *   how the invocation ends at this box, or null when it goes on to `next`
 * @property {string} next  the next node
 * @property {string} from  the node of the last arrow of the walk
 * @property {string} [missing]  the outcome that has no arrow at `from`: the box crashes after its commit
 */

/**
 * A crash of a flow invocation: a step that threw, a gate or post-condition
 * whose evaluation threw, an outcome with no arrow, or the visit limit. The
 * invocation wrote no `flow_end`, and the stored run state is `active: <box>`.
 */
export class FlowCrash extends Error {
  /**
   * @param {string} message
   * @param {ErrorOptions} [options]
   */
  constructor(message, options) {
    super(message, options);
    this.name = 'FlowCrash';
  }
}

/** The texts of failing gate entries, as one note. */
const texts = (/** @type {FailingEntry[]} */ failing) => failing.map(({ text }) => text).join(', ');

/** The class of a failing entry, or undefined for a plain or a dependency entry. */
const classOf = (/** @type {FailingEntry} */ { entry }) =>
  typeof entry === 'object' && 'class' in entry ? entry.class : undefined;

/**
 * The `gated` alert of the failing entries `failing`: its
 * reasons are their classes, so an entry with no class routes by `gated`, and
 * its `condition` and `class` are the first entry's. `box` is the gated box of
 * a step gate, and absent for a status gate.
 * @param {StepContext} step
 * @param {FailingEntry[]} failing
 * @param {string} [box]
 */
async function gatedAlert(step, failing, box) {
  await sendAlert(step, 'gated', failing.map(classOf), {
    ...(box === undefined ? {} : { box }),
    condition: failing[0].text,
    class: classOf(failing[0]) ?? '',
  });
}

/**
 * Send an alert with `send`. An alert that fails (a missing text, a template
 * that does not render) prints one line that names it, and changes nothing
 * else: the end it is about is committed, and a crash is still thrown.
 * @param {string} id
 * @param {string} name  the alert, for example `ended.crash`
 * @param {() => Promise<void>} send
 */
async function alertOrReport(id, name, send) {
  try {
    await send();
  } catch (error) {
    info(`${id}: the ${name} alert failed: ${/** @type {Error} */ (error).message}`);
  }
}

/**
 * The step catalogue that goes with `fresh`, the context `currentContext` gave for `ctx`: the
 * catalogue of the start made again, or `catalogue` when the files had not changed.
 * @param {EngineContext} fresh
 * @param {EngineContext} ctx
 * @param {Readonly<Record<string, Step>>} catalogue
 * @returns {Readonly<Record<string, Step>>}
 */
const catalogueOf = (fresh, ctx, catalogue) => (fresh === ctx ? catalogue : /** @type {any} */ (fresh).catalogue);

/**
 * The stored run state of the item, or undefined when its `state.json` is missing, cannot be read
 * or fails its schema: the check of the next invocation (`refuseFlow`) lists that fault.
 * @param {EngineContext} ctx
 * @param {Item} item
 * @returns {string|undefined}
 */
function storedRun(ctx, item) {
  try {
    return /** @type {import('./run-state.js').State|null} */ (readState(ctx, item))?.run;
  } catch {
    return undefined;
  }
}

/**
 * One store write of an item of the type `type` with the message `message`
 * and the trailers of the flow and, when given, of the box; the store write
 * adds `Bl-Item`, and checks the write by the configuration that the files
 * hold under the backlog lock (`currentContext`). The runner,
 * `bl outcome` and the session at a wait box (`openSession`) commit through it.
 * @template T
 * @param {import('../store/items.js').StoreContext} ctx
 * @param {string} type  the item's type, which names its flow
 * @param {string} message
 * @param {string|null} box
 * @param {(w: Writer, ctx: import('../store/items.js').StoreContext) => T} fn  `ctx` with the
 *   configuration that the files hold under the backlog lock
 * @returns {Promise<T>}
 */
export async function flowWrite(ctx, type, message, box, fn) {
  return await storeWrite(
    ctx,
    { message, trailers: [`${TRAILER.flow}: ${type}`, ...(box === null ? [] : [`${TRAILER.step}: ${box}`])] },
    fn,
  );
}

/**
 * The flow of the item's type in the flow set. `runFlow` and the session at a
 * wait box (`openSession`) read it through here, so a configuration that no
 * longer has the flow gives one error.
 * @param {EngineContext} ctx
 * @param {{ id: string, type: string }} item
 * @returns {import('./flow-set.js').Flow}
 * @throws {Error} that names the item type, when the flow set has no flow for it
 */
export function flowOf(ctx, item) {
  const flow = ctx.flowSet.flows[item.type];
  if (flow === undefined) throw new Error(`${item.id}: the item type ${item.type} has no flow`);
  return flow;
}

/**
 * The entry `name` of the item's flow `flow`. `runFlow` and `childStates`
 * (`children.js`) read it through here, so an entry that the flow
 * does not have gives one error.
 * @param {{ id: string, type: string }} item
 * @param {import('./flow-set.js').Flow} flow
 * @param {string} name
 * @throws {Error} that names the item and the entry, when the flow has no entry `name`
 */
export function entryOf(item, flow, name) {
  if (!Object.hasOwn(flow.entries, name)) throw new Error(`${item.id}: the ${item.type} flow has no entry '${name}'`);
  return flow.entries[name];
}

/**
 * Run one flow invocation of the item `id`: from the start box of the
 * entry `entry`, or from where `wayOn` says for a resume; with
 * `wake`, the invocations after each suspend too. Give how the last one
 * ended, or, for a resume with nothing to run, the failing entries that still
 * hold the item (`held`) or the entries its status allows (`entries`), with no
 * commit but the reset's. Throws `FlowCrash` on a crash, and an error without a
 * commit when another process holds the item lock, when the item's flow has
 * no entry `entry`, or when the item is `active` on another host, or with no
 * commit but the reset's when a check of `entryRefusal` refuses the entry.
 * @param {EngineContext} ctx  a store context with the flow set (the op context is one)
 * @param {object} invocation
 * @param {string} invocation.id  the item's id
 * @param {string} invocation.by  who started it: `operator`, or the parent item (`flow_start`'s `by`)
 * @param {string} [invocation.entry]  the entry that starts it, an entry of the item's flow
 * @param {boolean} [invocation.resume]  `bl resume` started it; then `entry` is absent
 * @param {Readonly<Record<string, Step>>} invocation.catalogue  the step catalogue
 * @param {typeof itemRepoContexts} [invocation.repoContexts]  gives the item's repo contexts
 *   before each step; `steps/worktrees.js` by default, a test seam
 * @param {readonly import('./overrides.js').Override[]} [invocation.overrides]  the entry options
 *   with `sets`: each replaces one key of `with` in the boxes it applies to (`applyOverrides`)
 * @param {string|null} [invocation.tty]  the terminal an interactive step needs (`hasTerminal`), a
 *   test seam; `null` for none, as in a `bl-child` process
 * @param {string} [invocation.childProgram]  the program that `run_children` starts for each child,
 *   `BL_CHILD_PATH` by default; a test seam
 * @param {Wake} [invocation.wake]  gives the next wake of a suspended process (`waitForWake`);
 *   absent, `runFlow` returns at the first suspend
 * @param {Emit} [invocation.emit]  takes each log entry and usage entry of the item that a
 *   commit wrote, with `item_id`, after the commit
 * @returns {Promise<FlowResult | { held: FailingEntry[] } | { entries: string[] }>}
 * @throws {ConfigurationFaults} before any commit, when an override makes a box's `with` fail
 *   its step's `with` schema, or names a profile that is not defined or has a fault
 *   (`overrideFaults`)
 */
export async function runFlow(
  ctx,
  {
    id,
    by,
    entry,
    resume = false,
    catalogue,
    repoContexts = itemRepoContexts,
    overrides = [],
    tty,
    childProgram = BL_CHILD_PATH,
    wake,
    emit = () => {},
  },
) {
  const item = existingItem(ctx, id);
  const flow = flowOf(ctx, item);
  if (!resume) entryOf(item, flow, /** @type {string} */ (entry));
  const faults = overrideFaults(ctx, item.type, catalogue, overrides);
  if (faults.length > 0) throw new ConfigurationFaults(faults, ctx.backlogDir);
  const path = itemLockPath(ctx.backlogDir, item.id);
  ensureLockDir(ctx.backlogDir);
  // Node ends a process on SIGUSR2 by default. `bl resume` sends it to the lock holder: it
  // wakes a suspend (`wake`), and must not end a running step. The listener comes before the
  // lock, so a signal at the instant the lock is taken does not end the process either.
  const nothing = () => {};
  process.on('SIGUSR2', nothing);
  /** @type {ReturnType<typeof tryLockOnce>} */
  let lock;
  try {
    lock = tryLockOnce(path, `the flow of ${item.id}`);
    // An entry never ends the process that holds the lock, running or suspended.
    if (!('taken' in lock)) {
      throw new Error(`${item.id}: process ${lock.holder} runs or waits on this item; bl stop ${item.id} ends it`);
    }
  } catch (error) {
    // A refused lock, and a lock file that cannot be opened (EISDIR), leave no listener.
    process.off('SIGUSR2', nothing);
    throw error;
  }
  try {
    // One run for every invocation of this call, so a run that suspends and goes on keeps it.
    const invocation = { by, catalogue, repoContexts, overrides, tty, childProgram, emit, historyRun: runId() };
    // Every recorded child of the invocations names the item in its history line.
    return await recordingFor([item.id], async () => {
      historyRecord({ kind: 'run_start', run: invocation.historyRun, item: item.id });
      // The time of the last pull: the recheck timer of a wait counts from it.
      let lastPull = Date.now();
      let { result, suspend } = await invoke(ctx, item, flow, { ...invocation, entry, resume, pull: true });
      if (wake === undefined) return result;
      let shown = '';
      while (suspend !== undefined) {
        const { run, failing } = suspend;
        // After a wake that finds the item still held, the failing entries are printed again only
        // when they changed. A wait box has none.
        // At a wait box, the two ways to end the wait.
        const why =
          failing.length > 0
            ? texts(failing)
            : `bl resume ${item.id} on a terminal opens a session, ` +
              `or bl outcome ${item.id} ${OUTCOMES.join('|')} records the outcome`;
        const report = `${item.id}: suspended at ${run}: ${why}`;
        if (report !== shown) info(report);
        shown = report;
        // Whether the item can go on now. The wake checks it after its watchers start, so an
        // outcome, a commit or a signal before them is not lost.
        const open = async () => {
          try {
            // Every check reads one configuration, the one that the files hold now.
            const fresh = currentContext(ctx);
            // A state.json that cannot be read wakes the process, and the new invocation lists its fault.
            const stored = /** @type {import('./run-state.js').State} */ (readState(fresh, item));
            if (stored.run !== run) return true;
            // A closed item wakes the process, and the new invocation ends it.
            if (closedRefusal(fresh, item.id, item.type, stored.status) !== undefined) return true;
            // An item with a fault wakes the process too, and the new invocation ends it with the faults.
            refuseFlow(fresh, item.id);
            return !(
              'held' in
              (await wayNow(fresh, item, stored, { ...invocation, catalogue: catalogueOf(fresh, ctx, catalogue) }))
            );
          } catch {
            // The error shows again in the invocation that the wake starts.
            return true;
          }
        };
        const source = await wake(ctx, { ...suspend, open, since: lastPull });
        const now = storedRun(ctx, item);
        // A state.json that cannot be read gives no run state: the next invocation lists its fault.
        if (now !== undefined && now !== run) {
          // Another command (`bl force`) changed the run state that this process wrote.
          info(`${item.id}: the run state changed to ${now}; this process ends`);
          return result;
        }
        // A local commit brings nothing from origin, so the wake that it gives does not pull.
        const pull = source !== 'reflog';
        if (pull) lastPull = Date.now();
        // A new invocation: it commits nothing while the item is still held.
        ({ result, suspend } = await invoke(ctx, item, flow, { ...invocation, resume: true, pull, woke: source }));
        // The invocation went on, so the next suspend line is printed also when its text is the
        // same: the wake line must not be the last line while the process waits.
        if (!('held' in result)) shown = '';
      }
      return result;
    });
  } finally {
    process.off('SIGUSR2', nothing);
    release(lock.taken);
  }
}

/**
 * @typedef {object} Suspend  why an invocation suspends
 * @property {string} run  the stored run state it suspends at
 * @property {FailingEntry[]} failing  the failing entries that hold it
 * @property {string[]} [agents]  the `agents` list that a held box's step gate checked
 */
/**
 * @typedef {(ctx: EngineContext, suspend: Suspend & { open: () => Promise<boolean>, since: number })
 *   => Promise<import('./wake.js').WakeSource>} Wake
 *   `open` gives whether the item can go on now: its run state changed, or `wayOn` no longer
 *   finds it held. `since` is the time of the last pull, in ms since the epoch, which the recheck
 *   timer counts from. It gives the source of the wake; after `reflog` the new invocation does
 *   not pull, and after any other source it does
 */

/**
 * `wayOn` of the item from its state `stored` and its newest state entry.
 * @param {EngineContext} ctx
 * @param {Item} item
 * @param {import('./run-state.js').State} stored
 * @param {{ repoContexts: typeof itemRepoContexts, overrides: readonly import('./overrides.js').Override[],
 *   catalogue: Readonly<Record<string, Step>> }} invocation
 */
const wayNow = async (ctx, item, stored, { repoContexts, overrides, catalogue }) =>
  await wayOn(ctx, item, stored, lastState(readJsonl(ctx, item, LOG)), {
    repos: repoContexts({ ...ctx, id: item.id }),
    overrides,
    catalogue,
  });
/** @typedef {(record: Record<string, unknown>) => void} Emit */

/**
 * Why the entry `name` must not start on the item, or
 * undefined when it may. The caller holds the item lock, so the run state is
 * read as `lockedRunState` gives it; `gated before` counts as `gated`. Gates
 * are evaluated, never written: the start box's step gate with its entry
 * gates, as at an invocation's first node (`previous` is `null`), and the
 * status gate of the status that the start box's `success` arrow sets. The
 * runner and `childStates` (`children.js`) both call it, so "ready" is the
 * check that an entry makes.
 * @param {EngineContext} ctx
 * @param {Item} item
 * @param {Flow} flow
 * @param {string} name  an entry of `flow`
 * @param {import('./run-state.js').State} stored  the item's state, after the flow-change reset
 * @param {{ repos: import('./gates.js').Worktrees['repos'], agents?: readonly string[] }} options  the
 *   item's repo contexts, and the `agents` list that the start box's step runs (`agentList`)
 * @returns {Promise<string|undefined>}
 */
export async function entryRefusal(ctx, item, flow, name, stored, options) {
  const { from, start, run_states: runStates = [] } = flow.entries[name];
  const run = lockedRunState(stored);
  const { kind } = parseRun(run);
  // `idle` is always accepted, and `run_states` may name it too (flows.schema.json).
  const accepted = [...new Set(['idle', ...runStates])];
  if (!accepted.includes(kind === 'gated before' ? 'gated' : kind)) {
    return `the run state is ${run}; it starts only from ${accepted.join(', ')}`;
  }
  if (!from.includes(stored.status)) return `the status is ${stored.status}; it starts only from ${from.join(', ')}`;
  const record = engineRecord(ctx, readRecord(ctx, item.id));
  const node = flow.nodes[start];
  const gated = await stepGate(ctx, record, node, null, options);
  if (gated.length > 0) return `the step gate of ${start} fails: ${texts(gated)}`;
  const to = node.arrows.success?.status;
  const failing = to === undefined ? [] : await statusGate(ctx, record, to);
  if (failing.length === 0) return undefined;
  return `the status gate of ${to}, which the success arrow of ${start} sets, fails: ${texts(failing)}`;
}

/**
 * Throw a `StoreCheckError` that lists the faults when the item `id` or an
 * open item under it has one (`refuseWork`): no flow starts or goes on on it.
 * The runner and `bl resume` call it before they write anything.
 * @param {EngineContext} ctx
 * @param {string} id  the item's id in its printed form
 */
export const refuseFlow = (ctx, id) =>
  refuseWork(ctx, [id], `${id}: no flow starts or goes on while it or an open item under it has these faults:`, true);

/**
 * The invocation under the item lock (`runFlow`): its result, and why it
 * suspends when it ends at a gate or finds the item still held. After the
 * pull, `ctx`, `flow` and `catalogue` become the ones of the configuration
 * that the files hold then (`currentContext`), so every decision of the
 * invocation reads one configuration.
 * @param {EngineContext} ctx
 * @param {Item} item
 * @param {Flow} flow
 * @param {{ by: string, entry?: string, resume: boolean, catalogue: Readonly<Record<string, Step>>,
 *   repoContexts: typeof itemRepoContexts, overrides: readonly import('./overrides.js').Override[],
 *   tty?: string|null, childProgram: string, emit: Emit, historyRun: string, pull: boolean,
 *   woke?: import('./wake.js').WakeSource }} invocation
 *   `historyRun` is the run that the command history's records name; `pull` says
 *   whether the invocation pulls the backlog first; `woke` is the source of the wake that started
 *   the invocation, absent for the first invocation
 * @returns {Promise<{ result: FlowResult | { held: FailingEntry[] } | { entries: string[] }, suspend?: Suspend }>}
 */
async function invoke(
  ctx,
  item,
  flow,
  { by, entry, resume, catalogue, repoContexts, overrides, tty, childProgram, emit, historyRun, pull, woke },
) {
  const { id, type } = item;
  const host = hostname();
  /** The `with` of `node` that its step gate and its step see. */
  const argsOf = (/** @type {import('./flow-set.js').Node} */ node) => applyOverrides(node, overrides, catalogue);
  /**
   * `flowWrite` of this item's flow; then each log entry and usage entry of
   * the item that it wrote, as the file holds it, goes to `emit` with
   * `item_id`.
   * @param {string} message
   * @param {string|null} box
   * @param {(w: Writer) => void | Promise<void>} fn
   * @param {EngineContext} [view]  the read view (`readView`) that the commit's decision read,
   *   whose notes the store write compares
   */
  const flowCommit = async (message, box, fn, view = ctx) => {
    /** @type {Record<string, unknown>[]} */
    const written = [];
    /** @param {'log'|'usage'} file */
    const kept = (w, file) => (/** @type {string} */ other, /** @type {Record<string, unknown>} */ entry) => {
      if (other === id) written.push(entry);
      w[file](other, entry);
    };
    await flowWrite(view, type, message, box, (w) => fn({ ...w, log: kept(w, 'log'), usage: kept(w, 'usage') }));
    // The JSON round trip drops the fields that are undefined, as the file does.
    for (const entry of written) emit({ item_id: id, ...JSON.parse(JSON.stringify(entry)) });
  };
  /**
   * Stage the step's writes `staged` on `w`, and give the fields of the
   * item's `state.json` that the runner does not own (`keptFields`):
   * `counters`, `changes`, `bases`. The runner owns the status and the
   * run state, so a step's `w.state` of the item gives only the fields it
   * does not own, and replaces only the ones it gives; every other one is the
   * one the last commit left.
   * @param {Writer} w
   * @param {Array<(w: Writer) => void>} staged
   */
  const stageAll = (w, staged) => {
    let fields = keptFields(/** @type {import('./run-state.js').State} */ (readState(ctx, item)));
    /** @type {Writer} */
    const step = {
      ...w,
      state: (other, value) => {
        if (other !== id) w.state(other, value);
        else fields = { ...fields, ...keptFields(/** @type {import('./run-state.js').State} */ (value)) };
      },
    };
    for (const fn of staged) fn(step);
    return fields;
  };
  /**
   * Stage the step's writes `staged`, then `state.json` with `status`, `run`
   * and `extra` (`host` or `held`), and the fields that `stageAll` gives. The
   * step's writes come first, so the runner's log entry is the last one.
   * @param {Writer} w
   * @param {string} status
   * @param {string} run
   * @param {Record<string, unknown>} [extra]
   * @param {Array<(w: Writer) => void>} [staged]
   */
  const setState = (w, status, run, extra = {}, staged = []) =>
    w.state(id, { status, run, ...extra, ...stageAll(w, staged) });
  /**
   * The read view (`readView`) of the step's writes `staged`: `ctx` whose
   * reads give the files as the box's commit will leave them, and note each file that they read
   * from disk. Its `state.json` keeps the stored status, run state and `host`, which the runner
   * owns.
   * @param {Array<(w: Writer) => void>} staged
   * @returns {EngineContext}
   */
  const viewOf = (staged) =>
    staged.length === 0
      ? readView(ctx)
      : stagedView(readView(ctx), (w) =>
          w.state(id, { .../** @type {Record<string, unknown>} */ (readState(ctx, item)), ...stageAll(w, staged) }),
        );
  /**
   * The item's record in `view` (the committed one by default), as conditions
   * read it, with the status the invocation has reached: a status gate after a
   * return node sees the status that the arrow into the return node set.
   * @param {EngineContext} [view]
   * @param {string} [reached]  the status the invocation reached (by default the one it holds now)
   */
  const current = (view = ctx, reached = status) => engineRecord(view, { ...readRecord(view, id), status: reached });
  /**
   * `{ session }` when `state.json` keeps an agent session of `box`, else `{}`: an end before the
   * box's step gives a result keeps it, so `bl resume` continues it.
   * @param {string} box
   */
  const sessionOf = (box) => {
    const { session } = /** @type {import('./run-state.js').State} */ (readState(ctx, item));
    return session?.box === box ? { session } : {};
  };

  // A reader takes no lock, so it could read files that a killed bl left behind `main`: the
  // journal's file says so, and the take of the backlog lock finishes it first.
  if (existsSync(join(ctx.backlogDir, JOURNAL))) await underBacklogLock(ctx.backlogDir, () => {});
  // The checks below decide on what other clones pushed. The item lock is held, and
  // the pull takes the backlog lock after it.
  if (pull) {
    const pulled = await pullBacklog(ctx.backlogDir);
    reportPull(pulled, ctx.backlogDir);
  }
  // Every decision below reads one configuration: the one that the files hold after the pull.
  const fresh = currentContext(ctx);
  catalogue = catalogueOf(fresh, ctx, catalogue);
  if (fresh !== ctx) flow = flowOf(fresh, item);
  ctx = fresh;
  if (resume) {
    // No flow goes on on a closed item: a `bl force` that closed it ends a suspended process.
    // The check comes before the flow-change reset, so the process writes nothing. A status that
    // cannot be read is not closed, and the check below lists the fault of its file.
    const closed = closedRefusal(ctx, id, type, statusOnDiskOf(ctx, item));
    if (closed !== undefined) throw new Error(closed);
  }
  // No flow starts or goes on while the item or an open item under it has a fault. The check comes
  // before the flow-change reset, so a refused invocation writes nothing.
  refuseFlow(ctx, id);
  const reset = checkAgainstFlow(ctx, type, /** @type {any} */ (readState(ctx, item)));
  if (reset !== null) {
    await flowCommit(`${id}: reset to the ${type} flow`, null, (w) => {
      w.state(id, reset.state);
      w.log(id, { at: now(), ...reset.entry });
    });
    info(`${id}: reset: ${reset.entry.note}`);
  }
  // A `set_status` box of another item's flow changes this item's status without its item lock.
  // The start's commit gets the read view of the state that the checks below decide on, so it
  // refuses when another writer changed the state since, and never writes back the status they read.
  const started = readView(ctx);
  const stored = /** @type {import('./run-state.js').State} */ (readState(started, item));
  /** @type {string|undefined} the outcome a resumed start follows with no step */
  let given;
  /** Whether `given` is the outcome that the log holds for the start box, not the one that a gated state keeps. */
  let givenByLog = false;
  /** @type {string} */
  let start;
  if (resume) {
    const way = await wayNow(started, item, stored, { repoContexts, overrides, catalogue });
    if ('held' in way) {
      // Still held: the process suspends at the stored run state, with no commit.
      const { kind, arg } = parseRun(stored.run);
      const node = flow.nodes[arg];
      const agents = kind === 'gated before' ? agentList(node, argsOf(node)) : undefined;
      return { result: way, suspend: { run: stored.run, failing: way.held, agents } };
    }
    if ('entries' in way) return { result: way };
    ({ start, outcome: given } = way);
    givenByLog = given !== undefined && parseRun(stored.run).kind !== 'gated';
    if (woke !== undefined) info(`${id}: woke (${woke}), going on from ${stored.run}`);
  } else {
    const name = /** @type {string} */ (entry);
    // The load checks that an entry's start names a box of its flow (`derive.js`).
    start = flow.entries[name].start;
    const node = flow.nodes[start];
    const why = await entryRefusal(ctx, item, flow, name, stored, {
      repos: repoContexts({ ...ctx, id }),
      agents: agentList(node, argsOf(node)),
    });
    if (why !== undefined) throw new Error(`${id}: the entry ${name} is refused: ${why}`);
  }
  let { status } = stored;
  // An entry on a waiting, gated or interrupted item drops that run state.
  const replaced = resume || stored.run === 'idle' ? {} : { replaced: stored.run };
  const flowStart = {
    at: now(),
    event: 'flow_start',
    ...(resume ? { resume: true } : { entry }),
    status,
    ...replaced,
    by,
  };
  /**
   * Log the `flow_start` in the commit of the start's outcome: a start with an
   * outcome runs no step, so it has no commit of its own (`given`).
   * @type {((w: Writer) => void) | null}
   */
  let logStart = null;
  // A resumed invocation at the box of a kept session keeps it, so the step continues it,
  // and keeps the step result of an applied agent result, so the step does not apply it again.
  const kept = {
    ...(resume && stored.session?.box === start ? { session: stored.session } : {}),
    ...(resume && stored.applied?.box === start ? { applied: stored.applied } : {}),
  };
  // The step of a start box with a kept step result gives it again and runs no session. So it needs
  // no step gate, which it passed when it ran, and no terminal: an end there would drop `applied`.
  let keptResult = given === undefined && kept.applied !== undefined;
  if (given === undefined) {
    try {
      await flowCommit(
        resume ? `${id}: resumed at ${start}` : `${id}: ${entry} started`,
        start,
        (w) => {
          setState(w, status, `active: ${start}`, { host, ...kept });
          w.log(id, flowStart);
        },
        started,
      );
    } catch (error) {
      // A typed entry that loses the race fails with "run it again". A resumed start, which often
      // runs in a woken process that nobody restarts, decides again as a box does: another
      // writer changed a file that its gates read, and the store write committed nothing. The
      // new invocation reads a new view, and suspends again or commits what its gates now give.
      if (!resume || /** @type {NodeJS.ErrnoException} */ (error).code !== 'ECHANGED') throw error;
      return await invoke(ctx, item, flow, {
        by,
        entry,
        resume,
        catalogue,
        repoContexts,
        overrides,
        tty,
        childProgram,
        emit,
        historyRun,
        pull: false,
      });
    }
  } else logStart = (w) => w.log(id, flowStart);

  /** @type {Array<{ repo: string, sha: string }>} */
  const commits = [];
  /** @type {Map<string, number>} */
  const visits = new Map();
  /** @type {string|null} */
  let previous = null;
  /** @type {string|undefined} */
  let last;
  /** @type {string|undefined} the notes of the newest box that had any, for a wait box's `flow_end` */
  let lastNote;
  /**
   * A `flow_end` entry; JSON drops the fields that are undefined.
   * @param {string} ended
   * @param {string|undefined} outcome
   * @param {string|undefined} note
   * @param {string} [reached]  the status at the end (by default the one the invocation holds now)
   */
  const flowEnd = (ended, outcome, note, reached = status) => ({
    at: now(),
    event: 'flow_end',
    ended,
    outcome,
    status: reached,
    commits,
    note,
  });
  /**
   * The result of an invocation that ends `ended` before the step of its box
   * runs, or after it ran and gave no outcome: the outcome is the last
   * step's that gave one, absent when no step gave one.
   * @param {string} ended
   * @returns {FlowResult}
   */
  const endedBefore = (ended) => ({ ended, status, ...(last === undefined ? {} : { outcome: last }) });

  /**
   * The step context of `box` over `record`, with its staged writes in `staged`,
   * and the item's repo contexts `repos` and their `snapshot` before the step.
   * @param {string} box
   * @param {import('./conditions.js').ItemRecord} record
   * @param {Array<(w: Writer) => void>} staged
   * @param {StepContext['repos']} repos
   * @param {StepContext['snapshot']} snapshot
   * @returns {StepContext}
   */
  const stepContext = (box, record, staged, repos, snapshot) => {
    /** @type {ReturnType<typeof bindConditions>|undefined} */
    let conditions;
    return {
      id,
      type,
      box,
      // The box the flow came from, which a notify text names.
      ...(previous === null ? {} : { from: previous }),
      record,
      repos,
      snapshot,
      overridden: overriddenKeys(flow.nodes[box], overrides, catalogue),
      config: ctx.config,
      flowSet: ctx.flowSet,
      backlogDir: ctx.backlogDir,
      taskLists: ctx.taskLists,
      bl: ctx.bl,
      childProgram,
      stage: (fn) => staged.push(/** @type {(w: Writer) => void} */ (fn)),
      // Its own commit, so a crash after it leaves the id in the stored state.
      // `null`: the session did not launch, so no id stays to resume. The box's kept step result stays:
      // a resumed session starts after a result commit.
      session: async ({ profile, id: session, ...chosen }) => {
        const { applied } = /** @type {import('./run-state.js').State} */ (readState(ctx, item));
        await flowCommit(`${id}: ${box} session ${session ?? `of ${profile} did not launch`}`, box, (w) =>
          setState(w, status, `active: ${box}`, {
            host,
            ...(session === null ? {} : { session: { box, profile, id: session, ...chosen } }),
            ...(applied?.box === box ? { applied } : {}),
          }),
        );
      },
      // Its own commit too, so the box's post-conditions read what it wrote. The store write gets
      // the runner's context with only the notes of the step's view, so it still loads the
      // configuration under the lock (`current`), which the step context does not carry.
      commit: async (message, fn, view) =>
        flowCommit(`${id}: ${box} ${message}`, box, fn, view === undefined ? ctx : { ...ctx, reads: view.reads }),
      recordCommit: ({ repo, sha }) => commits.push({ repo, sha }),
      // The call that the gates make (gates.js), so assert and the gates evaluate in one place.
      // `has_terminal()` opens the invocation's terminal, as the check of an interactive step does.
      evaluate: async (expr) =>
        (conditions ??= bindConditions(ctx, id, { current: record, repos, tty })).evaluate(expr, record),
    };
  };

  for (let box = start; ;) {
    /** @type {StepContext|undefined} */
    let step;
    /** @type {number|undefined} when the box's step started, while the box has no `box_end` */
    let began;
    /**
     * The box's `box_end` in the command history, once, when its step ran.
     * @param {string} outcome
     * @param {string|undefined} note
     */
    const boxEnd = (outcome, note) => {
      if (began === undefined) return;
      const ms = Math.round(performance.now() - began);
      began = undefined;
      historyRecord({ kind: 'box_end', run: historyRun, item: id, box, outcome, ms, ...(note && { note }) });
    };
    /**
     * Stage the end of the invocation `idle` with this box `next`, so a later `bl resume` runs it:
     * an interactive step with no terminal, or a step that ended with no outcome. The commit holds
     * the step's staged writes and the agent session that `state.json` keeps for the box, so the
     * resume continues it.
     * @param {Writer} w
     * @param {string} note  the `flow_end`'s note
     * @param {Array<(w: Writer) => void>} [staged]
     */
    const idleEnd = (w, note, staged = []) => {
      setState(w, status, 'idle', { next: box, ...sessionOf(box) }, staged);
      w.log(id, flowEnd(STOP, last, note));
    };
    /**
     * After the commit of an `idle` end (`idleEnd`): a box whose step ran ends with the outcome
     * `none`, and the note and how to resume are printed.
     * @param {string} note  printed as `<box>: <note>`
     * @returns {Promise<{ result: FlowResult }>}
     */
    const endedIdle = async (note) => {
      boxEnd('none', note);
      info(`${box}: ${note}`);
      info(`run \`bl resume ${id}\` to continue`);
      await alertOrReport(id, 'ended.normal', async () =>
        sendAlert(/** @type {StepContext} */ (step), 'ended', ['normal'], { box }),
      );
      return { result: endedBefore(STOP) };
    };
    try {
      const node = flow.nodes[box];
      /** @type {Array<(w: Writer) => void>} */
      const staged = [];
      const record = current();
      const repos = repoContexts({ ...ctx, id });
      const before = takeSnapshot(repos);
      step = stepContext(box, record, staged, repos, before);
      /** @type {string|null} the step's outcome; `null` for a step that ended with no outcome */
      let outcome;
      /** @type {string|undefined} the note of the step */
      let noted;
      /** @type {string|undefined} the note of a step that gave an outcome */
      let stepNote;
      /** Whether the box's step ran: a resumed start with an outcome runs none. */
      let ran = false;
      /** Whether the box follows the outcome that the log holds for it, with no step. */
      let followsLog = false;
      if (given !== undefined) {
        // A resumed start with an outcome: no step gate, no step, no post-conditions.
        outcome = given;
        given = undefined;
        followsLog = givenByLog;
      } else {
        const visit = (visits.get(box) ?? 0) + 1;
        visits.set(box, visit);
        if (visit > ctx.flowSet.maxBoxVisits) throw new FlowCrash(`${box} started ${visit} times (max_box_visits)`);

        const withArgs = argsOf(node);
        const agents = agentList(node, withArgs);
        const again = keptResult;
        keptResult = false;
        const gated = again ? [] : await stepGate(ctx, record, node, previous, { repos, agents });
        if (gated.length > 0) {
          const ended = `gated before: ${box}`;
          await flowCommit(`${id}: ${box} gated before`, box, (w) => {
            // The box's kept session stays, so the resume after the gate continues it.
            setState(w, status, ended, sessionOf(box));
            w.log(id, flowEnd(ended, last, `the step gate of ${box} failed: ${texts(gated)}`));
          });
          // A gated end suspends, so it sends no ended alert.
          await alertOrReport(id, 'gated', async () => gatedAlert(step, gated, box));
          return { result: endedBefore(ended), suspend: { run: ended, failing: gated, agents } };
        }

        const code = catalogue[/** @type {string} */ (node.step)];
        if (code.waits) {
          // A wait box runs no step: the process suspends until an outcome entry for the box.
          const ended = `waiting: ${box}`;
          await flowCommit(`${id}: ${box} waiting`, box, (w) => {
            setState(w, status, ended);
            // The note of a failure before the wait, such as a failed task item's.
            w.log(id, flowEnd(ended, last, lastNote));
          });
          return { result: endedBefore(ended), suspend: { run: ended, failing: [] } };
        }
        if (!again && code.interactive?.(withArgs) && !hasTerminal(tty)) {
          // The step needs the operator, so it does not start: a later `bl resume` runs it.
          const note = `no terminal for the interactive step ${box}`;
          await flowCommit(`${id}: ${box} no terminal`, box, (w) => idleEnd(w, note));
          return await endedIdle(note);
        }
        // The box's records frame the step, and each command that the step starts names the box.
        const inside = { run: historyRun, item: id, box };
        historyRecord({ kind: 'box_start', ...inside });
        began = performance.now();
        const run = /** @type {NonNullable<Step['run']>} */ (code.run);
        const result = await inBox(inside, async () => await run(/** @type {StepContext} */ (step), withArgs));
        // A step gives a bare outcome or { outcome, note }.
        outcome = typeof result === 'string' ? result : result.outcome;
        noted = typeof result === 'string' ? undefined : result.note;
        // The note of a step with no outcome belongs only to the no-outcome end.
        stepNote = outcome === null ? undefined : noted;
        ran = true;
      }
      const stepOutcome = outcome;

      /**
       * The box's decision on the read view `view`. It changes no variable of the invocation, so a
       * decision made again on a new view starts from the same state as the first.
       *
       * 1. An outcome that `bl outcome` logged for the box while its step ran, when it is the
       *    item's newest state entry, wins over the step's, with no post-conditions. A box that
       *    follows a logged outcome with no step reads that outcome again on `view`, so a newer one
       *    wins; when the newest state entry is no longer an outcome for the box, it throws.
       * 2. Else a step that ended with no outcome ends the invocation at its box (`idleEnd`).
       * 3. Else, after `success` of a step, the post-conditions, with the step's `ctx.snapshot`:
       *    a failing entry makes the outcome `failure`.
       * 4. The walk of the outcome's arrow, and through each return node the arrow of the caller (a
       *    return node is never `active`), with the status gate of each status that an arrow sets.
       * @param {EngineContext} view
       * @returns {Promise<Decision>}
       */
      const decide = async (view) => {
        const notes = stepNote === undefined ? [] : [stepNote];
        if (logStart !== null) {
          // The box's commit is the start's commit too: it never writes back a state that changed since.
          const now = /** @type {import('./run-state.js').State} */ (readState(view, item));
          if (now.status !== stored.status || now.run !== stored.run) {
            throw new Error(`${id}: its state changed while bl ran; run it again`);
          }
        }
        const logged = ran || followsLog ? loggedOutcome(view, item, box) : undefined;
        if (followsLog && logged === undefined) throw new Error(`${id}: its log changed while bl ran; run it again`);
        let decided = logged ?? stepOutcome;
        const base = { resumed: ran && logged !== undefined, status, end: null, next: STOP, from: box };
        if (decided === null) return { ...base, outcome: null, note: noted };
        if (logged === undefined && ran && decided === 'success') {
          // The step's snapshot: an agent step takes a new one after repo.pre-agent.
          const { snapshot } = /** @type {StepContext} */ (step);
          const failed = await postConditions(view, current(view, status), node, { repos, snapshot });
          if (failed.length > 0) {
            decided = 'failure';
            notes.push(`the post-conditions of ${box} failed: ${texts(failed)}`);
          }
        }
        let reached = status;
        let from = box;
        /** @type {Decision['end']} */
        let end = null;
        let next = STOP;
        for (const walked of arrowsFrom(flow, box, decided)) {
          const { arrow, outcome: followed } = walked;
          ({ from } = walked);
          if (arrow === undefined) {
            const note = notes.join('; ') || undefined;
            return { ...base, outcome: decided, note, status: reached, from, missing: followed };
          }
          if (arrow.status !== undefined) {
            if (!arrow.from.includes(reached)) {
              notes.push(`the ${followed} arrow of ${from} sets ${arrow.status} only from ${arrow.from.join(', ')}`);
              end = { ended: STOP };
              break;
            }
            const failing = await statusGate(view, current(view, reached), arrow.status);
            if (failing.length > 0) {
              notes.push(`the status gate of ${arrow.status} failed: ${texts(failing)}`);
              end = { ended: `gated: ${arrow.status}`, held: { box: from, outcome: followed }, gated: failing };
              break;
            }
            reached = arrow.status;
          }
          // The walk ends after an arrow to `stop` or to a step node; an arrow to a return node goes on.
          if (arrow.next === STOP) end = { ended: STOP };
          else next = arrow.next;
        }
        return { ...base, outcome: decided, note: notes.join('; ') || undefined, status: reached, end, next, from };
      };
      /**
       * Stage what the decision `d` commits: the box's `flow_start` first when it has no commit of
       * its own (`logStart`), or, after a logged outcome, a `flow_start` with `resume`, as a resume
       * that follows a logged outcome logs, so the outcome is no longer the newest state entry.
       * Then the step's staged writes, and the state and the log entry of the decision.
       * @param {Decision} d
       * @returns {(w: Writer) => void}
       */
      const commitOf = (d) => (w) => {
        logStart?.(w);
        if (d.resumed) w.log(id, { at: now(), event: 'flow_start', resume: true, status, by });
        if (d.outcome === null) idleEnd(w, /** @type {string} */ (d.note), staged);
        else if (d.missing !== undefined) {
          setState(w, d.status, `active: ${box}`, { host }, staged);
          w.log(id, { at: now(), event: 'outcome', box, outcome: d.outcome, note: d.note, by });
        } else if (d.end === null) setState(w, d.status, `active: ${d.next}`, { host }, staged);
        else {
          const { ended, held } = d.end;
          setState(w, d.status, ended === STOP ? 'idle' : ended, held === undefined ? {} : { held }, staged);
          w.log(id, flowEnd(ended, d.outcome, d.note, d.status));
        }
      };
      /**
       * The box's one commit. The box makes a read view (`viewOf`) of its staged writes, decides
       * on it (`decide`), and gives the view to the store write. When the store write refuses the
       * commit with `ECHANGED`, because another writer changed a file that the view read (the log,
       * a file that a condition read, or one that the step staged), the box makes a new view and
       * decides again on it, and commits what the new decision gives. That refusal comes before
       * the store write commits. The step does not run again. Every other error of the store
       * write crashes the box, and so does a staged function that throws on a view. The staged
       * texts may differ from the ones that the first view held: an agent's usage entry, for
       * example, gets a new `at` (`boxSession`, `next/steps/agent.js`). When the box's commit is
       * also the start's (a resumed start that follows an outcome with no step), its first view
       * carries the notes of the start's read view, and each decision checks that the state is
       * still the one that the start read.
       * @returns {Promise<Decision>}
       */
      const boxCommit = async () => {
        // The commit of a start that ran no step is the start's commit too: it checks what the start read.
        let startReads = logStart === null ? [] : [...(started.reads ?? [])];
        for (;;) {
          const view = viewOf(staged);
          for (const [path, noted] of startReads) view.reads?.set(path, noted);
          startReads = [];
          const d = await decide(view);
          const subject =
            d.outcome === null
              ? 'no outcome'
              : `${d.outcome}${d.missing !== undefined || d.note === undefined ? '' : `\n\n${d.note}`}`;
          try {
            await flowCommit(`${id}: ${box} ${subject}`, box, commitOf(d), view);
            logStart = null;
            return d;
          } catch (error) {
            if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ECHANGED') throw error;
          }
        }
      };

      const decision = await boxCommit();
      if (decision.outcome === null) return await endedIdle(/** @type {string} */ (decision.note));
      const { note, end, next, from } = decision;
      outcome = decision.outcome;
      status = decision.status;
      // The note is printed, and the box ends in the history, once the box's writes are committed: a
      // failed write prints none, and a watch shows no result that the commit refused.
      if (stepNote !== undefined) info(`${box}: ${stepNote}`);
      boxEnd(outcome, note);
      if (decision.missing !== undefined) {
        const file = relative(ctx.backlogDir, flow.nodes[from].source.file);
        throw new FlowCrash(`${from}: no arrow for the outcome ${decision.missing} in ${file}`);
      }
      if (end !== null) {
        // A status gate has no box; a stop is the normal end.
        const { ended, gated } = end;
        const result = { ended, status, outcome };
        if (gated === undefined) {
          await alertOrReport(id, 'ended.normal', async () => sendAlert(step, 'ended', ['normal'], { box }));
          return { result };
        }
        await alertOrReport(id, 'gated', async () => gatedAlert(step, gated));
        return { result, suspend: { run: ended, failing: gated } };
      }
      // The arrow out of a return node is its caller's arrow, so the flow
      // comes from the subflow box, outside the subflow.
      previous = previousOf(flow, from);
      last = outcome;
      lastNote = note ?? lastNote;
      box = next;
    } catch (error) {
      // Every crash is made here once and sends one ended.crash alert.
      const crash =
        error instanceof FlowCrash
          ? error
          : new FlowCrash(`${box}: ${/** @type {Error} */ (error).message}`, { cause: error });
      // A box whose step started and that has no box_end yet ends as a crash.
      boxEnd('crash', crash.message);
      // An alert that cannot be sent does not hide the crash it is about.
      await alertOrReport(id, 'ended.crash', async () =>
        sendAlert(step ?? stepContext(box, current(), [], [], []), 'ended', ['crash'], { box, error: crash.message }),
      );
      throw crash;
    }
  }
}
