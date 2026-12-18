/**
 * launch.js — the launch of an agent session that every adapter shares
 * (F-154 D4; F-141 D4, taken out of `replay.js`).
 *
 * - The program is found on the profile's `PATH` (`findOnPath`), so the
 *   capacity read and the sessions of one profile agree on which entries can
 *   launch it (D-479, D-497).
 * - The child's environment is `process.env`, then the agent environment
 *   (`agentEnv`) and the adapter's own variables, then the profile's `env`
 *   (`profileCommand`).
 * - Each session is a long child in a process scope where user systemd has
 *   scopes (D-486).
 * - Headless, the child's stdout and stderr are kept, and stderr is written
 *   to `bl`'s stderr. Interactive, they go to `/dev/tty`, never to `bl`'s
 *   stdout (D-30); stdin is the terminal too when no input is given.
 * - A spawn that fails after `run.onSession(id)` drops the id again with
 *   `run.onSession(null)`; a launch that rejects after the spawn keeps it
 *   (`startWith`).
 * - An adapter whose CLI takes the session id from `bl` starts a session with
 *   `startSession` and continues one with `resumeSession`.
 */

import { randomUUID } from 'crypto';
import { closeSync, openSync, readFileSync, statSync } from 'fs';
import { exitStatus, findOnPath, lastLine } from '../lib/child.js';
import { runScopedChild } from '../lib/process-scope.js';
import { warn } from '../lib/stderr.js';
import { profileCommand } from './profile.js';

/** @typedef {import('./index.js').AgentRun} AgentRun */
/** @typedef {import('./index.js').Ended} Ended */
/** @typedef {import('./index.js').Profile} Profile */
/** @typedef {import('./index.js').Usage} Usage */
/** @typedef {Awaited<ReturnType<typeof runScopedChild>>['result']} ChildResult */

/**
 * @typedef {{ program: string, tty: number|null }} Launch  what a session needs to launch:
 *   the program file, and the terminal it uses when interactive
 */
/**
 * @typedef {{ launched: false, ended: Ended } | { launched: true, ended: Ended, child: ChildResult }} Session
 *   `launched` is false when the child (the program, or the `systemd-run` of its
 *   process scope) could not be spawned; `child` is the result of a child that ran
 */

/** The usage of a session that gives none. */
export const NO_USAGE = Object.freeze({ input: 0, output: 0, cache_creation: 0, cache_read: 0 });

/**
 * Why a call gives up when `programOf` finds no `name`.
 * @param {string} name
 */
export const notOnPath = (name) => `${name} is not on the PATH`;

/**
 * The `name` file on the profile's `PATH`, or `undefined`.
 * @param {string} name
 * @param {Profile} profile
 */
export const programOf = (name, profile) => findOnPath(name, profileCommand([], profile).env.PATH);

/**
 * The usage that `read` gives from a session's CLI record (its stdout, a
 * transcript, an event file), or zeros when the read throws, with one line on
 * stderr. The usage is optional: a session's result never fails for it.
 * @param {string} name
 * @param {() => Usage} read
 * @returns {Usage}
 */
export function optionalUsage(name, read) {
  try {
    return read();
  } catch (e) {
    warn(`could not read the usage of the ${name} session: ${e.message}`);
    return NO_USAGE;
  }
}

/**
 * An `Ended` for a session of `name` that could not start, and why.
 * @param {string} name
 * @param {string} why
 * @returns {Ended}
 */
export const notStarted = (name, why) => ({ result: null, error: `${name} could not start: ${why}`, usage: NO_USAGE });

/**
 * What a session of `run` needs to launch, or why it cannot: `name` is not on
 * the `PATH`, `run.cwd` is not a directory, or an interactive session cannot
 * open its terminal, `run.tty` or `/dev/tty`. A `start` asks before it gives out an id, so each failure
 * that can be found before the launch keeps no id.
 * @param {string} name
 * @param {AgentRun} run
 * @returns {Launch|{ why: string }}
 */
export function launchOf(name, run) {
  const program = programOf(name, run.profile);
  if (program === undefined) return { why: notOnPath(name) };
  if (!statSync(run.cwd, { throwIfNoEntry: false })?.isDirectory()) {
    return { why: `the working directory ${run.cwd} does not exist` };
  }
  if (run.mode !== 'interactive') return { program, tty: null };
  const tty = run.tty ?? '/dev/tty';
  try {
    return { program, tty: openSync(tty, 'r+') };
  } catch (e) {
    return { why: `cannot open ${tty}: ${e.message}` };
  }
}

/**
 * The variables `bl` gives every agent session: `BL_TAB_TITLE=''` (titles
 * off), `BL_BACKLOG_DIR`, and `BL_HEADLESS=1` in headless mode only. In
 * interactive mode `BL_HEADLESS` is `undefined`, so `profileCommand` removes
 * a value that `bl` inherited (a session that a headless session started).
 * `BL_ITEM` and `BL_BOX` name the session (`sessionEnv`).
 * @param {AgentRun} run
 * @returns {Record<string, string|undefined>}
 */
export function agentEnv(run) {
  return {
    BL_TAB_TITLE: '',
    BL_BACKLOG_DIR: run.backlogDir,
    BL_HEADLESS: run.mode === 'headless' ? '1' : undefined,
    ...sessionEnv(run),
  };
}

/**
 * The variables that name the session: `BL_ITEM` and `BL_BOX`, the item and the box that it works
 * for, which `bl new` logs in the items that it makes (S-2134). A session with no item has neither,
 * also not an inherited one. `runSession` puts them over the profile's `env` too, so that a
 * profile cannot change who made an item.
 * @param {AgentRun} run
 * @returns {Record<string, string|undefined>}
 */
const sessionEnv = (run) => ({ BL_ITEM: run.item ?? undefined, BL_BOX: run.box ?? undefined });

/**
 * Run one session of `name`: `program args… <profile args…> tail…` in
 * `run.cwd`, with `input` on stdin when it is given. It closes `launch.tty`.
 * @param {string} name
 * @param {AgentRun} run
 * @param {Launch} launch
 * @param {{ args: string[], tail?: string[], env?: Record<string, string>, input?: string,
 *   stdout?: number }} command  `tail` comes after the profile's `args`, for example
 *   `-- <prompt>`; `env` is the adapter's own variables, under the profile's `env`; `stdout`
 *   is an open file that the child writes its stdout to, which the caller closes (the event
 *   stream of a headless `codex`)
 * @returns {Promise<Session>}  a spawn that fails gives `launched: false`
 * @throws {Error} when the session's process scope cannot be stopped, after the child ran
 */
export async function runSession(name, run, { program, tty }, { args, tail = [], env = {}, input, stdout }) {
  // The profile's env goes over bl's variables, except the two that name the session (`sessionEnv`).
  const profile = {
    ...run.profile,
    env: /** @type {Record<string, string>} */ ({ ...run.profile.env, ...sessionEnv(run) }),
  };
  const command = profileCommand(args, profile, { ...agentEnv(run), ...env });
  command.args.push(...tail);
  const out = tty ?? 'pipe';
  const stdin = input !== undefined ? 'pipe' : (tty ?? 'ignore');
  let ran;
  try {
    ran = await runScopedChild(
      program,
      command.args,
      // An agent session is not recorded (F-175 D3).
      { cwd: run.cwd, env: command.env, encoding: 'utf8', input, stdio: [stdin, stdout ?? out, out], record: false },
      run.unit,
    );
  } finally {
    if (tty !== null) closeSync(tty);
  }
  const { result: r, unit, stop } = ran;
  // No pid: the spawn failed, so nothing ran, and no scope was made to stop.
  if (!r.pid) return { launched: false, ended: notStarted(name, r.error?.message ?? 'the spawn failed') };
  if (r.stderr) process.stderr.write(r.stderr);
  if (!stop.ok) throw new Error(`could not stop what ${name} left in ${unit}.scope: ${stop.output}`);
  return { launched: true, ended: endedOf(name, run, r), child: r };
}

/**
 * The `Ended` of a session that launched: the exit code and the last line of
 * stderr, or the JSON of the result file. A session that exits 0 gives no
 * result and no error when it has no result file (`run.resultPath` is `null`,
 * F-157 D3), and when it is interactive and wrote no file: the operator ended
 * it with no outcome (S-2136). A headless session that wrote no file, and a
 * file that holds `null` or no JSON, give an error. The usage is zeros; an
 * adapter that reads its CLI's usage puts it in.
 * @param {string} name
 * @param {AgentRun} run
 * @param {ChildResult} r
 * @returns {Ended}
 */
function endedOf(name, run, r) {
  const code = exitStatus(r);
  if (code !== 0) {
    const line = r.error ? r.error.message : lastLine(r.stderr);
    return { result: null, error: `${name} exited ${code}${line === undefined ? '' : `: ${line}`}`, usage: NO_USAGE };
  }
  if (run.resultPath === null) return { result: null, error: null, usage: NO_USAGE };
  /** @type {unknown} */
  let result;
  try {
    result = JSON.parse(readFileSync(run.resultPath, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT' && run.mode === 'interactive') return { result: null, error: null, usage: NO_USAGE };
    return { result: null, error: `could not read the result ${run.resultPath}: ${e.message}`, usage: NO_USAGE };
  }
  if (result === null) return { result: null, error: `the result ${run.resultPath} holds null`, usage: NO_USAGE };
  return { result, error: null, usage: NO_USAGE };
}

/**
 * A new session whose id `bl` makes: `run.onSession(id)` first, then
 * `launchSession()`. When the spawn fails (`launched: false`), the id is
 * dropped again with `run.onSession(null)` (`dropId`), so no later invocation
 * resumes a session that never started. A rejection of `launchSession` keeps
 * the id and is thrown again: `startWith` cannot tell whether the child
 * started (a process scope that cannot be stopped, an adapter's error after
 * the run), and a session that started stays resumable. When the first
 * `onSession` throws, `launch.tty` is closed and nothing launches.
 * @param {AgentRun} run
 * @param {Launch} launch
 * @param {string} id
 * @param {() => Promise<Session>} launchSession
 * @returns {Promise<Session>}
 */
export async function startWith(run, launch, id, launchSession) {
  try {
    await run.onSession(id);
  } catch (e) {
    if (launch.tty !== null) closeSync(launch.tty);
    throw e;
  }
  const session = await launchSession();
  if (!session.launched) await dropId(run, id);
  return session;
}

/**
 * Drop the id of the session `id`, which did not start: `run.onSession(null)`.
 * When that throws, the store still holds the id, and only the operator can
 * tell the next invocation not to resume it. So the error names the id, with
 * the drop's own error as its cause.
 * @param {AgentRun} run
 * @param {string} id
 */
async function dropId(run, id) {
  try {
    await run.onSession(null);
  } catch (e) {
    throw new Error(`the session ${id} did not start, and its id could not be dropped: ${e.message}`, { cause: e });
  }
}

/**
 * A new session of `name` whose id `bl` makes: a session that cannot launch
 * (`launchOf`) gives no id; else the id goes to `run.onSession` before
 * `sessionOf` launches it (`startWith`).
 * @param {string} name
 * @param {AgentRun} run
 * @param {(launch: Launch, id: string) => Promise<Session>} sessionOf  runs the session `id`
 * @returns {Promise<Ended>}
 */
export async function startSession(name, run, sessionOf) {
  const launch = launchOf(name, run);
  if ('why' in launch) return notStarted(name, launch.why);
  const id = randomUUID();
  return (await startWith(run, launch, id, async () => await sessionOf(launch, id))).ended;
}

/**
 * The session `run.session` of `name`, continued. Its id stays kept when it
 * cannot launch: the session started before.
 * @param {string} name
 * @param {AgentRun} run
 * @param {(launch: Launch, id: string) => Promise<Session>} sessionOf  runs the session `id`
 * @returns {Promise<Ended>}
 */
export async function resumeSession(name, run, sessionOf) {
  const launch = launchOf(name, run);
  if ('why' in launch) return notStarted(name, launch.why);
  return (await sessionOf(launch, /** @type {string} */ (run.session))).ended;
}
