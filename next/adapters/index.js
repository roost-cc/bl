/**
 * index.js — the Adapter interface and `ADAPTERS` (agents.md, "Adapters";
 * F-141 D3).
 *
 * Every agent CLI is reached through one interface. An adapter imports only
 * `lib/`: it gets the profile, the prompt text and the file paths as
 * arguments, never the configuration. F-141 registers `replay`; F-154 adds
 * `claude`, `local` and `codex`.
 */

import { claude } from './claude.js';
import { codex } from './codex.js';
import { local } from './local.js';
import { replay } from './replay.js';

/**
 * @typedef {object} Profile  an entry of `config/agents.yaml` (D-498)
 * @property {'claude'|'codex'|'local'|'replay'} adapter
 * @property {string} [model]
 * @property {'ask'|'auto'} [interactive_tool_approval]  who approves a tool call that the permissions
 *   of an interactive session do not allow: the operator, or the CLI's automatic review; without it,
 *   the CLI's own settings decide (S-2111)
 * @property {string[]} [args]  arguments after `bl`'s own (`profileCommand`)
 * @property {Record<string, string>} [env]  variables over `bl`'s environment
 */
/**
 * @typedef {object} Capacity
 * @property {boolean} available
 * @property {string|null} resets_at
 * @property {string|null} message
 * @property {{ name: string, remaining_percent: number, resets_at: string|null }[]} windows  the quota
 *   windows of the account (D-74); `[]` when the adapter reads none
 */
/** @typedef {{ input: number, output: number, cache_creation: number, cache_read: number }} Usage */
/**
 * @typedef {object} AgentRun
 * @property {Profile} profile
 * @property {string|null} prompt  the session's first message; `null` for none, so an interactive
 *   session waits for the operator (`bl session` with no words, S-2138)
 * @property {string} [system]  text that the adapter gives its CLI as system prompt text; only
 *   `bl session` has one (S-2138)
 * @property {'headless'|'interactive'} mode
 * @property {string|null} schemaPath  the outcome schema the result must pass; `null` for a
 *   session with no outcome schema (`bl session`, F-157 D3)
 * @property {string|null} resultPath  where the agent writes its result; `null` for a session
 *   that gives no result
 * @property {string} cwd
 * @property {string} backlogDir  the backlog root, for the agent's `BL_BACKLOG_DIR` (F-154 D4)
 * @property {string|null} [effort]  the session's effort level, or `null` for the CLI's own (F-154 A2)
 * @property {{ read: string[], write: string[] }} [dirs]  absolute directories the agent may
 *   read and write (F-154 D3)
 * @property {{ allow: string[], deny: string[] }} [permissions]  CLI-neutral tool patterns;
 *   each adapter translates them (F-154 A1)
 * @property {string} [tty]  the terminal of an interactive session, `/dev/tty` by default; a test
 *   seam (`bl session`'s, F-157 D3)
 * @property {string|null} session  the session that `resume` continues
 * @property {string} unit  the work unit's id, for the name of the session's process scope and of
 *   a headless `codex` session's event file (`codexEventsPath`, F-157 Decision A4)
 * @property {string|null} item  the id of the item that the session works on, for the agent's
 *   `BL_ITEM`; `null` for a session with no item (S-2134)
 * @property {string|null} box  the path of the box that runs the session, for the agent's `BL_BOX`;
 *   `null` for a session with no item (S-2134)
 * @property {(id: string|null) => Promise<void>} onSession  records the session id;
 *   `null` drops the id it recorded, for a session that did not launch
 */
/**
 * @typedef {object} Ended
 * @property {unknown} result  the parsed result, or `null` when there is none
 * @property {string|null} error  `null` with a result, and for a session that
 *   exits 0 with no result file to read: one with no result path, or an
 *   interactive one that wrote none (S-2136); else one line: the exit code and
 *   the last line of stderr, why the result could not be read, or why the
 *   session could not start
 * @property {Usage} usage  zeros when the adapter cannot read them
 * @property {{ tool: string, input: object }[]} [denials]  the tool calls that the CLI denied,
 *   each with a tool name and an input object; only a headless `claude` or `local` session
 *   gives them (F-157 D4)
 */
/**
 * @typedef {object} FollowedSession  a session that `follow` reads (F-157 D5)
 * @property {Profile} profile  the profile the session runs with, as in `AgentRun`
 * @property {string} id  the session id, as `state.json` keeps it
 * @property {string} cwd  the directory the session runs in (`sessionCwd`)
 * @property {string} backlogDir  the backlog root, as in `AgentRun`
 * @property {string} unit  the item's id, as in `AgentRun`
 */
/**
 * @typedef {{ kind: 'text', at: string, text: string }
 *   | { kind: 'tool', at: string, tool: string, summary: string, call?: string }
 *   | { kind: 'result', at: string, result: { call: string, tool: string, summary: string, text: string } }}
 *   FollowEvent  a message, a tool call or a tool call's result of a session (F-225 D10). `text` and
 *   `summary` are on one line (`oneLine`); a result's `text` is whole. With `results`, a `tool`
 *   event carries its call's id as `call`, and a `result` names its call by its id, tool and summary
 */
/**
 * @typedef {object} FollowOptions  how `follow` reads a session
 * @property {boolean} [fromStart]  every event, not the last `FOLLOW_LAST`
 * @property {AbortSignal} [signal]  ends the follow
 * @property {number} [intervalMs]  how often the follow reads again
 * @property {boolean} [results]  also the result of each tool call (`bl watch -v`, F-225 Decision A6)
 */
/**
 * @typedef {object} Adapter
 * @property {(profile: Profile) => string[]} faults  faults of a profile, for example a model the agent cannot take
 * @property {(profile: Profile) => Promise<Capacity>} capacity
 * @property {(run: AgentRun) => Promise<Ended>} start  a new session; it calls
 *   `run.onSession(id)` as soon as it knows the id, before the agent can change anything,
 *   and never for a session that it knows cannot launch. When the spawn fails after that,
 *   it calls `run.onSession(null)`, so no id of a session that never started is kept; a
 *   launch that rejects after the spawn keeps the id, so the session stays resumable
 * @property {(run: AgentRun) => Promise<Ended>} resume  the session `run.session`
 * @property {(denial: { tool?: unknown, input?: unknown }, groups: ReadonlySet<string>) => string|null} [suggest]
 *   the CLI-neutral pattern that would allow a denied tool call of the denial log, or `null`
 *   when the line holds no tool call that a pattern can allow; `groups` holds the two-word
 *   commands. Only the adapters that give `Ended.denials` have it (F-157 D4)
 * @property {(session: FollowedSession, opts: FollowOptions) => AsyncIterable<FollowEvent>} follow  the
 *   messages and tool calls of `session`, and with `results` their results: the last `FOLLOW_LAST`, or
 *   every one with `fromStart`, then each one that comes later, until `signal` aborts (`followJsonl`,
 *   F-157 D5). Without `results`, it gives no `result` and no `call`. An adapter with nothing to read
 *   gives nothing
 */

/** @type {Readonly<Record<string, Adapter>>} Each built adapter, by its name in a profile. */
export const ADAPTERS = Object.freeze({ claude, codex, local, replay });

/**
 * The adapter of `profile`. Every adapter that the profile schema names is
 * built (F-154 D4), so the throw is for a name that the schema refuses.
 * @param {Profile} profile
 * @returns {Adapter}
 * @throws {Error} `the <adapter> adapter is not built yet`
 */
export function adapterOf(profile) {
  const adapter = ADAPTERS[profile.adapter];
  if (!adapter) throw new Error(`the ${profile.adapter} adapter is not built yet`);
  return adapter;
}
