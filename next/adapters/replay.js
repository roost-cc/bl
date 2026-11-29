/**
 * replay.js — the `replay` adapter (agents.md, "The replay agent"; F-141 D4).
 *
 * It runs the `replay` program of F-147, a scripted agent that needs no
 * account and uses no tokens, so flow tests run an `agent` box without an
 * agent account. It launches through `launch.js` (F-154 D4), like every
 * adapter.
 *
 * - Every call runs with the arguments and environment of `profileCommand`.
 * - `capacity` gives `replay capacity`'s object, with no quota windows. When
 *   the program is not on the `PATH`, it gives no capacity, so the step goes
 *   on to the next entry of its list (D-479). That holds for `replay` only.
 * - `start` runs `replay --session-id <id> …` with the prompt on stdin, and
 *   `resume` runs `replay --resume <id> …`.
 * - The result is the JSON of the result file; the usage is zeros.
 */

import { randomUUID } from 'crypto';
import { describeExit, runChild } from '../lib/child.js';
import { launchOf, notOnPath, notStarted, programOf, runSession, startWith } from './launch.js';
import { profileCommand } from './profile.js';

/** @typedef {import('./index.js').Adapter} Adapter */
/** @typedef {import('./index.js').AgentRun} AgentRun */
/** @typedef {import('./index.js').Ended} Ended */
/** @typedef {import('./index.js').Profile} Profile */
/** @typedef {import('./launch.js').Launch} Launch */

const PROGRAM = 'replay';

/**
 * One fault for a `model`: `replay` takes none.
 * @param {Profile} profile
 * @returns {string[]}
 */
function faults(profile) {
  return profile.model === undefined
    ? []
    : [`the replay adapter takes no model, and this profile gives '${profile.model}'`];
}

/** Whether `value` is a string or `null`. */
const stringOrNull = (/** @type {unknown} */ value) => value === null || typeof value === 'string';

/**
 * `replay capacity`'s object, or no capacity when the program is not on the
 * `PATH`.
 * @param {Profile} profile
 * @returns {Promise<import('./index.js').Capacity>}
 * @throws {Error} when `replay capacity` fails, prints no JSON, or prints no
 *   object with a boolean `available` and a string or `null` `resets_at` and `message`
 */
async function capacity(profile) {
  const program = programOf(PROGRAM, profile);
  if (program === undefined) return { available: false, resets_at: null, message: notOnPath(PROGRAM), windows: [] };
  const { args, env } = profileCommand(['capacity'], profile);
  const r = runChild(program, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env });
  if (r.error || r.status !== 0) throw new Error(`replay capacity failed: ${describeExit(r, 'replay capacity')}`);
  let record;
  try {
    record = JSON.parse(String(r.stdout));
  } catch (e) {
    throw new Error(`replay capacity printed no JSON: ${e.message}`);
  }
  if (
    record === null ||
    typeof record !== 'object' ||
    typeof record.available !== 'boolean' ||
    !stringOrNull(record.resets_at) ||
    !stringOrNull(record.message)
  ) {
    throw new Error(`replay capacity printed no capacity record: ${String(r.stdout).trim()}`);
  }
  return { available: record.available, resets_at: record.resets_at, message: record.message, windows: [] };
}

/**
 * Run one session: `replay <sessionArgs> --schema … --result … [--interactive]`
 * with the prompt on stdin.
 * @param {AgentRun} run
 * @param {string[]} sessionArgs  `--session-id <id>` or `--resume <id>`
 * @param {Launch} launch
 */
async function session(run, sessionArgs, launch) {
  return await runSession(PROGRAM, run, launch, {
    args: [
      ...sessionArgs,
      '--schema',
      run.schemaPath,
      '--result',
      run.resultPath,
      ...(launch.tty === null ? [] : ['--interactive']),
    ],
    input: run.prompt,
  });
}

/**
 * A new session: its id is made here and given to `run.onSession` before
 * `replay` starts (`startWith`). A session that cannot launch (`launchOf`)
 * gives no id.
 * @param {AgentRun} run
 * @returns {Promise<Ended>}
 */
async function start(run) {
  const launch = launchOf(PROGRAM, run);
  if ('why' in launch) return notStarted(PROGRAM, launch.why);
  const id = randomUUID();
  return (await startWith(run, launch, id, async () => await session(run, ['--session-id', id], launch))).ended;
}

/**
 * The session `run.session`, continued after its last finished turn. Its id
 * stays kept when it cannot launch: the session started before.
 * @param {AgentRun} run
 * @returns {Promise<Ended>}
 */
async function resume(run) {
  const launch = launchOf(PROGRAM, run);
  if ('why' in launch) return notStarted(PROGRAM, launch.why);
  return (await session(run, ['--resume', /** @type {string} */ (run.session)], launch)).ended;
}

/** @type {Adapter} */
export const replay = Object.freeze({ faults, capacity, start, resume });
