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
 *   as `--session-id`; `resume` passes `--resume <id>`. The prompt, when there
 *   is one, is the last argument, after `--` (`claudeArgs`).
 * - The result is the JSON of the result file (A3). The usage is the `usage`
 *   of the JSON that a headless session prints, and the sum over the
 *   transcript of an interactive one. A headless session also gives the
 *   `permission_denials` of that JSON as `Ended.denials` (F-157 D4).
 * - `suggest` gives the CLI-neutral pattern that would allow a logged denial,
 *   for `bl allow` (`claudeSuggest`, F-157 D4).
 * - `follow` reads a session's messages and tool calls from its transcript,
 *   and with `results` each call's result, for `watch` (`claudeFollow`,
 *   F-157 D5; F-225 Decision A6).
 */

import { existsSync, readFileSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { followJsonl, oneLine } from '../lib/follow.js';
import { shellWord } from '../lib/shell-word.js';
import { NO_USAGE, notOnPath, optionalUsage, programOf, resumeSession, runSession, startSession } from './launch.js';
import { CLAUDE_CAPACITY_TIMEOUT_MS, CLAUDE_USAGE_URL, claudeWindows, readClaudeUsage } from './claude-capacity.js';
import { neutralTool, TOOL_NAME, toolRule } from './patterns.js';
import { homeOf, profileCommand } from './profile.js';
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
 * when it is set and not blank, else `.claude` in the home of `env` (`homeOf`).
 * @param {NodeJS.ProcessEnv} env
 */
export function claudeConfigDir(env) {
  const dir = env.CLAUDE_CONFIG_DIR;
  return dir && dir.trim() ? dir : join(homeOf(env), '.claude');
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

/**
 * The tool input fields a tool call's summary is taken from, in this order:
 * Bash has a description and a command, the file tools a path, the search
 * tools a pattern (and the directory they search, which says less).
 */
const SUMMARY_FIELDS = ['description', 'command', 'file_path', 'pattern', 'path'];

/**
 * The text of a `tool_result` block's `content`, whole: a text, or a list of
 * parts whose text parts give their text and every other part its type in
 * brackets, such as `[image]`, each on a line of its own (F-225 Decision A6).
 * A field that is not a text counts as none: `unknown` for a type.
 * @param {unknown} content
 */
function resultText(content) {
  if (!Array.isArray(content)) return textOf(content);
  return content
    .map((part) => (part?.type === 'text' ? textOf(part.text) : `[${textOf(part?.type) || 'unknown'}]`))
    .join('\n');
}

/**
 * `value` when it is a text, else `''`: a field of a transcript record, which another program
 * wrote, is read without a conversion that could throw.
 * @param {unknown} value
 */
const textOf = (value) => (typeof value === 'string' ? value : '');

/**
 * A reader of a transcript (carried from `claudeTranscriptEvents` in
 * `src/agents/claude.js`; F-157 D5): a function that gives the events one
 * transcript record holds. A text block of an assistant message is a `text`
 * event, a `tool_use` block a `tool` event, each on one line (`oneLine`).
 * Thinking blocks, a subagent's records (`isSidechain`) and every other record
 * type hold none. `at` is the record's `timestamp`.
 *
 * With `results` (F-225 D10, Decisions A6 and A12), each `tool` event carries
 * its call's id as `call`, and each `tool_result` block of a user record is a
 * `result` event with the whole text of the result (`resultText`) and the id,
 * tool and summary of its call. The reader keeps the tool and summary of each
 * call by its id, so each stream gets a reader of its own. A result whose call
 * it did not see, or whose id is empty, has an empty tool and summary. Without `results`, tool
 * results hold none. A call id that is not a text is empty, and an empty
 * `timestamp` counts as none, so the follow gives the time it read the record.
 * @param {{ results?: boolean }} [opts]
 * @returns {(record: any) => object[]}
 */
export function claudeTranscriptEvents({ results = false } = {}) {
  /** @type {Map<string, { tool: string, summary: string }>} each call's tool and summary, by the call's id */
  const calls = new Map();
  return (record) => {
    if (record?.isSidechain === true) return [];
    const content = record?.message?.content;
    if (!Array.isArray(content)) return [];
    const at = textOf(record.timestamp) || undefined;
    const events = [];
    if (record.type === 'user' && results) {
      for (const block of content) {
        if (block?.type !== 'tool_result') continue;
        const call = textOf(block.tool_use_id);
        const { tool, summary } = (call !== '' && calls.get(call)) || { tool: '', summary: '' };
        events.push({ kind: 'result', at, result: { call, tool, summary, text: resultText(block.content) } });
      }
    }
    if (record.type !== 'assistant') return events;
    for (const block of content) {
      if (block?.type === 'text' && oneLine(block.text)) {
        events.push({ kind: 'text', at, text: oneLine(block.text) });
      } else if (block?.type === 'tool_use') {
        const input = block.input && typeof block.input === 'object' ? block.input : {};
        const field = SUMMARY_FIELDS.find((k) => oneLine(input[k]));
        const tool = { tool: oneLine(block.name), summary: field ? oneLine(input[field]) : '' };
        if (!results) {
          events.push({ kind: 'tool', at, ...tool });
          continue;
        }
        const call = textOf(block.id);
        if (call !== '') calls.set(call, tool);
        events.push({ kind: 'tool', at, ...tool, call });
      }
    }
    return events;
  };
}

/**
 * The messages and tool calls of the session `id`, from its transcript
 * (`transcriptPath` under the profile's environment and `cwd`), and with
 * `results` the result of each call (`claudeTranscriptEvents`). `local`
 * follows its sessions with it too.
 * @param {import('./index.js').FollowedSession} session
 * @param {import('./index.js').FollowOptions} opts
 */
export function claudeFollow({ profile, id, cwd }, { results, ...opts }) {
  const path = transcriptPath(profileCommand([], profile).env, cwd, id);
  return followJsonl(path, claudeTranscriptEvents({ results }), opts);
}

/**
 * Claude Code's rule for each CLI-neutral pattern (A1): the tool rule of a
 * pattern that names a tool (`toolRule`), else `Bash(<pattern>)`, a command.
 * @param {readonly string[]} patterns
 * @returns {string[]}
 */
export function claudeTools(patterns) {
  return patterns.map((p) => toolRule(p) ?? `Bash(${p})`);
}

/** The tool of a logged denial whose `tool_name` is missing or not a string (S-1697, as `formatDenial` does). */
const UNKNOWN_TOOL = 'unknown';

/** Whether `input` is an input object: an object that is not `null` and not an array. */
const isInput = (/** @type {unknown} */ input) => input !== null && typeof input === 'object' && !Array.isArray(input);

/**
 * The denied tool call `denial` when a pattern can allow it: a tool name
 * (`TOOL_NAME`) that is not `UNKNOWN_TOOL`, and an input object. Else `null`.
 * `claudeSuggest` checks each line of the denial log with it (F-157 D4).
 * @param {{ tool?: unknown, input?: unknown }} denial
 * @returns {{ tool: string, input: Record<string, unknown> }|null}
 */
function toolCall({ tool, input }) {
  if (typeof tool !== 'string' || tool === UNKNOWN_TOOL || !TOOL_NAME.test(tool)) return null;
  if (!isInput(input)) return null;
  return { tool, input: /** @type {Record<string, unknown>} */ (input) };
}

/**
 * The pattern that would allow the denied tool call `denial` (F-157 D4;
 * carried from `suggestPermission` in `src/agents/claude.js`), or `null` when
 * the call holds nothing a pattern can allow (`toolCall`):
 *
 *   - a file tool (one whose pattern is `fs:…`) gives `<Tool>(//<dir>/**)` for
 *     the directory of its absolute path. A path that is missing, relative, or
 *     in `/` itself gives `null`. Never the blanket `fs:read`, which would
 *     widen the agent's reach far past the one directory it needed;
 *   - another tool of `TOOLS` gives its pattern (`Agent` is `agent:spawn`);
 *     any other tool `<Tool>(*)`;
 *   - a command `VAR=val cmd` gives `env:*`: print mode denies the bare form
 *     even with a rule for it, and the Bash guard tells the agent to use `env`;
 *   - a command `cd …` gives `cd:*`;
 *   - a command whose first two words are in `groups` gives `<a> <b>:*`. Any
 *     run of whitespace parts two words, and the ends are trimmed;
 *   - any other command gives `<first word>:*`; an empty command gives `null`.
 * @param {{ tool?: unknown, input?: unknown }} denial
 * @param {ReadonlySet<string>} groups  the two-word commands (`twoWordGroups`)
 * @returns {string|null}
 */
export function claudeSuggest(denial, groups) {
  const call = toolCall(denial);
  if (call === null) return null;
  const { tool, input } = call;
  const neutral = neutralTool(tool);
  if (neutral?.startsWith('fs:')) {
    const path = input.file_path ?? input.path;
    if (typeof path !== 'string' || !path.startsWith('/')) return null;
    const dir = dirname(resolve(path)).replace(/^\/+/, '');
    return dir === '' ? null : `${tool}(//${dir}/**)`;
  }
  if (tool !== 'Bash') return neutral ?? `${tool}(*)`;
  if (typeof input.command !== 'string') return null;
  // Any run of whitespace parts two words, so `git  push`, `git\tpush` and ` git push` are one command.
  const words = input.command.trim().split(/\s+/);
  if (words[0] === '') return null;
  if (words.length > 1 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) return 'env:*';
  if (words[0] === 'cd') return 'cd:*';
  const twoWords = words.slice(0, 2).join(' ');
  if (words.length > 1 && groups.has(twoWords)) return `${twoWords}:*`;
  return `${words[0]}:*`;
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

/** The Bash guard hook (D7). No layer imports `hooks/`: an adapter names the script by its path. */
const GUARD_SCRIPT = new URL('../hooks/bash-guard.js', import.meta.url);

/**
 * The settings of a headless session (D7, Decision A5): a `PreToolUse` hook
 * for `Bash` that runs the Bash guard. Claude Code reads them from
 * `--settings`, so nothing is written under `~/.claude/`.
 */
export const GUARD_SETTINGS = JSON.stringify({
  hooks: {
    PreToolUse: [
      {
        matcher: 'Bash',
        hooks: [{ type: 'command', command: `node ${shellWord(fileURLToPath(GUARD_SCRIPT))}` }],
      },
    ],
  },
});

/** Claude Code's permission mode for each `interactive_tool_approval` of a profile (S-2111). */
const APPROVAL_MODES = Object.freeze({ ask: 'manual', auto: 'auto' });

/**
 * The command line of a session of `run` (carried from `buildClaudeArgs`):
 * in headless mode `-p --output-format json`; `--session-id <id>` for a new
 * session, `--resume <id>` for `run.session`; `--permission-mode`, see below;
 * `--model` and `--effort` when the run has them; one `--add-dir` for each
 * write directory but `cwd`; `--allowedTools` with the translated `allow` and
 * the directory rules; `--disallowedTools` with the translated `deny`; in
 * headless mode, `--settings` with `GUARD_SETTINGS`. `run.system`
 * (`--append-system-prompt`) and the prompt, when the run has them, go in
 * `tail`, after the profile's `args`, so the profile cannot replace them.
 *
 * A headless session gets the mode acceptEdits, whatever the profile says. It
 * approves the file writes inside the write directories without a prompt.
 * Without it, print mode denies every shell redirection (`cmd > file`), even
 * into the worktree (S-642). Writes outside the write directories stay denied.
 * An interactive session gets the mode of the profile's
 * `interactive_tool_approval` (`APPROVAL_MODES`). Without one it gets no flag,
 * so Claude Code uses the user's own settings.
 * @param {AgentRun} run
 * @param {{ id: string }} session  `id` is the session's id
 * @returns {{ args: string[], tail: string[] }}
 */
export function claudeArgs(run, { id }) {
  const headless = run.mode === 'headless';
  const dirs = run.dirs ?? { read: [], write: [] };
  const { allow, deny } = run.permissions ?? { allow: [], deny: [] };
  const args = headless ? ['-p', '--output-format', 'json'] : [];
  args.push(run.session === null ? '--session-id' : '--resume', id);
  const approval = run.profile.interactive_tool_approval;
  if (headless) args.push('--permission-mode', 'acceptEdits');
  else if (approval !== undefined) args.push('--permission-mode', APPROVAL_MODES[approval]);
  if (run.profile.model !== undefined) args.push('--model', run.profile.model);
  if (run.effort != null) args.push('--effort', run.effort);
  for (const dir of new Set(dirs.write)) if (dir !== run.cwd) args.push('--add-dir', dir);
  const allowed = [...new Set([...claudeTools(allow), ...claudeScopeRules(dirs)])];
  if (allowed.length > 0) args.push('--allowedTools', ...allowed);
  if (deny.length > 0) args.push('--disallowedTools', ...claudeTools(deny));
  if (headless) args.push('--settings', GUARD_SETTINGS);
  const tail = run.system === undefined ? [] : ['--append-system-prompt', run.system];
  if (run.prompt !== null) tail.push('--', run.prompt);
  return { args, tail };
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
 * The result object in the JSON that `claude -p --output-format json` prints.
 * A noisy stdout gives its last line that is an object; a stream (a list of
 * events) its last `result` event. `usageOf` and `denialsOf` read it.
 * @param {string} stdout
 * @returns {any}  `undefined` or `null` when there is none
 */
function resultObject(stdout) {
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
  return record;
}

/**
 * The usage in the JSON that `claude -p --output-format json` prints: the
 * result object's `usage` (`resultObject`). Zeros when there is none.
 * @param {string} stdout
 * @returns {Usage}
 */
export function usageOf(stdout) {
  const u = resultObject(stdout)?.usage;
  return u !== null && typeof u === 'object' ? usageOfRecord(u) : NO_USAGE;
}

/**
 * The denied tool calls in the JSON that `claude -p --output-format json`
 * prints: each `permission_denials` entry of the result object
 * (`resultObject`) as `{ tool, input }`, from its `tool_name` and `tool_input`
 * (F-157 D4). Every entry is a denial and is kept (S-1697): a `tool_name`
 * that is missing or not a string gives `tool: 'unknown'`, and a `tool_input`
 * that is not an input object gives `input: {}`. `claudeSuggest` gives no
 * pattern for such a line (`toolCall`). `[]` when there is none.
 * @param {string} stdout
 * @returns {{ tool: string, input: object }[]}
 */
export function denialsOf(stdout) {
  const denials = resultObject(stdout)?.permission_denials;
  if (!Array.isArray(denials)) return [];
  return denials.map((d) => ({
    tool: typeof d?.tool_name === 'string' ? d.tool_name : UNKNOWN_TOOL,
    input: isInput(d?.tool_input) ? d.tool_input : {},
  }));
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
 * The runner of the session `id` of `run`, with `env`, the adapter's own
 * variables under the profile's (`local`). The usage of a session that
 * launched is the CLI's: from stdout in headless mode, from the transcript in
 * interactive mode. A transcript that cannot be read gives zeros
 * (`optionalUsage`), and the result stays.
 * @param {AgentRun} run
 * @param {{ env?: Record<string, string> }} [own]
 * @returns {(launch: Launch, id: string) => Promise<import('./launch.js').Session>}
 */
export function claudeSession(run, { env = {} } = {}) {
  return async (launch, id) => {
    const session = await runSession(PROGRAM, run, launch, { ...claudeArgs(run, { id }), env });
    if (!session.launched) return session;
    if (run.mode === 'headless') {
      const stdout = String(session.child.stdout);
      const usage = optionalUsage(PROGRAM, () => usageOf(stdout));
      return { ...session, ended: { ...session.ended, usage, denials: denialsOf(stdout) } };
    }
    const transcript = transcriptPath(profileCommand([], run.profile).env, run.cwd, id);
    const usage = optionalUsage(PROGRAM, () => transcriptUsage(transcript));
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
  suggest: claudeSuggest,
  follow: claudeFollow,
});
