/**
 * wait-session.js — the interactive session at a `wait` box (F-156 D3,
 * Decision A2; flow-config.md, "Interactive session at a `wait` box", D-28,
 * and "When an interactive session at a `wait` box ends", D-31).
 *
 * `bl resume` on a `waiting: <box>` item runs `openSession` in its own
 * terminal, outside the flow process: a suspended flow process may hold the
 * item lock meanwhile. The session is the box's `wait` step `with`: its
 * `agents`, `prompt` and `schema` (Decision A1), after the overrides
 * (`applyOverrides`). It runs `repo.pre-agent`, finds the kept session or the
 * first entry with capacity, runs in a session directory (`inSessionDir`),
 * renders the prompt for the profile, and runs the agent as the `agent` step
 * does, through the same functions (`steps/agent.js`). `inSessionDir` removes
 * the directory at the end; a removal that fails is a warning, and the result
 * stands. The run state stays `waiting: <box>` while it runs.
 *
 *   1. On a closed item (`closedRefusal`, D-768), with an override fault
 *      (`overrideFaults`, as `runFlow`), or with no terminal, it refuses and
 *      writes nothing. It checks the closed status again under the session lock.
 *   2. It holds the session lock of the item (`sessionLockPath`) to its end,
 *      so a second `bl resume` refuses.
 *   3. A new agent session's id goes into `state.json` beside `waiting:
 *      <box>` in a commit of its own, while the item still waits there for
 *      an outcome.
 *   4. After a `success`, while the item still waits, `bl` checks the step
 *      gate of the box that the box's `success` arrow leads to (D-416,
 *      Decision A3). While it fails, the same agent session goes on, with the
 *      prompt rendered again with `gate: { box, failing }`. Its next result
 *      decides; a run with no valid result keeps the earlier `success`, and
 *      the flow then ends at `gated before: <box>`.
 *   5. The end is one store write: the usage entry of each run, and with
 *      an outcome an `outcome` entry for the box by the operator
 *      (`recordOutcome`) and `state.json` without `session`. An outcome is
 *      recorded only while the run state is still `waiting: <box>` and no
 *      state entry since the session opened ended the wait (`endsWait`): an
 *      outcome that `bl outcome` recorded during the session wins (D-9), and
 *      while it is the last entry that ended the wait, the end write takes
 *      `session` out of `state.json` beside it too. A later wait at the same
 *      box, after the item went on, is not the session's: it records nothing
 *      there, keeps no session id there, and checks no gate for it.
 *      While the item waits for an outcome, a session with no valid result
 *      keeps `session`, so the next `bl resume` continues it (D-10), and
 *      never moves on to the next entry of `agents` (agents.md, "The agent
 *      step").
 *   6. When a `bl force` closed the item during the session (D-768), the
 *      session commits no `session` id, checks no gate, and its end write
 *      holds only the usage of its runs: no `outcome` entry, and `state.json`
 *      as stored. It prints `closedRefusal`'s message and that it records
 *      nothing.
 *
 * Each commit changes the `HEAD` reflog, so a suspended holder wakes; it
 * suspends again until the `outcome` entry, then follows the box's arrow
 * (F-152 D3, D5).
 */

import { ConfigurationFaults } from '../config/check.js';
import { ensureLockDir, sessionLockPath } from '../lib/lock.js';
import { release, tryLockOnce } from '../lib/kernel-lock.js';
import { info } from '../lib/stderr.js';
import { fileFor, inSessionDir, keptSession, preAgent, renderPrompt, runSession } from '../steps/agent.js';
import { agentList, firstWithCapacity, profileOf } from '../steps/capacity.js';
import { repoContexts as itemRepoContexts } from '../steps/worktrees.js';
import { readState } from '../store/item-json.js';
import { LOG, STATE_EVENTS, lastState, readJsonl } from '../store/jsonl.js';
import { record as readRecord } from '../store/record.js';
import { now } from '../store/write.js';
import { arrowsFrom, previousOf } from './arrows.js';
import { closedRefusal, engineRecord, hasTerminal } from './conditions.js';
import { outcomeFor } from './continuation.js';
import { OUTCOMES, STOP } from './flow-set.js';
import { stepGate } from './gates.js';
import { recordOutcome } from './outcome.js';
import { applyOverrides, overriddenKeys, overrideFaults } from './overrides.js';
import { parseRun, readRunState } from './run-state.js';
import { flowOf, flowWrite } from './runner.js';

/**
 * @typedef {import('./conditions.js').EngineContext} EngineContext
 * @typedef {import('./run-state.js').State} State
 * @typedef {import('../steps/index.js').Step} Step
 * @typedef {import('../steps/index.js').StepContext} StepContext
 * @typedef {import('../store/items.js').Item} Item
 */

/**
 * Run the interactive session at the `wait` box where the item `item` waits
 * (F-156 D3), and give its result and the log and usage entries that its end
 * commit wrote, each with `item_id`, for `bl resume`'s stream (D-462).
 * `outcome` is the session's result, `success` or `failure`, or `null` when
 * the session gave no valid result. A result that the item moved past during
 * the session is given too, though it is not recorded. `ended` is the outcome
 * that ended the wait the session served, read in the end write: the session's
 * when it recorded it, else the outcome that `bl outcome` logged during the
 * session, or `null` when no outcome ended the wait (it still waits, or
 * another write moved the item). `pending` is true while nothing has followed
 * `ended` yet: the item still waits at the box, and no later entry ended the
 * wait. `run` is the stored run state at the end write. `bl resume` goes on
 * from these, not from a read after the session lock is released.
 * @param {EngineContext} ctx
 * @param {Item} item
 * @param {object} options
 * @param {Readonly<Record<string, Step>>} options.catalogue  the step catalogue (D2)
 * @param {readonly import('./overrides.js').Override[]} [options.overrides]  the overrides of
 *   `bl resume --agent` (`applyOverrides`, F-152 D4)
 * @param {string} [options.tty]  the terminal the session needs (`hasTerminal`), a test seam
 * @param {typeof itemRepoContexts} [options.repoContexts]  gives the item's repo contexts;
 *   `steps/worktrees.js` by default, a test seam (F-141 D6)
 * @returns {Promise<{ outcome: 'success'|'failure'|null, ended: string|null, pending: boolean, run: string,
 *   records: Record<string, unknown>[] }>}
 * @throws {Error} with no write: the item's type has no flow (`flowOf`); the item is closed
 *   (`closedRefusal`); the run state is not
 *   `waiting` at a wait box, or the box has an outcome already; an override fault
 *   (`ConfigurationFaults`); no terminal; another process holds the session lock; no entry of
 *   `agents` has capacity
 */
export async function openSession(ctx, item, { catalogue, overrides = [], tty, repoContexts = itemRepoContexts }) {
  const { id, type } = item;
  const flow = flowOf(ctx, item);
  const box = waitingBox(ctx, item, flow, catalogue);
  // As `runFlow`: an override is checked at each box it changes before the session takes capacity.
  const faults = overrideFaults(ctx, type, catalogue, overrides);
  if (faults.length > 0) throw new ConfigurationFaults(faults, ctx.backlogDir);
  if (!hasTerminal(tty)) {
    throw new Error(
      `${id}: waits at ${box}; the session needs a terminal: run bl resume ${id} on a terminal, ` +
        `or record the outcome with bl outcome ${id} ${OUTCOMES.join('|')}`,
    );
  }
  const path = sessionLockPath(ctx.backlogDir, id);
  ensureLockDir(ctx.backlogDir);
  const lock = tryLockOnce(path, `the session of ${id} at ${box}`);
  if (!('taken' in lock)) throw new Error(`${id}: a session at ${box} runs in process ${lock.holder}`);
  try {
    // The log as the session opens, read before the check below: a later entry that ends the wait
    // (`endsWait`) ends the wait that this session serves, and a later visit of the box comes after it.
    const opened = readJsonl(ctx, item, LOG).length;
    // A session that ended while this one waited for the lock may have moved the item on.
    waitingBox(ctx, item, flow, catalogue, box);
    const node = flow.nodes[box];
    const args = /** @type {{ agents: string[], prompt: string|Record<string, string>,
      schema: string|Record<string, string> }} */ (applyOverrides(node, overrides, catalogue));
    const agents = /** @type {string[]} */ (agentList(node, args));
    /** The state the session's commits write: the stored one, with `session` or without it. */
    const stateWith = (/** @type {State['session']} */ session) => {
      const { session: _, ...rest } = /** @type {State} */ (readState(ctx, item));
      return session === undefined ? rest : { ...rest, session };
    };
    const waiting = () => /** @type {State} */ (readState(ctx, item)).run === `waiting: ${box}`;
    /** `closedRefusal`'s message when a `bl force` closed the item during the session (D-768). */
    const closed = () => closedRefusal(ctx, id, type, /** @type {State} */ (readState(ctx, item)).status);
    /** The log entries since the session opened that end the wait: its outcome first, if it has one. */
    const endings = () => readJsonl(ctx, item, LOG).slice(opened).filter(endsWait);
    /** Whether the open item still waits at the box for the outcome of the wait that the session serves. */
    const awaitsOutcome = () => waiting() && endings().length === 0 && closed() === undefined;
    /** @type {string|null} the agent session: the kept one, or the one that `session` commits */
    let sessionId = null;
    /** @type {StepContext} */
    const step = /** @type {StepContext} */ ({
      id,
      type,
      box,
      record: engineRecord(ctx, readRecord(ctx, id)),
      repos: repoContexts({ ...ctx, id }),
      overridden: overriddenKeys(node, overrides, catalogue),
      config: ctx.config,
      backlogDir: ctx.backlogDir,
      bl: ctx.bl,
      // Its own commit, as the runner's (F-141 D8), and only while the item still waits for an outcome.
      session: async ({ profile, id: session, ...chosen }) => {
        sessionId = session;
        await flowWrite(ctx, type, `${id}: ${box} session ${session ?? `of ${profile} did not launch`}`, box, (w) => {
          if (awaitsOutcome())
            w.state(id, stateWith(session === null ? undefined : { box, profile, id: session, ...chosen }));
        });
      },
    });
    await preAgent(step);
    const kept = keptSession(step, agents);
    let profile = kept?.profile;
    if (profile === undefined) {
      const { name, passed } = await firstWithCapacity(ctx, agents);
      if (name === null) {
        const reasons = passed.map(({ name: other, reason }) => `${other}: ${reason}`).join('; ');
        throw new Error(`${id}: no entry of agents has capacity: ${reasons}`);
      }
      profile = name;
    }
    const entry = /** @type {import('../adapters/index.js').Profile} */ (profileOf(ctx.config, profile));
    const schema = fileFor(args.schema, type, 'schema', box);
    sessionId = kept?.id ?? null;
    /** @type {import('../adapters/index.js').Usage[]} the usage of each run, in order */
    const usages = [];
    // The first run and each gate retry share one session directory (F-154, Decision A3).
    /** @type {'success'|'failure'|null} */
    const outcome = await inSessionDir(step, schema, async (paths) => {
      /** Run the agent session, a new one or the session `sessionId`, with the prompt rendered over `view`. */
      const run = async (/** @type {Record<string, unknown>} */ view) => {
        const prompt = await renderPrompt(step, args, view, { paths, profile: entry });
        const ended = await runSession(step, {
          profile,
          prompt,
          schema,
          mode: 'interactive',
          session: sessionId,
          paths,
        });
        usages.push(ended.usage);
        return ended.outcome;
      };
      /** The failing step gate after a `success` of the session, while the item still waits. */
      const gateAfter = async (/** @type {string|null} */ result) =>
        result === 'success' && awaitsOutcome()
          ? await nextGate(ctx, item, flow, box, { catalogue, overrides, repoContexts })
          : null;
      let result = await run({});
      // D-416 (Decision A3): while the step gate after the success arrow fails, the same session goes
      // on with the failing entries in its prompt. A run with no valid result keeps the earlier success.
      for (let gate = await gateAfter(result); gate !== null;) {
        const again = await run({ gate });
        if (again === null) break;
        result = again;
        gate = await gateAfter(again);
      }
      return result;
    });
    /** @type {Record<string, unknown>[]} */
    const records = [];
    let recorded = false;
    /** @type {string|null} the outcome that ended the wait: the session's, or one logged during it */
    let ended = null;
    /** Whether `ended` is still to be followed: the item waits at the box, and no later entry ended the wait. */
    let pending = false;
    let runState = '';
    /** @type {string|undefined} `closedRefusal`'s message, when the item was closed at the end write */
    let refused;
    const message = `${id}: ${box} ${outcome ?? 'no outcome'} (the interactive session)`;
    await flowWrite(ctx, type, message, box, (w) => {
      for (const used of usages) {
        const usage = { at: now(), step: box, agent: profile, ...used };
        w.usage(id, usage);
        records.push(usage);
      }
      const ends = endings();
      const open = waiting() && ends.length === 0;
      runState = /** @type {State} */ (readState(ctx, item)).run;
      // On a closed item the session records no outcome and leaves state.json as stored (D-768).
      refused = closed();
      if (refused !== undefined) return;
      // It still waits, and keeps `session` for the next `bl resume`.
      if (open && outcome === null) return;
      if (open) {
        records.push(
          recordOutcome(w, id, box, /** @type {string} */ (outcome), `the interactive session (${profile})`),
        );
        recorded = true;
        ended = outcome;
      } else {
        ended = outcomeFor(ends[0], box) ?? null;
        // The item moved on: a later wait at the box is not this session's.
        if (ended === null || ends.length > 1 || !waiting()) return;
      }
      pending = true;
      // The box has an outcome, the session's or one that `bl outcome` logged during it: no `session` stays.
      w.state(id, stateWith(undefined));
    });
    if (refused !== undefined) info(`${refused}; the session records nothing`);
    else if (outcome !== null && !recorded) info(`${id}: the item moved on during the session; nothing recorded`);
    // The JSON round trip drops the fields that are undefined, as the file does.
    const given = records.map((entry) => ({ item_id: id, ...JSON.parse(JSON.stringify(entry)) }));
    return { outcome, ended, pending, run: runState, records: given };
  } finally {
    release(lock.taken);
  }
}

/**
 * The failing step gate of the box that the `success` arrow of the wait box
 * `box` leads to, through any return nodes (`arrowsFrom`; D-416, F-156 D4), or
 * `null` when it passes or when that arrow leads to `stop`. A missing arrow is
 * `null` too: the runner crashes on it when it follows the outcome. As the
 * runner evaluates the gate: over the committed record with the status that
 * the walked arrows set (its `current()`), with the entry gates of the
 * subflows that the arrow enters (`previousOf`), and with the `agents` list of
 * the box after the overrides (`agentList`, `applyOverrides`). The status gate
 * of an arrow is not checked here: the runner holds on it (`gated: <to>`).
 * @param {EngineContext} ctx
 * @param {Item} item
 * @param {import('./flow-set.js').Flow} flow
 * @param {string} box
 * @param {{ catalogue: Readonly<Record<string, Step>>,
 *   overrides: readonly import('./overrides.js').Override[], repoContexts: typeof itemRepoContexts }} options
 * @returns {Promise<{ box: string, failing: string[] }|null>}  the box and its failing entries' texts,
 *   the `gate` view of the prompt
 */
async function nextGate(ctx, item, flow, box, { catalogue, overrides, repoContexts }) {
  const walked = [...arrowsFrom(flow, box, 'success')];
  const { from, arrow } = walked[walked.length - 1];
  if (arrow === undefined || arrow.next === STOP) return null;
  const node = flow.nodes[arrow.next];
  const record = readRecord(ctx, item.id);
  const status = walked.reduce((at, { arrow: walk }) => walk?.status ?? at, record.status);
  const current = engineRecord(ctx, { ...record, status });
  const failing = await stepGate(ctx, current, node, previousOf(flow, from), {
    repos: repoContexts({ ...ctx, id: item.id }),
    agents: agentList(node, applyOverrides(node, overrides, catalogue)),
  });
  return failing.length === 0 ? null : { box: arrow.next, failing: failing.map(({ text }) => text) };
}

/**
 * Whether the log entry `entry` ends a wait at a box: a state entry (`STATE_EVENTS`), such as the
 * box's `outcome` or a later move of the item, but not a `bl force` of a value other than the run
 * state, which the wait outlasts.
 * @param {{ event: string, path?: string }} entry
 * @returns {boolean}
 */
const endsWait = (entry) => STATE_EVENTS.includes(entry.event) && (entry.event !== 'force' || entry.path === '/run');

/**
 * The wait box where the open item (`closedRefusal`, D-768) waits: its run state as `bl` reads it is
 * `waiting: <box>` (of `expected`, when given), the box's step `waits`, and
 * the item's newest state entry is no `outcome` for it.
 * @param {EngineContext} ctx
 * @param {Item} item
 * @param {import('./flow-set.js').Flow} flow
 * @param {Readonly<Record<string, Step>>} catalogue
 * @param {string} [expected]
 * @returns {string}
 * @throws {Error} `closedRefusal`'s message, or one that names the run state or the outcome the box has
 */
function waitingBox(ctx, item, flow, catalogue, expected) {
  const state = /** @type {State} */ (readState(ctx, item));
  const closed = closedRefusal(ctx, item.id, item.type, state.status);
  if (closed !== undefined) throw new Error(closed);
  const run = readRunState(ctx, item.id, state);
  const { kind, arg: box } = parseRun(run);
  const node = flow.nodes[box];
  const waits = kind === 'waiting' && node !== undefined && catalogue[/** @type {string} */ (node.step)]?.waits;
  if (!waits || (expected !== undefined && box !== expected)) {
    throw new Error(`${item.id}: the run state is ${run}; a session opens only at the wait box an item waits at`);
  }
  const logged = outcomeFor(lastState(readJsonl(ctx, item, LOG)), box);
  if (logged !== undefined) throw new Error(`${item.id}: ${box} has the outcome ${logged}; no session opens`);
  return box;
}
