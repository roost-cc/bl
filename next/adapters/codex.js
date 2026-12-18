/**
 * codex.js — the `codex` adapter (agents.md, "Adapters"; F-154 D6). It runs
 * the Codex CLI through `launch.js` (D4), like every adapter.
 *
 * - `faults` gives one fault when `codex` is not on the profile's `PATH`
 *   (D-479).
 * - `capacity` reads the account's quota windows over `codex app-server`
 *   (`codex-capacity.js`). A read that fails gives `capacity unknown: …` (D4).
 * - Codex makes the session id (its thread id). A headless session writes its
 *   `--json` event stream to the item's event file (`codexEventsPath`), and
 *   `start` follows the file (`lib/follow.js`) to give the id of the
 *   `thread.started` event to `run.onSession` while the session runs. An
 *   interactive session gives no id, so the box keeps no session (D-417).
 * - `resume` passes `resume <id>`.
 * - Codex has no deny form, so `deny` does not reach it. The `allow` patterns
 *   that are commands become approved prefix rules in
 *   `<CODEX_HOME or ~/.codex>/rules/default.rules`, which `bl` only adds to
 *   (A1).
 * - The result is the JSON of the result file (A3). The usage is the sum of
 *   the `turn.completed` usage in the events of a headless session, and zeros
 *   for an interactive one.
 * - `follow` reads a headless session's messages and tool calls from the
 *   item's event file, and with `results` each command's output, for `watch`
 *   (`codexFollow`, F-157 D5, Decision A4; F-225 Decision A6).
 */

import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { basename, dirname, join, resolve } from 'path';
import { git } from '../lib/child.js';
import { followJsonl, oneLine } from '../lib/follow.js';
import { withFileLock } from '../lib/lock-wait.js';
import { isWithin } from '../lib/real-path.js';
import { itemStagingName, STAGING_DIR } from '../lib/staging.js';
import { warn } from '../lib/stderr.js';
import { CODEX_CAPACITY_TIMEOUT_MS, codexWindows, readCodexRateLimits } from './codex-capacity.js';
import {
  NO_USAGE,
  launchOf,
  notOnPath,
  notStarted,
  optionalUsage,
  programOf,
  resumeSession,
  runSession,
} from './launch.js';
import { commandOf } from './patterns.js';
import { homeOf, profileCommand } from './profile.js';
import { unknownCapacity, windowsCapacity } from './quota.js';

/** @typedef {import('./index.js').Adapter} Adapter */
/** @typedef {import('./index.js').AgentRun} AgentRun */
/** @typedef {import('./index.js').Capacity} Capacity */
/** @typedef {import('./index.js').Ended} Ended */
/** @typedef {import('./index.js').Profile} Profile */
/** @typedef {import('./index.js').Usage} Usage */
/** @typedef {import('./launch.js').Launch} Launch */
/** @typedef {import('./launch.js').Session} Session */

const PROGRAM = 'codex';

/**
 * The file that a headless session of the item `unit` writes its event stream
 * to: `<backlog>/.bl/tmp/agent-<item id>.events.jsonl`, outside the session
 * directory, so it stays after bl removes that directory (F-157 Decision A4).
 * Each session of the item appends to it, so a session's events stay until a
 * follow reads them, and bl never removes it. A session's events start at
 * its `thread.started` record (`codexStreamEvents`).
 * @param {{ backlogDir: string, unit: string }} session  an `AgentRun` or a `FollowedSession`
 */
export const codexEventsPath = ({ backlogDir, unit }) =>
  join(backlogDir, STAGING_DIR, `${itemStagingName('agent', unit)}.events.jsonl`);

/**
 * The git common directory of each write directory that is a git worktree
 * (it holds a `.git`), when it lies outside every write directory (carried
 * from `resolveCodexWritableGitRoots`). A linked worktree's git files are in
 * the main checkout's `.git`, so codex's sandbox must let the session write
 * there for a `git commit`. A worktree's own git directory is inside its
 * common directory, so the common directory covers it. Git's repository
 * variables in `bl`'s environment do not reach the probe (`git()` drops them).
 * @param {readonly string[]} write
 * @returns {string[]}
 */
export function codexGitDirs(write) {
  /** @type {string[]} */
  const found = [];
  for (const dir of write) {
    if (!existsSync(join(dir, '.git'))) continue;
    const r = git(dir, ['rev-parse', '--git-common-dir']);
    const out = String(r.stdout ?? '').trim();
    if (r.error || r.status !== 0 || !out) continue;
    const common = resolve(dir, out);
    if (!statSync(common, { throwIfNoEntry: false })?.isDirectory()) continue;
    if ([...write, ...found].some((root) => isWithin(root, common))) continue;
    found.push(common);
  }
  return found;
}

/** The sandbox that lets a session write in its write directories only. */
const SANDBOX = Object.freeze(['--sandbox', 'workspace-write']);

/**
 * The sandbox and approval flags for each `interactive_tool_approval` of a profile (S-2111).
 * `--approve-for-me` uses the workspace-write sandbox itself, and codex refuses it beside
 * `--sandbox` or `--ask-for-approval`.
 */
const APPROVAL_FLAGS = Object.freeze({
  ask: [...SANDBOX, '--ask-for-approval', 'on-request'],
  auto: ['--approve-for-me'],
});

/**
 * The sandbox and approval options of a headless session (S-2144). A headless session has no
 * human to ask, so `bl` sets codex's `approval_policy` to `never`: codex runs each command in the
 * sandbox and gives a failure back to the model. Without the option, `codex exec` uses
 * `on-request` since codex-cli 0.178.0. It then saves that value in the thread, and each session,
 * new or resumed, warns that it rejects every approval request. `codex exec` has no flag for
 * `approval_policy`, so it goes as `-c`, whose value codex reads as TOML.
 */
const HEADLESS_FLAGS = Object.freeze([...SANDBOX, '-c', 'approval_policy="never"']);

/**
 * The command line of a session of `run` (carried from `buildCodexArgs`):
 * `-C <cwd>`; `-m <model>` and `-c model_reasoning_effort=<level>` when the
 * run has them; one `--add-dir` for each write directory but `cwd` and for
 * each git common directory that `codexGitDirs` gives; `--sandbox
 * workspace-write`. Headless, `exec` comes first, because codex takes only
 * `-c` from before the subcommand, and `--skip-git-repo-check --json` follow
 * the options. A headless session keeps `--sandbox workspace-write`, whatever
 * the profile says, and `-c approval_policy="never"` follows it
 * (`HEADLESS_FLAGS`): it has no human to ask. Interactive, the flags of the profile's
 * `interactive_tool_approval` (`APPROVAL_FLAGS`) replace `--sandbox
 * workspace-write`; without one, codex's own settings decide when it asks. An
 * interactive resume starts with `resume`. The session id (with `resume` when
 * headless) and the prompt go in `tail`, after the profile's `args`. So does
 * the `run.system` of an interactive session, as `-c developer_instructions=…`.
 * @param {AgentRun} run
 * @returns {{ args: string[], tail: string[] }}
 */
export function codexArgs(run) {
  const headless = run.mode === 'headless';
  const write = [...new Set(run.dirs?.write ?? [])];
  const options = ['-C', run.cwd];
  if (run.profile.model !== undefined) options.push('-m', run.profile.model);
  if (run.effort != null) options.push('-c', `model_reasoning_effort=${run.effort}`);
  for (const dir of write) if (dir !== run.cwd) options.push('--add-dir', dir);
  for (const dir of codexGitDirs(write)) options.push('--add-dir', dir);
  const approval = run.profile.interactive_tool_approval;
  if (headless) options.push(...HEADLESS_FLAGS);
  else options.push(...(approval === undefined ? SANDBOX : APPROVAL_FLAGS[approval]));
  const id = run.session === null ? [] : [run.session];
  if (headless) {
    return {
      args: ['exec', ...options, '--skip-git-repo-check', '--json'],
      tail: [...(id.length > 0 ? ['resume', ...id] : []), run.prompt],
    };
  }
  // codex reads the value of `-c` as TOML, and a JSON string is a TOML string.
  const tail = run.system === undefined ? [] : ['-c', `developer_instructions=${JSON.stringify(run.system)}`];
  tail.push(...id);
  if (run.prompt !== null) tail.push(run.prompt);
  return { args: id.length > 0 ? ['resume', ...options] : options, tail };
}

/** The characters that make a command more than a plain prefix of words. */
const SHELL_CHARS = /[*?[\]{}<>|;&$`\\\n()]/;

/**
 * The approved command prefixes of the `allow` patterns (carried from
 * `translateCodexPermissions`): each pattern that is a command (`commandOf`)
 * gives its words, without a trailing `:*`. A command with shell characters
 * left, or one that starts with a variable assignment (`VAR=val cmd`), gives
 * none: a prefix rule matches words, not a shell line. Each prefix comes once.
 * @param {readonly string[]} allow
 * @returns {string[][]}
 */
export function codexPrefixes(allow) {
  const prefixes = new Map();
  for (const pattern of allow) {
    const command = commandOf(pattern);
    if (command === null) continue;
    const leader = command.replace(/:\*$/, '').trim();
    if (!leader || SHELL_CHARS.test(leader) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(leader)) continue;
    const words = leader.split(/\s+/);
    prefixes.set(JSON.stringify(words), words);
  }
  return [...prefixes.values()];
}

/**
 * Codex's rules file under the profile's environment:
 * `<CODEX_HOME or ~/.codex>/rules/default.rules`, where `~` is the home of
 * `env` (`homeOf`).
 * @param {NodeJS.ProcessEnv} env
 */
export function codexRulesPath(env) {
  return join(env.CODEX_HOME || join(homeOf(env), '.codex'), 'rules', 'default.rules');
}

/**
 * The prefix of each `prefix_rule(pattern=[…], decision="allow")` line in
 * `text`. A line that cannot be read is left out, and stays in the file.
 * @param {string} text
 * @returns {string[][]}
 */
export function parseCodexPrefixRules(text) {
  const prefixes = [];
  for (const match of text.matchAll(/^prefix_rule\(pattern=(\[[^\n]*?\]),\s*decision="allow"\)\s*$/gm)) {
    try {
      const parsed = JSON.parse(match[1]);
      if (Array.isArray(parsed)) prefixes.push(parsed.map(String));
    } catch {
      // Not readable: it stays in the file as it is.
    }
  }
  return prefixes;
}

/**
 * `text` with a `prefix_rule(…, decision="allow")` line added for each of
 * `prefixes` that it does not hold yet (carried from
 * `mergeCodexApprovedCommandPrefixes`). The lines already there stay.
 * @param {string} text
 * @param {readonly string[][]} prefixes
 * @returns {{ text: string, added: number }}
 */
export function mergeCodexPrefixRules(text, prefixes) {
  const seen = new Set(parseCodexPrefixRules(text).map((p) => JSON.stringify(p)));
  const lines = [];
  for (const prefix of prefixes) {
    const key = JSON.stringify(prefix);
    if (seen.has(key)) continue;
    seen.add(key);
    lines.push(`prefix_rule(pattern=${key}, decision="allow")`);
  }
  if (lines.length === 0) return { text, added: 0 };
  const separator = text && !text.endsWith('\n') ? '\n' : '';
  return { text: `${text}${separator}${lines.join('\n')}\n`, added: lines.length };
}

/**
 * Add the prefixes of `run.permissions.allow` to codex's rules file (carried
 * from `ensureCodexApprovedCommandPrefixes`). Codex has no flag for them, so
 * this is the one write outside the session's directories; it grants command
 * approvals, never directory access. Sessions of several `bl` processes share
 * the file, and a symlink or a symlinked directory can give one file several
 * paths. So the read and the write happen under a lock beside the file that
 * the path resolves to (`<file>.lock`), and the new text replaces that file
 * atomically (`replaceFile`). A file that cannot be written gives one line on
 * stderr, keeps its old text, and the session runs without the new rules.
 * @param {AgentRun} run
 */
export async function addPrefixRules(run) {
  const prefixes = codexPrefixes(run.permissions?.allow ?? []);
  if (prefixes.length === 0) return;
  const path = codexRulesPath(profileCommand([], run.profile).env);
  try {
    mkdirSync(dirname(path), { recursive: true });
    const target = resolvedFile(path);
    await withFileLock(`${target}.lock`, 'codex prefix rules', () => {
      const merged = mergeCodexPrefixRules(existsSync(target) ? readFileSync(target, 'utf8') : '', prefixes);
      if (merged.added > 0) replaceFile(target, merged.text);
    });
  } catch (e) {
    process.stderr.write(`could not add codex's approved command prefixes to ${path}: ${e.message}\n`);
  }
}

/**
 * The file that `path` resolves to: through a symlink to the file, and
 * through symlinked directories when the file does not exist yet. A
 * dangling symlink stays `path`.
 * @param {string} path  a path whose directory exists
 */
function resolvedFile(path) {
  return existsSync(path) ? realpathSync(path) : join(realpathSync(dirname(path)), basename(path));
}

/**
 * Replace the file `target` (no symlink: `resolvedFile`) with `text` in one
 * rename: the text goes to a staging file beside it, with its mode, and the
 * staging file is renamed over it. A write that fails removes the staging
 * file, and the file keeps its old text. Not `atomicWriteFile`, which stages
 * in the backlog's `.bl/tmp/`: codex's home may be on another filesystem,
 * where a rename fails.
 * @param {string} target
 * @param {string} text
 */
function replaceFile(target, text) {
  const mode = statSync(target, { throwIfNoEntry: false })?.mode;
  const staging = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(staging, text, mode === undefined ? {} : { mode: mode & 0o7777 });
    renameSync(staging, target);
  } catch (e) {
    rmSync(staging, { force: true });
    throw e;
  }
}

/** The token count fields of a codex usage. */
const TOKEN_FIELDS = ['input_tokens', 'output_tokens', 'cached_input_tokens', 'cache_read_input_tokens'];

/**
 * True when `usage` is an object (not an array) with at least one token count
 * that is a finite number; a count of 0 is a count.
 * @param {unknown} usage
 */
const isTokenUsage = (usage) =>
  usage !== null &&
  typeof usage === 'object' &&
  !Array.isArray(usage) &&
  TOKEN_FIELDS.some((f) => Number.isFinite(/** @type {Record<string, unknown>} */ (usage)[f]));

/**
 * The usage of a `codex exec --json` event stream (carried from
 * `parseCodexJsonEvents`): the sum of the `usage` of each `turn.completed`
 * event, which is the first of the event's own `usage` and that of its
 * `turn`, `payload` or `item` that holds a token count (`isTokenUsage`), so
 * an empty or malformed `usage` gives way to a nested one. Codex's
 * `input_tokens` holds the cached part too (`cached_input_tokens`, or
 * `cache_read_input_tokens`); `input` here is the part that was not cached,
 * as for `claude`. A line that is not JSON is left out.
 * @param {string} text
 * @returns {Usage}
 */
export function codexUsage(text) {
  const total = { ...NO_USAGE };
  for (const line of text.split('\n')) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event?.type !== 'turn.completed') continue;
    const u = [event.usage, event.turn?.usage, event.payload?.usage, event.item?.usage].find(isTokenUsage);
    if (u === undefined) continue;
    const cached = Number(u.cached_input_tokens ?? u.cache_read_input_tokens) || 0;
    total.input += Math.max(0, (Number(u.input_tokens) || 0) - cached);
    total.output += Number(u.output_tokens) || 0;
    total.cache_read += cached;
  }
  return total;
}

/**
 * The thread id of a `thread.started` record, as a list of one, for
 * `followJsonl`; else none.
 * @param {any} record
 * @returns {{ id: string }[]}
 */
const threadStarted = (record) =>
  record?.type === 'thread.started' && typeof record.thread_id === 'string' && record.thread_id
    ? [{ id: record.thread_id }]
    : [];

/**
 * Follow the event stream at `path` from the byte offset `from`, where this
 * session's events start, until its first `thread.started` event, and give
 * that event's thread id to `run.onSession`; or until `signal` aborts. A
 * follow that fails (the file cannot be read) gives one line on stderr, and
 * the session keeps no id; it does not fail the session.
 * @param {string} path
 * @param {number} from
 * @param {AgentRun} run
 * @param {AbortSignal} signal
 */
async function recordThread(path, from, run, signal) {
  /** @type {string|undefined} */
  let id;
  try {
    for await (const event of followJsonl(path, threadStarted, { fromStart: true, signal, from })) {
      id = /** @type {{ id: string }} */ (event).id;
      break;
    }
  } catch (e) {
    warn(`could not follow the codex events ${path}, so the session keeps no id: ${e.message}`);
  }
  if (id !== undefined) await run.onSession(id);
}

/**
 * A `codex exec --json` item as a `tool` event (carried from `codexToolEvent`
 * in `src/agents/codex.js`), or `null` for an item that is no tool call.
 * @param {any} item
 * @returns {{ kind: 'tool', tool: string, summary: string }|null}
 */
function codexToolEvent(item) {
  const tool = (/** @type {unknown} */ name, /** @type {unknown} */ summary) => ({
    kind: /** @type {const} */ ('tool'),
    tool: oneLine(name),
    summary: oneLine(summary),
  });
  switch (item.type) {
    case 'command_execution':
      return tool('exec_command', item.command);
    case 'file_change':
      return tool(
        'apply_patch',
        (Array.isArray(item.changes) ? item.changes : [])
          .map((/** @type {any} */ c) => c?.path)
          .filter(Boolean)
          .join(' '),
      );
    case 'mcp_tool_call':
      return tool([item.server, item.tool].filter(Boolean).join('.'), '');
    case 'web_search':
      return tool('web_search', item.query);
    default:
      return null;
  }
}

/**
 * A reader of the `codex exec --json` event stream (carried from
 * `codexStreamEvents` in `src/agents/codex.js`; F-157 D5): a function that
 * gives the events one stream record holds. A completed `agent_message` item
 * is a `text` event, on one line (`oneLine`); a command, a file change, an MCP
 * tool call or a web search is a `tool` event when it starts, or when it
 * completes if its start was not seen. Reasoning items (thinking), command
 * output without `results` and every other record hold none. It keeps the tool and summary of
 * each item it saw start, by the item's id, so each stream gets a reader of its own. An item
 * whose id is not a text, or is empty, matches no other item. Every session of the
 * item appends to one event file (Decision A4), and each starts with its
 * `thread.started` record (a resumed session too, with the thread it
 * continues). So the reader gives only the records after a `thread.started`
 * of `id`, up to the next `thread.started` of another thread.
 *
 * With `results` (F-225 D10, Decisions A6 and A12), each `tool` event carries
 * its item's id as `call`, and the `aggregated_output` of a completed command
 * is a `result` event, whole, with the id, tool and summary of its call: those of its start when
 * the reader saw it, else those of the completion.
 * @param {string} id  the thread id of the session that the reader follows
 * @param {{ results?: boolean }} [opts]
 * @returns {(record: any) => object[]}
 */
export function codexStreamEvents(id, { results = false } = {}) {
  /** @type {Map<string, { tool: string, summary: string }>} the tool and summary of each item it saw start, by its id */
  const started = new Map();
  let own = false;
  return (record) => {
    const type = record?.type;
    if (type === 'thread.started') own = record.thread_id === id;
    if (!own) return [];
    const item = record?.item;
    if ((type !== 'item.started' && type !== 'item.completed') || !item || typeof item !== 'object') return [];
    if (item.type === 'agent_message') {
      return type === 'item.completed' && oneLine(item.text) ? [{ kind: 'text', text: oneLine(item.text) }] : [];
    }
    const tool = codexToolEvent(item);
    if (!tool) return [];
    // An id that is not a text is empty, and an empty id matches no other item: the stream is
    // another program's file.
    const key = typeof item.id === 'string' ? item.id : '';
    const ev = { ...tool, ...(results && { call: key }) };
    if (type === 'item.started') {
      if (key !== '') started.set(key, tool);
      return [ev];
    }
    const start = key === '' ? undefined : started.get(key);
    const events = start === undefined ? [ev] : [];
    if (results && item.type === 'command_execution' && typeof item.aggregated_output === 'string') {
      // The start names the command; a completion may hold only its output.
      const { tool: name, summary } = start ?? tool;
      events.push({ kind: 'result', result: { call: key, tool: name, summary, text: item.aggregated_output } });
    }
    return events;
  };
}

/**
 * The messages and tool calls of a headless session, from the item's event
 * file (`codexEventsPath`; F-157 D5, Decision A4). The file stays after the
 * session ends, and the item's next session appends to it, so a session that
 * ended before the follow gives its events. The events of the item's other
 * sessions in the same file are not the session's (`codexStreamEvents`).
 * With `results`, it gives the output of each command too.
 * @param {import('./index.js').FollowedSession} session
 * @param {import('./index.js').FollowOptions} opts
 */
export function codexFollow(session, { results, ...opts }) {
  return followJsonl(codexEventsPath(session), codexStreamEvents(session.id, { results }), opts);
}

/**
 * Run a session of `run`. Headless, the child appends its event stream to
 * the item's event file (`codexEventsPath`); a new session's thread id goes to
 * `run.onSession` while it runs (`recordThread`), and the usage comes from
 * the events that this session appended (`optionalUsage`: an event file that
 * cannot be read gives zeros, and the result stays). An event file that
 * cannot be opened starts no session. When `onSession` throws, the session still runs to its end, and
 * then the error is thrown.
 * @param {AgentRun} run
 * @param {Launch} launch
 * @returns {Promise<Session>}
 */
async function codexSession(run, launch) {
  await addPrefixRules(run);
  if (run.mode !== 'headless') return await runSession(PROGRAM, run, launch, codexArgs(run));
  const events = codexEventsPath(run);
  let stdout;
  /** Where this session's events start: the item's earlier sessions are before it. */
  let from;
  try {
    stdout = openSync(events, 'a');
    from = fstatSync(stdout).size;
  } catch (e) {
    return { launched: false, ended: notStarted(PROGRAM, `cannot open ${events}: ${e.message}`) };
  }
  const ended = new AbortController();
  const launched = async () => {
    try {
      return await runSession(PROGRAM, run, launch, { ...codexArgs(run), stdout });
    } finally {
      closeSync(stdout);
      ended.abort();
    }
  };
  const [session, thread] = await Promise.allSettled([
    launched(),
    run.session === null ? recordThread(events, from, run, ended.signal) : Promise.resolve(),
  ]);
  if (session.status === 'rejected') throw session.reason;
  if (thread.status === 'rejected') throw thread.reason;
  if (!session.value.launched) return session.value;
  const usage = optionalUsage(PROGRAM, () => codexUsage(readFileSync(events).subarray(from).toString('utf8')));
  return { ...session.value, ended: { ...session.value.ended, usage } };
}

/**
 * A new session of `run`. A session that cannot launch (`launchOf`) gives no
 * id; a launched one gives codex's id when codex makes it known.
 * @param {AgentRun} run
 * @returns {Promise<Ended>}
 */
async function codexStart(run) {
  const launch = launchOf(PROGRAM, run);
  if ('why' in launch) return notStarted(PROGRAM, launch.why);
  return (await codexSession(run, launch)).ended;
}

/**
 * One fault when `codex` is not on the profile's `PATH` (D-479).
 * @param {Profile} profile
 * @returns {string[]}
 */
function faults(profile) {
  return programOf(PROGRAM, profile) === undefined ? [notOnPath(PROGRAM)] : [];
}

/**
 * The capacity of `profile`: the quota windows that `codex app-server`
 * reports for the account, under the profile's environment. Codex keeps one
 * quota for every model, so the model is not asked about. A spend cap
 * (`spendControlReached`) is not available, with no reset. A read that fails,
 * or an answer with no window that can be read, gives `capacity unknown: …`.
 * Never rejects.
 * @param {Profile} profile
 * @param {{ timeoutMs?: number }} [opts]
 * @returns {Promise<Capacity>}
 */
export async function codexCapacity(profile, { timeoutMs = CODEX_CAPACITY_TIMEOUT_MS } = {}) {
  const program = programOf(PROGRAM, profile);
  if (program === undefined) return unknownCapacity(notOnPath(PROGRAM));
  let result;
  try {
    result = await readCodexRateLimits({ program, env: profileCommand([], profile).env, timeoutMs });
  } catch (e) {
    return unknownCapacity(e.message);
  }
  const quota = codexWindows(result);
  if ('why' in quota) return unknownCapacity(quota.why);
  if (quota.spent.length > 0) {
    return {
      available: false,
      resets_at: null,
      message: `spend cap reached (${quota.spent.join(', ')})`,
      windows: quota.windows,
    };
  }
  return windowsCapacity(quota.windows);
}

/** @type {Adapter} */
export const codex = Object.freeze({
  faults,
  capacity: async (/** @type {Profile} */ profile) => await codexCapacity(profile),
  start: codexStart,
  resume: async (/** @type {AgentRun} */ run) =>
    await resumeSession(PROGRAM, run, async (launch) => await codexSession(run, launch)),
  follow: codexFollow,
});
