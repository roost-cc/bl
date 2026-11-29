/**
 * claude.js — the `claude` adapter (agents.md, "Adapters"; F-154 D5). It runs
 * Claude Code, through `launch.js` (D4) like every adapter. The `local`
 * adapter is `claude` against a local server, on the same command line.
 *
 * - `faults` gives one fault when `claude` is not on the profile's `PATH`
 *   (D-479).
 * - `capacity` reads the account's quota windows from Claude Code's usage
 *   endpoint (`claude-capacity.js`). A read that fails gives
 *   `capacity unknown: <reason>`, with capacity (D4).
 * - `start` makes the session id, gives it to `run.onSession`, and passes it
 *   as `--session-id`; `resume` passes `--resume <id>`. The prompt is the last
 *   argument, after `--` (`claudeArgs`).
 * - The result is the JSON of the result file (A3). The usage is the `usage`
 *   of the JSON that a headless session prints, and the sum over the
 *   transcript of an interactive one.
 */

import { existsSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { NO_USAGE, notOnPath, programOf, resumeSession, runSession, startSession } from './launch.js';
import { CLAUDE_CAPACITY_TIMEOUT_MS, CLAUDE_USAGE_URL, claudeWindows, readClaudeUsage } from './claude-capacity.js';
import { profileCommand } from './profile.js';
import { unknownCapacity, windowsCapacity } from './quota.js';

/** @typedef {import('./index.js').Adapter} Adapter */
/** @typedef {import('./index.js').AgentRun} AgentRun */
/** @typedef {import('./index.js').Capacity} Capacity */
/** @typedef {import('./index.js').Ended} Ended */
/** @typedef {import('./index.js').Profile} Profile */
/** @typedef {import('./index.js').Usage} Usage */
/** @typedef {import('./launch.js').Launch} Launch */

const PROGRAM = 'claude';

/**
 * Claude Code's config directory, as the CLI finds it: `CLAUDE_CONFIG_DIR`
 * when it is set and not blank, else `~/.claude`.
 * @param {NodeJS.ProcessEnv} env
 */
export function claudeConfigDir(env) {
  const dir = env.CLAUDE_CONFIG_DIR;
  return dir && dir.trim() ? dir : join(homedir(), '.claude');
}

/**
 * The transcript file of the session `id` that runs in `cwd`:
 * `<config dir>/projects/<slug of cwd>/<id>.jsonl`. The slug is Claude Code's
 * own: every character that is not a letter or a digit becomes `-`.
 * @param {NodeJS.ProcessEnv} env
 * @param {string} cwd
 * @param {string} id
 */
export function transcriptPath(env, cwd, id) {
  return join(claudeConfigDir(env), 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), `${id}.jsonl`);
}

/** The CLI-neutral tool patterns that name a Claude Code tool. */
const TOOLS = Object.freeze({
  'fs:read': 'Read',
  'fs:write': 'Write',
  'fs:edit': 'Edit',
  'fs:glob': 'Glob',
  'fs:grep': 'Grep',
  'agent:spawn': 'Agent',
  'plan:exit': 'ExitPlanMode',
});
const TOOL_NAMES = new Set(Object.values(TOOLS));

/**
 * Claude Code's rule for each CLI-neutral pattern (A1): `fs:read` is `Read`,
 * `fs:read(<arg>)` is `Read(<arg>)`, and so on; a rule that is already a tool
 * call (`Tool(…)`) or a tool name stays; any other pattern is a command,
 * `Bash(<pattern>)`.
 * @param {readonly string[]} patterns
 * @returns {string[]}
 */
export function claudeTools(patterns) {
  return patterns.map((p) => {
    if (Object.hasOwn(TOOLS, p)) return TOOLS[/** @type {keyof TOOLS} */ (p)];
    for (const [neutral, tool] of Object.entries(TOOLS)) {
      if (p.startsWith(`${neutral}(`) && p.endsWith(')')) return `${tool}(${p.slice(neutral.length + 1)}`;
    }
    if ((p.includes('(') && p.endsWith(')')) || TOOL_NAMES.has(p)) return p;
    return `Bash(${p})`;
  });
}

/**
 * The allow rules of the directories `dirs`: `Read`, `Glob` and `Grep` under
 * each read directory, and `git -C <dir>` in each read and write directory. A
 * write directory needs no read rule: `--add-dir` grants it. Claude Code's
 * absolute-path form is `//<path without its leading slash>`.
 * @param {{ read: readonly string[], write: readonly string[] }} dirs
 * @returns {string[]}
 */
export function claudeScopeRules({ read, write }) {
  const rules = [];
  for (const dir of read) {
    const anchored = `//${dir.replace(/^\/+/, '')}`;
    rules.push(`Read(${anchored}/**)`, `Glob(${anchored}/**)`, `Grep(${anchored}/**)`);
  }
  for (const dir of [...read, ...write]) rules.push(`Bash(git -C ${dir}:*)`);
  return [...new Set(rules)];
}

/**
 * The command line of a session of `run` (carried from `buildClaudeArgs`):
 * in headless mode `-p --output-format json`; `--session-id <id>` for a new
 * session, `--resume <id>` for `run.session`; `--permission-mode acceptEdits`;
 * `--model` and `--effort` when the run has them; one `--add-dir` for each
 * write directory but `cwd`; `--allowedTools` with the translated `allow` and
 * the directory rules; `--disallowedTools` with the translated `deny`; in
 * headless mode, `--settings <settings>` when it is given. The prompt goes in
 * `tail`, after the profile's `args`.
 *
 * acceptEdits approves the file writes inside the write directories without a
 * prompt. Without it, print mode denies every shell redirection (`cmd > file`),
 * even into the worktree. Writes outside the write directories stay denied.
 * @param {AgentRun} run
 * @param {{ id: string, settings?: string|null }} session  `id` is the session's id;
 *   `settings` is the JSON of `--settings`
 * @returns {{ args: string[], tail: string[] }}
 */
export function claudeArgs(run, { id, settings = null }) {
  const headless = run.mode === 'headless';
  const dirs = run.dirs ?? { read: [], write: [] };
  const { allow, deny } = run.permissions ?? { allow: [], deny: [] };
  const args = headless ? ['-p', '--output-format', 'json'] : [];
  args.push(run.session === null ? '--session-id' : '--resume', id, '--permission-mode', 'acceptEdits');
  if (run.profile.model !== undefined) args.push('--model', run.profile.model);
  if (run.effort != null) args.push('--effort', run.effort);
  for (const dir of new Set(dirs.write)) if (dir !== run.cwd) args.push('--add-dir', dir);
  const allowed = [...new Set([...claudeTools(allow), ...claudeScopeRules(dirs)])];
  if (allowed.length > 0) args.push('--allowedTools', ...allowed);
  if (deny.length > 0) args.push('--disallowedTools', ...claudeTools(deny));
  if (headless && settings !== null) args.push('--settings', settings);
  return { args, tail: ['--', run.prompt] };
}

/**
 * The `Usage` of one record's `usage` object.
 * @param {any} u
 * @returns {Usage}
 */
const usageOfRecord = (u) => ({
  input: Number(u.input_tokens) || 0,
  output: Number(u.output_tokens) || 0,
  cache_creation: Number(u.cache_creation_input_tokens) || 0,
  cache_read: Number(u.cache_read_input_tokens) || 0,
});

/**
 * The usage in the JSON that `claude -p --output-format json` prints: the
 * object's `usage`. A noisy stdout gives its last line that is an object; a
 * stream (a list of events) its last `result` event. Zeros when there is none.
 * @param {string} stdout
 * @returns {Usage}
 */
export function usageOf(stdout) {
  const text = String(stdout ?? '').trim();
  const parse = (/** @type {string} */ s) => {
    try {
      return JSON.parse(s);
    } catch {
      return undefined;
    }
  };
  let record = parse(text);
  if (record === undefined) {
    record = text
      .split('\n')
      .reverse()
      .map(parse)
      .find((o) => o !== null && typeof o === 'object');
  }
  if (Array.isArray(record)) record = record.findLast((o) => o?.type === 'result') ?? record.at(-1);
  const u = record?.usage;
  return u !== null && typeof u === 'object' ? usageOfRecord(u) : NO_USAGE;
}

/**
 * The sum of the usage in the transcript at `path` (carried from
 * `getTokens`): each record's `message.usage`, else its `usage`. Claude Code
 * writes one record for each part of a message, each with the message's
 * usage, so a message id counts once. Zeros when there is no transcript.
 * @param {string} path
 * @returns {Usage}
 */
export function transcriptUsage(path) {
  if (!existsSync(path)) return NO_USAGE;
  const total = { ...NO_USAGE };
  const seen = new Set();
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const u = record?.message?.usage ?? record?.usage;
    if (u === null || typeof u !== 'object') continue;
    const id = record?.message?.id;
    if (typeof id === 'string') {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    const usage = usageOfRecord(u);
    for (const key of /** @type {(keyof Usage)[]} */ (Object.keys(total))) total[key] += usage[key];
  }
  return total;
}

/**
 * The runner of the session `id` of `run`, with `settings` for `--settings`
 * and `env`, the adapter's own variables under the profile's (`local`). The
 * usage of a session that launched is the CLI's: from stdout in headless
 * mode, from the transcript in interactive mode.
 * @param {AgentRun} run
 * @param {{ settings?: string|null, env?: Record<string, string> }} [own]
 * @returns {(launch: Launch, id: string) => Promise<import('./launch.js').Session>}
 */
export function claudeSession(run, { settings = null, env = {} } = {}) {
  return async (launch, id) => {
    const session = await runSession(PROGRAM, run, launch, { ...claudeArgs(run, { id, settings }), env });
    if (!session.launched) return session;
    const usage =
      run.mode === 'headless'
        ? usageOf(String(session.child.stdout))
        : transcriptUsage(transcriptPath(profileCommand([], run.profile).env, run.cwd, id));
    return { ...session, ended: { ...session.ended, usage } };
  };
}

/**
 * One fault when `claude` is not on the profile's `PATH` (D-479).
 * @param {Profile} profile
 * @returns {string[]}
 */
export function claudeFaults(profile) {
  return programOf(PROGRAM, profile) === undefined ? [notOnPath(PROGRAM)] : [];
}

/**
 * The capacity of `profile`: the quota windows that the usage endpoint gives
 * for its model, read with the credentials under the config directory of the
 * profile's environment. A read that fails, or an answer with no window that
 * can be read, gives `capacity unknown: <reason>`. Never rejects.
 * @param {Profile} profile
 * @param {{ url?: string, timeoutMs?: number }} [endpoint]  the usage endpoint
 * @returns {Promise<Capacity>}
 */
export async function claudeCapacity(profile, { url = CLAUDE_USAGE_URL, timeoutMs = CLAUDE_CAPACITY_TIMEOUT_MS } = {}) {
  const credentials = join(claudeConfigDir(profileCommand([], profile).env), '.credentials.json');
  const read = await readClaudeUsage({ credentials, url, timeoutMs });
  if (!read.ok) return unknownCapacity(read.error);
  const quota = claudeWindows(read.body, profile.model ?? null);
  return 'why' in quota ? unknownCapacity(quota.why) : windowsCapacity(quota.windows);
}

/** @type {Adapter} */
export const claude = Object.freeze({
  faults: claudeFaults,
  capacity: async (/** @type {Profile} */ profile) => await claudeCapacity(profile),
  start: async (/** @type {AgentRun} */ run) => await startSession(PROGRAM, run, claudeSession(run)),
  resume: async (/** @type {AgentRun} */ run) => await resumeSession(PROGRAM, run, claudeSession(run)),
});
