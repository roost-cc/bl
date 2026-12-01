/**
 * local.js — the `local` adapter (agents.md, "Adapters"; F-154 D5): Claude
 * Code against a local model server that speaks the Anthropic Messages API
 * (llama-server).
 *
 * - The server comes from the profile's `env`: `ANTHROPIC_BASE_URL` and
 *   `ANTHROPIC_AUTH_TOKEN`. `faults` gives one fault for each of them that the
 *   profile's `env` does not set, one for a missing `model` (the server's
 *   alias), and `claude`'s fault when `claude` is not on the `PATH` (D-479).
 * - A session is a `claude` session (`claudeSession`): the same command line
 *   usage, denials, `suggest` and `follow`, with the adapter's own variables under the
 *   profile's `env`.
 *   `ANTHROPIC_API_KEY` is empty, so the operator's real key never reaches the
 *   local server, and `ANTHROPIC_SMALL_FAST_MODEL` is the model, so Claude
 *   Code's side requests go to the server's model too.
 * - `capacity` asks `<ANTHROPIC_BASE_URL>/health` (carried from
 *   `src/agents/local-capacity.js`). llama-server answers 200 once the model
 *   is loaded, 503 while it loads.
 */

import { claudeFaults, claudeFollow, claudeSession, claudeSuggest } from './claude.js';
import { resumeSession, startSession } from './launch.js';
import { unknownCapacity, windowsCapacity } from './quota.js';

/** @typedef {import('./index.js').Adapter} Adapter */
/** @typedef {import('./index.js').AgentRun} AgentRun */
/** @typedef {import('./index.js').Capacity} Capacity */
/** @typedef {import('./index.js').Profile} Profile */

const PROGRAM = 'claude';

/** The variables of the profile's `env` that name the server. */
const SERVER_KEYS = Object.freeze(['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN']);

/** How long the health request may take before it is abandoned. */
export const LOCAL_CAPACITY_TIMEOUT_MS = 2_000;

/**
 * The health URL of the server at `url`: `<url>/health`.
 * @param {string} url
 */
export function healthUrl(url) {
  return `${String(url).replace(/\/+$/, '')}/health`;
}

/**
 * GET `<url>/health` within `timeoutMs`. Any HTTP answer is `{ ok: true,
 * status }`; no answer is `{ ok: false, code, error }`, where `code` is
 * `ECONNREFUSED` when nothing listens on the port, `TIMEOUT` when the
 * deadline passed, else the error's own code. Never rejects.
 * @param {{ url: string, timeoutMs?: number }} opts
 * @returns {Promise<{ ok: true, status: number } | { ok: false, code: string|null, error: string }>}
 */
export async function probeLocalServer({ url, timeoutMs = LOCAL_CAPACITY_TIMEOUT_MS }) {
  try {
    const res = await fetch(healthUrl(url), { signal: AbortSignal.timeout(timeoutMs) });
    // Drop the body so the connection closes now.
    await res.body?.cancel();
    return { ok: true, status: res.status };
  } catch (error) {
    if (error?.name === 'TimeoutError') {
      return { ok: false, code: 'TIMEOUT', error: `no answer within ${timeoutMs / 1000}s` };
    }
    const cause = error?.cause;
    return { ok: false, code: cause?.code ?? null, error: cause?.message ?? error?.message ?? String(error) };
  }
}

/**
 * The faults of a `local` profile: one for a missing `model`, one for each
 * server variable that its `env` does not set, and `claude`'s.
 * @param {Profile} profile
 * @returns {string[]}
 */
function faults(profile) {
  const found = [];
  if (!profile.model) found.push("a local profile needs a model: the server's alias (llama-server --alias)");
  for (const key of SERVER_KEYS) {
    if (!profile.env?.[key]) found.push(`a local profile needs ${key} in its env`);
  }
  return [...found, ...claudeFaults(profile)];
}

/**
 * The capacity of the server of `profile`: a 200 from its `/health` is
 * available; a refused connection is not, because nothing listens and `bl`
 * does not start the server; any other answer, a timeout or another failure
 * is `capacity unknown: …`. Never rejects.
 * @param {Profile} profile
 * @param {{ timeoutMs?: number }} [opts]
 * @returns {Promise<Capacity>}
 */
export async function localCapacity(profile, { timeoutMs = LOCAL_CAPACITY_TIMEOUT_MS } = {}) {
  const url = String(profile.env?.ANTHROPIC_BASE_URL);
  const out = await probeLocalServer({ url, timeoutMs });
  if (out.ok) {
    return out.status === 200 ? windowsCapacity([]) : unknownCapacity(`${healthUrl(url)} answered HTTP ${out.status}`);
  }
  if (out.code === 'ECONNREFUSED') {
    return { available: false, resets_at: null, message: `local server not running at ${url}`, windows: [] };
  }
  return unknownCapacity(`${healthUrl(url)}: ${out.error}`);
}

/**
 * The runner of a `local` session of `run`: `claude`'s, with the adapter's
 * own variables.
 * @param {AgentRun} run
 */
const localSession = (run) =>
  claudeSession(run, {
    env: { ANTHROPIC_API_KEY: '', ANTHROPIC_SMALL_FAST_MODEL: String(run.profile.model) },
  });

/** @type {Adapter} */
export const local = Object.freeze({
  faults,
  capacity: async (/** @type {Profile} */ profile) => await localCapacity(profile),
  start: async (/** @type {AgentRun} */ run) => await startSession(PROGRAM, run, localSession(run)),
  resume: async (/** @type {AgentRun} */ run) => await resumeSession(PROGRAM, run, localSession(run)),
  suggest: claudeSuggest,
  follow: claudeFollow,
});
