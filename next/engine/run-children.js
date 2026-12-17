/**
 * run-children.js — the `run_children` step (F-184 D3, Decisions A1 and A2;
 * children.md, "Running children", D-57, D-70).
 *
 * A parent's box runs `run_children` with `{ type, entry, until, parallel,
 * pick }`. The step starts each ready child of the type `type` in its own
 * process, `<childProgram> <parent> <entry> <child>` (`bl-child`), at most
 * `parallel` at once, in `pickOrder`. It watches the children until every one
 * is finished, or until nothing can move. The step loops:
 *
 *   1. If every child is finished (`childStates`), and no process that the
 *      step started is still alive, it gives `success`.
 *   2. If no child is running or ready, it gives `failure`. A process that the
 *      step started counts as running, so this happens only once every one has
 *      ended. The note names each stuck child, its status, its run state and
 *      why it is stuck.
 *   3. It starts `parallel` minus the running count of the ready children, in
 *      `pickOrder`, each through `runScopedChild` in a process scope of its
 *      own. stdin and stdout are ignored, and the child's stderr goes to the
 *      parent's stderr. The child gets the parent's backlog in
 *      `BL_BACKLOG_DIR`.
 *   4. It waits on `waitForWake` with the `child` source: a promise that
 *      settles when a process it started ends, or when no process holds the
 *      item lock of a running child any more (`lockReleased`). A child's
 *      commits move the backlog's reflog, so most changes wake it through
 *      `reflog`. Then it goes back to 1.
 *
 * The command history holds a `child_start` record of the box before each
 * child's process starts, and a `child_end` record once the process has
 * ended, also when it could not start or the step stopped it (F-225 D7,
 * Decision A4). `child_end` holds the child's status and run state as the
 * backlog has them then (`engineRecord`), and how the process ended. The
 * `bl-child` command runs outside the box (`outsideBox`), so the parent's
 * watch shows no line of it; `bl watch <child>` shows the child's own run.
 *
 * A child process suspends at a gate or a wait box and keeps its item lock, so
 * the child counts as running, and the parent stays `active` (Decision A2).
 *
 * The step starts a child at most once. A child whose process ended and that
 * is still ready is stuck: a second start would run the entry again, and a
 * child that ends before its item lock (a refused entry, a bad configuration)
 * would start again and again. A later visit of the box starts it again.
 *
 * If the step throws, it ends the processes it started (SIGTERM, then
 * SIGKILL), and waits for them before it throws: each child then reads
 * `interrupted` (D-50). When the parent's process ends on a signal,
 * `runLongChild` ends its children too.
 *
 * The step lives in `engine/`, because it reads the runner's entry check
 * (`entryRefusal`, through `childStates`), and `steps/` may not import
 * `engine/` (the layer rule).
 */

import { exitStatus, gitOut } from '../lib/child.js';
import { boxRecord, exitFields, outsideBox } from '../lib/command-history.js';
import { itemHolder } from '../lib/lock.js';
import { runScopedChild } from '../lib/process-scope.js';
import { info, warn } from '../lib/stderr.js';
import { statusesOf } from '../store/items.js';
import { recordReader } from '../store/record.js';
import { childStates, pickOrder } from './children.js';
import { engineRecord } from './conditions.js';
import { waitForWake } from './wake.js';

/**
 * @typedef {import('../steps/index.js').Step} Step
 * @typedef {import('../steps/index.js').StepContext} StepContext
 * @typedef {object} RunChildren  the `with` of a `run_children` box
 * @property {string} type  the children's item type
 * @property {string} entry  the entry of the type's flow that each child runs
 * @property {string} until  the status at which a child is finished
 * @property {number} parallel  how many children run at once, at most
 * @property {'critical_path'|'id'} pick  the order of the ready children (`pickOrder`)
 */

/** A non-empty string of the `with` schema. */
const NAME = Object.freeze({ type: 'string', minLength: 1 });

/** The step's name in the catalogue (`STEPS` of `flow-set.js`). */
const RUN_CHILDREN = 'run_children';

/** How often the step checks the item locks of the running children while it waits, in ms. */
const LOCK_POLL_MS = 500;

/**
 * A promise that settles when no process holds the item lock of one of
 * `ids`, and `clear`, which stops its checks; `null` when `ids` is empty. It checks
 * at once, so a lock released before the wait starts wakes it too. A process
 * that holds a child's lock and ends with no backlog commit (one that the
 * step did not start, or one that ended while `childStates` ran) moves no
 * reflog, so only this check sees it.
 * @param {string} backlogDir
 * @param {string[]} ids
 * @returns {{ released: Promise<void>, clear: () => void } | null}
 */
function lockReleased(backlogDir, ids) {
  if (ids.length === 0) return null;
  /** @type {NodeJS.Timeout|undefined} */
  let timer;
  const released = new Promise((/** @type {(value?: void) => void} */ done) => {
    const check = () => {
      if (ids.some((id) => itemHolder(backlogDir, id) === null)) done();
      else timer = setTimeout(check, LOCK_POLL_MS);
    };
    check();
  });
  return { released, clear: () => clearTimeout(timer) };
}

/**
 * The step's note for the children that stop it: each one's status, its run
 * state as `bl` reads it, and why it is stuck.
 * @param {StepContext} step
 * @param {Array<{ id: string, why: string }>} stuck
 * @returns {string}
 */
function stuckNote(step, stuck) {
  const read = recordReader(step);
  const each = stuck.map(({ id, why }) => {
    const { status, run } = engineRecord(step, read(id));
    return `${id} (status ${status}, run state ${run}): ${why}`;
  });
  return `no child is running or ready: ${each.join('. ')}`;
}

/**
 * Write the `child_end` record of the child `id`, whose process ended with `result` (F-225
 * Decision A4): its status and run state as the backlog has them now (`engineRecord`), and how the
 * process ended. If the backlog cannot be read, stderr says so and the step goes on without the
 * record (F-225 D13).
 * @param {StepContext} step
 * @param {string} id
 * @param {{ status?: number|null, signal?: string|null, error?: Error }} result
 */
function childEnd(step, id, result) {
  let now;
  try {
    now = engineRecord(step, recordReader(step)(id));
  } catch (e) {
    warn(`the command history has no child_end record for ${id}: ${/** @type {Error} */ (e).message}`);
    return;
  }
  boxRecord({ kind: 'child_end', child: id, status: now.status, run_state: now.run, ...exitFields(result) });
}

/**
 * Run the children of the parent `step.id` (the loop of the file header).
 * @param {StepContext} step
 * @param {RunChildren} args
 * @returns {Promise<{ outcome: 'success'|'failure', note?: string }>}
 */
async function runChildren(step, { type, entry, until, parallel, pick }) {
  /** @type {Map<string, Promise<void>>} each child whose process runs → the end of the process */
  const alive = new Map();
  /** @type {Map<string, string>} each child whose process ended → how it ended */
  const ended = new Map();
  const stop = new AbortController();
  const env = { ...process.env, BL_BACKLOG_DIR: step.backlogDir };
  /** Start the process of the child `id`; `alive` holds its end until it ends. */
  const startChild = (/** @type {string} */ id) => {
    const argv = [step.childProgram, step.id, entry, id];
    const opts = { env, stdio: /** @type {const} */ (['ignore', 'ignore', 'inherit']), signal: stop.signal };
    /**
     * @param {string} how
     * @param {{ status?: number|null, signal?: string|null, error?: Error }} result
     */
    const markEnded = (how, result) => {
      alive.delete(id);
      ended.set(id, how);
      childEnd(step, id, result);
    };
    boxRecord({ kind: 'child_start', child: id });
    // The child's lines are in its own watch: the bl-child command names no box (F-225 Decision A4).
    const done = outsideBox(() => runScopedChild(process.execPath, argv, opts, id)).then(
      ({ result, unit, stop: scope }) => {
        if (!scope.ok) info(`${id}: could not stop what bl-child left in ${unit}.scope: ${scope.output}`);
        markEnded(`its bl-child process exited ${exitStatus(result)}`, result);
      },
      (/** @type {Error} */ error) => markEnded(`its bl-child process failed: ${error.message}`, { error }),
    );
    alive.set(id, done);
  };
  try {
    for (;;) {
      // The wait below wakes at once when the backlog moved after this point (`open`).
      const head = gitOut(step.backlogDir, ['rev-parse', 'HEAD']);
      const states = await childStates(step, step.id, { type, entry, until });
      const running = new Set([...states.running, ...alive.keys()]);
      const ready = states.ready.filter((id) => !running.has(id) && !ended.has(id));
      const stuck = [
        ...states.stuck,
        ...states.ready.filter((id) => ended.has(id)).map((id) => ({ id, why: /** @type {string} */ (ended.get(id)) })),
      ];
      if (running.size === 0 && ready.length === 0) {
        if (stuck.length === 0) return { outcome: 'success' };
        return { outcome: 'failure', note: stuckNote(step, stuck) };
      }
      const others = [...running, ...stuck.map(({ id }) => id)].filter((id) => !states.finished.includes(id));
      for (const id of pickOrder(step, ready, others, pick).slice(0, Math.max(0, parallel - running.size))) {
        startChild(id);
      }
      const locks = lockReleased(step.backlogDir, states.locked);
      const ends = [...alive.values(), ...(locks === null ? [] : [locks.released])];
      try {
        await waitForWake(step, {
          failing: [],
          open: async () => gitOut(step.backlogDir, ['rev-parse', 'HEAD']) !== head,
          ...(ends.length === 0 ? {} : { child: Promise.race(ends) }),
        });
      } finally {
        locks?.clear();
      }
    }
  } catch (error) {
    stop.abort();
    await Promise.all(alive.values());
    throw error;
  }
}

/**
 * The start faults of the `run_children` boxes of the flow set (F-184; children.md, "Running
 * children"): a box whose `entry` is not an entry of the flow of its `type`, or whose `until` is
 * not a status of that type. Each fault is at the box's file and path. `start.js` calls it right
 * after `buildFlowSet`, as it calls the other box checks.
 * @param {import('../store/items.js').StoreContext} storeCtx
 * @param {import('./flow-set.js').FlowSet} flowSet
 * @returns {import('../config/files.js').Fault[]}
 */
export function runChildrenFaults(storeCtx, flowSet) {
  /** @type {Map<string, import('../config/files.js').Fault>} */
  const faults = new Map();
  for (const flow of Object.values(flowSet.flows)) {
    for (const node of Object.values(flow.nodes)) {
      if (node.step !== RUN_CHILDREN) continue;
      const { type, entry, until } = /** @type {RunChildren} */ (node.with);
      const problems = [];
      const childFlow = flowSet.flows[type];
      if (childFlow === undefined) problems.push(`the type '${type}' has no flow, so no entry '${entry}'`);
      else if (!Object.hasOwn(childFlow.entries, entry))
        problems.push(`'${entry}' is not an entry of the flow '${type}'`);
      const definition = storeCtx.config.file('items', `${type}.yaml`);
      if (definition === undefined) problems.push(`the type '${type}' has no item definition, so no status '${until}'`);
      else if (!statusesOf(storeCtx, type).all.includes(until))
        problems.push(`until '${until}' is not a status of the type '${type}'`);
      // A subflow that two boxes run gives its box twice in the flat graph: one fault per problem of a box.
      const { file, path } = node.source;
      for (const message of problems) {
        faults.set(`${file}\0${path}\0${message}`, { file, path, rule: RUN_CHILDREN, message });
      }
    }
  }
  return [...faults.values()];
}

/** @type {Step} */
export const run_children = Object.freeze({
  outcomes: Object.freeze(/** @type {const} */ (['success', 'failure'])),
  with: {
    type: 'object',
    properties: {
      type: NAME,
      entry: NAME,
      until: NAME,
      parallel: { type: 'integer', minimum: 1 },
      pick: { enum: ['critical_path', 'id'] },
    },
    required: ['type', 'entry', 'until', 'parallel', 'pick'],
    additionalProperties: false,
  },
  run: runChildren,
});
