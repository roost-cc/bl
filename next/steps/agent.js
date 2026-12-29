/**
 * agent.js — the `agent` step, `runSession` and the start check of agent
 * boxes.
 *
 * - The step picks the prompt and the schema file for the item's type
 *   (a file name, or a map from an item type to a file name), makes the
 *   session directory with the schema in it (`prepareSession`), and runs
 *   `repo.pre-agent` once for the item's repos. Then it runs a session with
 *   the first entry of `agents` that has capacity (`firstWithCapacity`). A
 *   session with no valid result moves on to the next entry with capacity
 *   while the worktree is unchanged, and is a crash when the worktree changed
 *   or no entry is left.
 *   An interactive session that exits 0 with no result file is the exception:
 *   the operator ended it, so the step ends with no outcome and no other
 *   entry starts.
 *   Every session runs in the one directory, which `inSessionDir` removes at
 *   the step's end; a removal that fails is a warning, not a crash. It stages
 *   one usage entry per session, so the entries go into the box's commit.
 * - Each session gets the prompt rendered for its profile (`renderPrompt`):
 *   over the record, with `{{#bl}}`, the partials for the profile's adapter
 *   and the locale, the configuration as `config`, the step's repo
 *   contexts as `repos` with each repo's test, format and lint
 *   commands, the session's paths as `session` and the
 *   host surface as `surface`. Its effort
 *   level is the box's `effort`, else the item's.
 * - Each new session's id goes into `state.json` through `ctx.session` as
 *   soon as the adapter knows it. A session that `state.json` keeps for the
 *   box is resumed before the list is tried: with a profile
 *   that is in the list, or, on a plain resume, one that an `--agent`
 *   override chose and that is still defined (`keptSession`).
 * - A box with a `result` kind (`results.js`) applies the valid
 *   result of its session, and commits the writes at once through
 *   `ctx.commit`, before the box's own commit. When a `success`
 *   leaves an open finding it was given unanswered, the step resumes the same
 *   session once, with `unanswered` in the prompt's view.
 * - The step is interactive in `mode: interactive`, so the runner does not
 *   start it without a terminal.
 * - `runSession` runs one session through the profile's adapter, in the
 *   directory of `prepareSession`, and checks the result with the box's
 *   outcome schema. The session at a `wait` box calls it too, with
 *   `inSessionDir` and `renderPrompt`.
 * - `plainSession` runs one interactive session with no item, outcome schema
 *   or session directory, for `bl session`.
 * - `followSession` reads an item's session through its adapter's `follow`,
 *   in `sessionCwd` or the item's event file, for `watch`.
 * - `checkAgentBoxes` finds, at start, each name in an `agent` or `wait` box
 *   that the configuration does not have, and the faults of each box's
 *   `result` kind.
 */

import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { adapterOf } from '../adapters/index.js';
import { AGENT_OUTCOMES } from '../config/load.js';
import { localeOf, surfaceOf, variantPartial } from '../config/locale.js';
import { renderAsync } from '../config/template.js';
import { itemStagingName, makeStagingDir } from '../lib/staging.js';
import { warn } from '../lib/stderr.js';
import { OPEN } from '../store/findings.js';
import { readState } from '../store/item-json.js';
import { itemDir } from '../store/items.js';
import { record as readRecord } from '../store/record.js';
import { now } from '../store/write.js';
import { sectionProblems } from './box-faults.js';
import { firstWithCapacity, profileFaults, profileOf, SESSION_STEPS } from './capacity.js';
import { DENIALS_FILE, permissionsOf } from './permissions.js';
import { categoriesOf, categoryFaults, lacks, RESULT_KINDS } from './results.js';
import { repoCommands, runStageOrCrash } from './stage.js';
import { baseRef, changed, snapshot } from './worktrees.js';

/** @typedef {import('./index.js').Step} Step */
/** @typedef {import('./index.js').StepContext} StepContext */
/** @typedef {import('../adapters/index.js').Profile} Profile */
/** @typedef {import('../adapters/index.js').Usage} Usage */
/** @typedef {import('../config/files.js').Fault} Fault */
/** @typedef {import('../config/load.js').Configuration} Configuration */

/** A file name, or a map from an item type to a file name. */
const FILE = {
  anyOf: [
    { type: 'string', minLength: 1 },
    { type: 'object', minProperties: 1, additionalProperties: { type: 'string', minLength: 1 } },
  ],
};

/**
 * The effort levels a session may take, lowest first;
 * each adapter passes the level in its CLI's form.
 */
export const EFFORT_LEVELS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

/**
 * @typedef {object} AgentArgs  the `with:` of an `agent` box
 * @property {string[]} agents  profile names, in priority order
 * @property {string|Record<string, string>} prompt  a file of `config/prompts/`, or one per item type
 * @property {string|Record<string, string>} schema  a file of `config/schemas/`, or one per item type
 * @property {'headless'|'interactive'} mode
 * @property {string[]} [choices]  the choices the agent may give; the prompt sees them
 * @property {string} [effort]  one of `EFFORT_LEVELS`; without it, the item's `effort` attribute
 * @property {string} [result]  a kind of `RESULT_KINDS`: what `bl` does with a valid result beyond
 *   its `outcome`; without it, the step reads only `outcome`
 * @property {string} [round]  for `result: findings`, the counter of the review rounds
 * @property {string} [section]  for `result: triage` and `triage_resolution`, the item's section
 *   whose bullets they triage
 */

/**
 * @typedef {object} SessionPaths  the session directory of `prepareSession`
 * @property {string} dir  a directory under `<backlog>/.bl/tmp/`
 * @property {string} schemaPath  the outcome schema's file in `dir`
 * @property {string} resultPath  where the agent writes its result, in `dir`
 */

/**
 * The file that `value` names for the item type `type`.
 * @param {string|Record<string, string>} value
 * @param {string} type
 * @param {'prompt'|'schema'} what
 * @param {string} box
 * @throws {Error} when a map does not name the type
 */
export function fileFor(value, type, what, box) {
  if (typeof value === 'string') return value;
  if (!Object.hasOwn(value, type)) {
    throw new Error(`the ${what} map of ${box} names no file for the item type ${type}`);
  }
  return value[type];
}

/**
 * The directory an item's sessions run in: the backlog
 * root when the item has no repo context, the worktree of its one repo
 * context, or the unit directory `<worktrees>/<branch>/` that holds the
 * worktrees of two or more. `agentRunOf` and `followSession` both take it, so
 * `watch` reads the transcript of the directory the session ran in.
 * @param {StepContext} ctx
 * @returns {string}
 */
export function sessionCwd(ctx) {
  if (ctx.repos.length === 0) return ctx.backlogDir;
  if (ctx.repos.length === 1) return ctx.repos[0].worktree_path;
  return dirname(ctx.repos[0].worktree_path);
}

/**
 * The `AgentRun` that `runSession` gives the adapter: the session runs in
 * `sessionCwd`, with the permission set of `permissionsOf`.
 * Its effort level is the box's `effort`, else the item's `effort` attribute,
 * else `null`. A session with no item (`plainSession`) takes `session` as
 * the name of its process scope.
 * @param {StepContext} ctx
 * @param {{ entry: Profile, profile: string, prompt: string|null, mode: 'headless'|'interactive',
 *   session: string|null, schemaPath: string|null, resultPath: string|null, effort?: string }} run
 *   `entry` is the profile `profile` names; `effort` is the box's
 * @returns {import('../adapters/index.js').AgentRun}
 */
export function agentRunOf(ctx, { entry, profile, prompt, mode, session, schemaPath, resultPath, effort }) {
  const { allow, deny, read, write } = permissionsOf(ctx);
  return {
    profile: entry,
    prompt,
    mode,
    schemaPath,
    resultPath,
    effort: effort ?? /** @type {string|undefined} */ (ctx.record.effort) ?? null,
    cwd: sessionCwd(ctx),
    backlogDir: ctx.backlogDir,
    permissions: { allow, deny },
    dirs: { read, write },
    session,
    unit: ctx.id ?? 'session',
    item: ctx.id ?? null,
    box: ctx.box ?? null,
    onSession: async (/** @type {string|null} */ id) => {
      await ctx.session({ profile, id, ...(chosenBy(ctx, profile, session) ? { chosen: true } : {}) });
    },
  };
}

/**
 * The `mkdtemp` prefix of the session directories of the item `id`:
 * `agent-<id>-`.
 * @param {string} id
 */
const sessionDirPrefix = (id) => `${itemStagingName('agent', id)}-`;

/**
 * Make a session's directory `<backlog>/.bl/tmp/agent-<item id>-XXXXXX` and
 * write the outcome schema `schemaName` of `config/schemas/` into it, so that
 * the prompt can name both paths before the session starts. The name carries
 * the item's id. The caller
 * removes `dir` when it is done; when the schema cannot be written, this
 * function removes `dir` (`removeSessionDir`) before it throws.
 * @param {StepContext} ctx
 * @param {string} schemaName
 * @returns {SessionPaths}
 */
export function prepareSession(ctx, schemaName) {
  const outcomeSchema = /** @type {import('../config/load.js').OutcomeSchema} */ (ctx.config.schema(schemaName));
  const dir = makeStagingDir(ctx.backlogDir, sessionDirPrefix(/** @type {string} */ (ctx.id)));
  const schemaPath = join(dir, schemaName);
  try {
    writeFileSync(schemaPath, JSON.stringify(outcomeSchema.schema));
  } catch (e) {
    removeSessionDir(dir);
    throw e;
  }
  return { dir, schemaPath, resultPath: join(dir, 'result.json') };
}

/**
 * Remove the session directory `dir`. When the removal fails, it prints a
 * warning on stderr and does not throw, so the result of the sessions that
 * ran in `dir`, or the error that ended them, stands.
 * @param {string} dir
 */
function removeSessionDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    warn(`bl did not remove the session directory ${dir}: ${/** @type {Error} */ (e).message}`);
  }
}

/**
 * Follow the session `session` of the item of `ctx`, as `state.json` keeps
 * it: the adapter of its profile reads its messages and tool calls
 * (`Adapter.follow`) in `sessionCwd`, or in the item's event file under the
 * backlog root, and with `options.results` the result of each tool call.
 * `watch` calls it.
 * @param {StepContext} ctx
 * @param {{ profile: string, id: string }} session
 * @param {import('../adapters/index.js').FollowOptions} options
 * @returns {AsyncIterable<import('../adapters/index.js').FollowEvent>}
 * @throws {Error} when `config/agents.yaml` has no profile `session.profile`
 */
export function followSession(ctx, { profile, id }, options) {
  const entry = profileOf(ctx.config, profile);
  if (entry === undefined) throw new Error(`the profile ${profile} is not in config/agents.yaml`);
  const unit = /** @type {string} */ (ctx.id);
  return adapterOf(entry).follow(
    { profile: entry, id, cwd: sessionCwd(ctx), backlogDir: ctx.backlogDir, unit },
    options,
  );
}

/**
 * Run `sessions` in a new session directory (`prepareSession`) and give its
 * result. `removeSessionDir` removes the directory at the end, also after a
 * crash. The `agent` step and the session at a `wait` box run
 * their sessions through it.
 * @template T
 * @param {StepContext} ctx
 * @param {string} schemaName
 * @param {(paths: SessionPaths) => Promise<T>} sessions
 * @returns {Promise<T>}
 */
export async function inSessionDir(ctx, schemaName, sessions) {
  const paths = prepareSession(ctx, schemaName);
  try {
    return await sessions(paths);
  } finally {
    removeSessionDir(paths.dir);
  }
}

/**
 * The box's prompt file for the item's type, rendered with `{{#bl}}`
 * and `config` over the record, the box's `choices`, the step's repo
 * contexts as `repos` (`RepoContext`, each with the ref of its base as
 * `base_ref` (`baseRef`) and its `tests`, `format` and `lint` commands
 * (`repoCommands`), an empty list for an item with no repo context),
 * `view`, the `open` findings of the record (of `view` when it has
 * findings) as `open_findings` and the number of its other findings as
 * `other_findings`, the session's paths as `session` and
 * the host surface as `surface`. A session
 * with no paths (`bl session`) gets no `session` key. Each
 * `{{> name}}` takes the variant of the partial for the profile's adapter and
 * the locale. The `agent` step, the session at a `wait` box and `bl session`
 * render through it.
 * Each repo of `repos` also carries `public`, the key of its entry in the
 * merged `repos` map: whether the repo's code is written as public code.
 * Only the open findings go in full: the findings of a unit grow with its
 * history, and a prompt is one command-line argument.
 * @param {StepContext} ctx
 * @param {{ prompt: string|Record<string, string>, choices?: string[] }} args  the box's `with`
 * @param {Record<string, unknown>} view  more names for the prompt
 * @param {{ paths: SessionPaths|null, profile: Profile }} session  `profile` runs the session
 * @returns {Promise<string>}
 * @throws {Error} when the box's prompt map names no file for the item type
 */
export async function renderPrompt(ctx, { prompt, choices }, view, { paths, profile }) {
  const promptFile = fileFor(prompt, ctx.type, 'prompt', ctx.box);
  const scope = ctx.config.scope(null);
  // A resumed session's `view` holds the record as it is now, so its findings win.
  const { findings = [] } = /** @type {{ findings?: import('../store/findings.js').Finding[] }} */ ({
    ...ctx.record,
    ...view,
  });
  const open = findings.filter(({ state }) => state === OPEN);
  return await renderAsync(
    /** @type {string} */ (ctx.config.prompt(promptFile)),
    {
      ...ctx.record,
      ...(choices === undefined ? {} : { choices }),
      repos: ctx.repos.map((context) => ({
        ...context,
        base_ref: baseRef(ctx, context),
        ...repoCommands(ctx.config, context.repo),
        public: scope.repos[context.repo].public,
      })),
      ...view,
      open_findings: open,
      other_findings: findings.length - open.length,
      ...(paths === null ? {} : { session: { result_path: paths.resultPath, schema_path: paths.schemaPath } }),
      surface: surfaceOf(scope),
    },
    {
      partial: variantPartial(ctx.config.partial, { adapter: profile.adapter, locale: localeOf(scope) }),
      bl: ctx.bl,
      config: scope,
    },
  );
}

/**
 * Run one agent session and check its result: `start` a new
 * session, whose id the adapter gives to `ctx.session`, or `resume` the
 * session `session` when it is given. The session runs in the directory of
 * `paths` (`prepareSession`), with any result of an earlier session there
 * removed first; the caller removes the directory. The adapter gets the
 * `AgentRun` of `agentRunOf`. The session's denials go to the denial log
 * (`logDenials`).
 * @param {StepContext} ctx
 * @param {{ profile: string, prompt: string, schema: string, mode: 'headless'|'interactive',
 *   session?: string|null, paths: SessionPaths, effort?: string }} run  `profile` names a profile of
 *   `config/agents.yaml`; `prompt` is the rendered text; `schema` names the file of `config/schemas/`
 *   that `paths` holds; `effort` is the box's
 * @returns {Promise<{ outcome: 'success'|'failure'|null, result?: Record<string, any>, error: string|null,
 *   usage: Usage }>}  `outcome` is `null` when there is no valid result, and `error` then says why,
 *   except for an interactive session that exited 0 with no result file: its `error` is `null`;
 *   `result` is the valid result
 */
export async function runSession(ctx, { profile, prompt, schema, mode, session = null, paths, effort }) {
  const entry = /** @type {Profile} */ (profileOf(ctx.config, profile));
  const outcomeSchema = /** @type {import('../config/load.js').OutcomeSchema} */ (ctx.config.schema(schema));
  const { schemaPath, resultPath } = paths;
  rmSync(resultPath, { force: true });
  const adapter = adapterOf(entry);
  const run = agentRunOf(ctx, { entry, profile, prompt, mode, session, schemaPath, resultPath, effort });
  // The id the session runs under: the resumed one, or the one the adapter gives a new session.
  let ranAs = session;
  const agentRun = {
    ...run,
    onSession: async (/** @type {string|null} */ id) => {
      ranAs = id;
      await run.onSession(id);
    },
  };
  const ended = await (session === null ? adapter.start(agentRun) : adapter.resume(agentRun));
  logDenials(ctx, { profile, session: ranAs, denials: ended.denials ?? [] });
  if (ended.result === null) return { outcome: null, error: ended.error, usage: ended.usage };
  const [fault] = outcomeSchema.validate(ended.result);
  if (fault !== undefined) {
    return {
      outcome: null,
      error: `the result fails ${schema}: ${fault.path || '/'}: ${fault.message}`,
      usage: ended.usage,
    };
  }
  const result = /** @type {{ outcome: 'success'|'failure' }} */ (ended.result);
  return { outcome: result.outcome, result, error: null, usage: ended.usage };
}

/** The item's `state.json`. */
const stateOf = (/** @type {StepContext} */ ctx) =>
  /** @type {import('../engine/run-state.js').State} */ (
    readState(ctx, /** @type {import('../store/items.js').Item} */ (itemDir(ctx, ctx.id)))
  );

/**
 * The step result that `state.json` keeps for the step's box as `applied`:
 * the commit of its result's effects holds it, and the box's own commit drops
 * it. It is there only when the box ran, applied its
 * result, and did not commit, for example after a crash; else undefined.
 * @param {StepContext} ctx
 */
function appliedOf(ctx) {
  const { applied } = stateOf(ctx);
  return applied?.box === ctx.box ? applied : undefined;
}

/**
 * Append one line per denial of a session to the denial log, `DENIALS_FILE`
 * under the backlog root: `{ at, item, box, profile, session, tool,
 * input }`, where `session` is the id the session ran under, or `null`. The
 * log is optional, like the usage: a write that fails is a warning, and the
 * session's result stands.
 * @param {StepContext} ctx
 * @param {{ profile: string, session: string|null, denials: { tool: string, input: object }[] }} ran
 */
function logDenials(ctx, { profile, session, denials }) {
  if (denials.length === 0) return;
  const path = join(ctx.backlogDir, DENIALS_FILE);
  const at = now();
  const lines = denials.map(({ tool, input }) =>
    JSON.stringify({ at, item: ctx.id, box: ctx.box, profile, session, tool, input }),
  );
  try {
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${lines.join('\n')}\n`);
  } catch (e) {
    warn(`bl did not log ${denials.length} denials in ${path}: ${/** @type {Error} */ (e).message}`);
  }
}

/**
 * Run one interactive session of the profile `profile` with no item, outcome
 * schema or result file (`bl session`). `system`, the rendered
 * prompt file, goes in as system prompt text, and `prompt` is the first
 * message; with `null`, the session waits for the operator. The
 * adapter gets the `AgentRun` of `agentRunOf` with both paths `null`, no kept
 * session and no effort, so the session runs in the backlog root when `ctx`
 * has no repo, with the permission set of `permissionsOf`.
 * @param {StepContext} ctx
 * @param {{ profile: string, system: string, prompt: string|null, tty?: string }} run  `profile`
 *   names a profile of `config/agents.yaml`; `tty` is the session's terminal (`AgentRun.tty`), a
 *   test seam
 * @returns {Promise<import('../adapters/index.js').Ended>}
 */
export async function plainSession(ctx, { profile, system, prompt, tty }) {
  const entry = /** @type {Profile} */ (profileOf(ctx.config, profile));
  const run = agentRunOf(ctx, {
    entry,
    profile,
    prompt,
    mode: 'interactive',
    session: null,
    schemaPath: null,
    resultPath: null,
  });
  return await adapterOf(entry).start({ ...run, system, ...(tty === undefined ? {} : { tty }) });
}

/**
 * Run `repo.pre-agent` once for the item's repos, then take a new worktree
 * snapshot as `ctx.snapshot`. The check that a session with no valid result
 * left the worktree unchanged, and the post-conditions, compare with it, so
 * what `repo.pre-agent` wrote is not a change of the session. The `agent` step
 * and the session at a `wait` box run it.
 * @param {StepContext} ctx
 * @throws {Error} when the stage fails, naming the repo and the note
 */
export async function preAgent(ctx) {
  await runStageOrCrash(ctx, 'repo.pre-agent', 'pre-agent', ctx.repos);
  ctx.snapshot = snapshot(ctx.repos);
}

/**
 * Whether an `--agent` override chose the agent `profile` of the step's
 * session: this invocation's overrides replace `agents` (`ctx.overridden`), or
 * the session resumes a kept session of `profile` that such an override
 * chose.
 * @param {StepContext} ctx
 * @param {string} profile
 * @param {string|null} resumed  the id of the session that the run resumes, else `null`
 */
function chosenBy(ctx, profile, resumed) {
  if (ctx.overridden?.includes('agents')) return true;
  if (resumed === null) return false;
  const { session } = stateOf(ctx);
  return session?.box === ctx.box && session.profile === profile && session.chosen === true;
}

/**
 * The agent session that `state.json` keeps for the step's box; else `null`,
 * and the step starts as for a new box. Its profile must be
 * in `agents`. The one exception: with no override of
 * `agents` in this invocation, a session that an `--agent` override chose
 * (`chosen`) continues while its profile is defined, so a plain `bl resume`
 * continues it. The session at a `wait` box finds its kept session through it
 * too.
 * @param {StepContext} ctx
 * @param {readonly string[]} agents
 * @returns {{ profile: string, id: string, chosen?: true }|null}
 */
export function keptSession(ctx, agents) {
  const { session } = stateOf(ctx);
  if (session?.box !== ctx.box) return null;
  if (agents.includes(session.profile)) return session;
  const plain = !(ctx.overridden?.includes('agents') ?? false);
  return plain && session.chosen === true && profileOf(ctx.config, session.profile) !== undefined ? session : null;
}

/** @type {Step} */
export const agent = Object.freeze({
  // An outcome schema limits a result's outcome to these (config/load.js).
  outcomes: AGENT_OUTCOMES,
  with: {
    type: 'object',
    properties: {
      agents: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
      prompt: FILE,
      schema: FILE,
      mode: { enum: ['headless', 'interactive'] },
      choices: { type: 'array', items: { type: 'string' } },
      effort: { enum: EFFORT_LEVELS },
      result: { enum: Object.keys(RESULT_KINDS) },
      round: { type: 'string', minLength: 1 },
      section: { type: 'string', minLength: 1 },
    },
    required: ['agents', 'prompt', 'schema', 'mode'],
    additionalProperties: false,
  },
  run: async (ctx, /** @type {AgentArgs} */ args) => {
    // A retry of a box whose result is applied gives its step result again.
    const done = args.result === undefined ? undefined : appliedOf(ctx);
    if (done !== undefined) return withNotes(done.outcome, done.note === undefined ? [] : [done.note]);
    const schemaFile = fileFor(args.schema, ctx.type, 'schema', ctx.box);
    // One directory for every try of the box.
    return await inSessionDir(ctx, schemaFile, async (paths) => {
      const ended = await runTries(ctx, args, schemaFile, paths);
      // An interactive session that the operator ended with no outcome ends the step.
      if (ended.outcome === null) return ended;
      return args.result === undefined ? ended.outcome : await applyResult(ctx, args, schemaFile, paths, ended);
    });
  },
  interactive: (/** @type {AgentArgs} */ { mode }) => mode === 'interactive',
  // The `with` after an invocation's overrides gets the start checks of the configured one: those of
  // `checkAgentBoxes` (`argsFaults`), and the check of `sectionFaults` (flow-set.js) that the type
  // defines with.section, which `boxesOf` (results.js) reads from the record.
  problems: (ctx, type, _flow, /** @type {AgentArgs} */ args) => [
    ...argsFaults(ctx.config, ctx.flowSet, args),
    ...(args.section === undefined ? [] : sectionProblems(ctx, type, 'with.section', [args.section])),
  ],
});

/**
 * The step result of `outcome` and `notes`: the bare outcome when there is no
 * note, else the notes joined with `; `.
 * @param {'success'|'failure'} outcome
 * @param {string[]} notes
 * @returns {import('./index.js').StepResult}
 */
const withNotes = (outcome, notes) => (notes.length === 0 ? outcome : { outcome, note: notes.join('; ') });

/**
 * Apply the valid result of a box with a `result` kind: the kind's
 * `apply` gives the writes, and `ctx.commit` commits them at once, before the
 * box's own commit, so the box's post-conditions read them.
 * When `apply` or the store write throws, nothing more is written, and the
 * outcome is `failure` with the error as its note.
 *
 * The step is given the ids of the findings that are `open` when it starts.
 * When the outcome is `success` and the result leaves some of them
 * unanswered, the step resumes the same session once, with the prompt
 * rendered again and `unanswered` (those ids) in its view, and applies that
 * result for those ids. The prompt says what to do with them. If ids are
 * still unanswered after it, the resumed session gives no valid result, or
 * the box keeps no session to resume, the outcome is
 * `failure`, and the note says why.
 *
 * Each commit of a result also keeps a step result in `state.json` as
 * `applied`: the step's end, or `failure` while the resume has not ended.
 * After a result commit, every end of the step is kept before the step gives
 * it, with one more commit when the last result commit did not keep it. A
 * retry of the box after a crash before the box's own commit gives the kept
 * step result again (`appliedOf`), and applies nothing a second time. A result
 * that writes nothing makes no commit.
 * @param {StepContext} ctx
 * @param {AgentArgs} args
 * @param {string} schemaFile  the box's outcome schema for the item's type
 * @param {SessionPaths} paths
 * @param {{ outcome: 'success'|'failure', result: Record<string, any> }} ended
 * @returns {Promise<import('./index.js').StepResult>}
 */
async function applyResult(ctx, args, schemaFile, paths, { outcome, result }) {
  const kind = /** @type {string} */ (args.result);
  const { schema } = /** @type {import('../config/load.js').OutcomeSchema} */ (ctx.config.schema(schemaFile));
  /** @type {string[]} */
  let notes = [];
  /** @typedef {import('./index.js').StepResult} StepResult */
  /** @type {StepResult|undefined} the step result that the last result commit kept, if one ran */
  let keptEnd;
  /**
   * Give the step result `ended`. After a result commit, `state.json` keeps
   * it as `applied` first, so a retry gives this end and applies nothing again.
   * @param {StepResult} ended
   * @returns {Promise<StepResult>}
   */
  const end = async (ended) => {
    if (keptEnd !== undefined && keptEnd !== ended) await ctx.commit('step result', (w) => keepApplied(ctx, w, ended));
    return ended;
  };
  /**
   * Apply the valid result `valid` to the ids `given` and commit it. `close`
   * gives the step result when the step ends with this result, from the ids it
   * left unanswered and the notes with the result's note (`after`), or `null`
   * when the step goes on. Give the unanswered ids and that step result, or
   * `null` when an error stopped it. The error goes in the notes, after the
   * notes of an earlier result. The commit keeps the step result as `applied`:
   * when the step goes on to its resume, it keeps `failure` with a note that
   * names the unanswered ids, so a crash in the resume is not a retry.
   * @param {Record<string, any>} valid
   * @param {readonly string[]} given
   * @param {(unanswered: string[], after: string[]) => StepResult|null} close
   * @returns {Promise<{ unanswered: string[], ended: StepResult|null }|null>}
   */
  const commitResult = async (valid, given, close) => {
    try {
      const applied = RESULT_KINDS[kind].apply(ctx, args, valid, schema, given);
      const { write } = applied;
      // The note and the unanswered ids of a write are known only once the write ran.
      const settle = () => {
        const after = applied.note === undefined ? notes : [...notes, applied.note];
        return { after, ended: close(applied.unanswered, after) };
      };
      let settled = write === null ? settle() : null;
      if (write !== null) {
        /** @type {StepResult|undefined} */
        let kept;
        await ctx.commit(kind, (w) => {
          write(w);
          settled = settle();
          kept =
            settled.ended ??
            withNotes('failure', [
              ...settled.after,
              `the session left ${applied.unanswered.join(', ')} unanswered, and its resume did not end`,
            ]);
          keepApplied(ctx, w, kept);
        });
        keptEnd = kept;
      }
      const { after, ended } = /** @type {{ after: string[], ended: StepResult|null }} */ (settled);
      notes = after;
      return { unanswered: applied.unanswered, ended };
    } catch (error) {
      notes = [...notes, /** @type {Error} */ (error).message];
      return null;
    }
  };
  const { findings } = /** @type {{ findings: import('../store/findings.js').Finding[] }} */ (ctx.record);
  const first = await commitResult(
    result,
    findings.filter(({ state }) => state === OPEN).map(({ id }) => id),
    (unanswered, after) => (outcome === 'failure' || unanswered.length === 0 ? withNotes(outcome, after) : null),
  );
  if (first === null) return withNotes('failure', notes);
  if (first.ended !== null) return first.ended;

  // The session that ran is the one that `ctx.session` committed for the box. An
  // adapter that never learnt the session's id (a codex event file it could not follow) kept none.
  const kept = keptSession(ctx, args.agents);
  if (kept === null) {
    return await end(
      withNotes('failure', [
        ...notes,
        `the box keeps no session to resume, so ${first.unanswered.join(', ')} stayed unanswered`,
      ]),
    );
  }
  // The resumed prompt sees the record as the first result's commit left it, not as the step began.
  const resumed = await boxSession(ctx, args, schemaFile, paths, {
    profile: kept.profile,
    session: kept.id,
    view: { ...readRecord(ctx, /** @type {string} */ (ctx.id)), unanswered: first.unanswered },
  });
  if (resumed.outcome === null) {
    // An interactive resume that the operator ended has no error text.
    const why = resumed.error ?? 'the session ended with no outcome';
    return await end(withNotes('failure', [...notes, `the resumed session gave no valid result: ${why}`]));
  }
  const again = resumed.outcome;
  const second = await commitResult(
    /** @type {Record<string, any>} */ (resumed.result),
    first.unanswered,
    (unanswered, after) =>
      again === 'success' && unanswered.length > 0
        ? withNotes('failure', [...after, `the session left ${unanswered.join(', ')} unanswered after one resume`])
        : withNotes(again, after),
  );
  if (second === null) return await end(withNotes('failure', notes));
  return await end(/** @type {StepResult} */ (second.ended));
}

/**
 * Stage in `w` the item's `state.json` as it is, with `ended` as `applied`
 * for the step's box: the commit of a result that ends
 * the step holds it, and the box's own commit drops it.
 * @param {StepContext} ctx
 * @param {import('../store/write.js').Writer} w
 * @param {import('./index.js').StepResult} ended
 */
function keepApplied(ctx, w, ended) {
  const { outcome, note } = typeof ended === 'string' ? { outcome: ended, note: undefined } : ended;
  w.state(ctx.id, { ...stateOf(ctx), applied: { box: ctx.box, outcome, ...(note === undefined ? {} : { note }) } });
}

/**
 * Run one session of the box with `profile`: a new one, or the session
 * `session`. The prompt is rendered for the profile's adapter with `view`
 * (`renderPrompt`), and the session's usage entry is staged for the box's
 * commit. `runTries` and the resume of `applyResult` run their sessions
 * through it.
 * @param {StepContext} ctx
 * @param {AgentArgs} args
 * @param {string} schemaFile
 * @param {SessionPaths} paths
 * @param {{ profile: string, session: string|null, view: Record<string, unknown> }} run
 */
async function boxSession(ctx, args, schemaFile, paths, { profile, session, view }) {
  const { mode, effort } = args;
  const entry = /** @type {Profile} */ (profileOf(ctx.config, profile));
  const prompt = await renderPrompt(ctx, args, view, { paths, profile: entry });
  const ended = await runSession(ctx, { profile, prompt, schema: schemaFile, mode, session, paths, effort });
  ctx.stage((/** @type {import('../store/write.js').Writer} */ w) =>
    w.usage(ctx.id, { at: now(), step: ctx.box, agent: profile, ...ended.usage }),
  );
  return ended;
}

/**
 * The tries of an `agent` box in the session directory `paths`: `repo.pre-agent`,
 * then the kept session and each entry of `agents` with capacity, until one
 * gives a valid result. Each try renders the prompt for its
 * profile. A session that gives no result and no error, an interactive one
 * that exited 0 with no result file, ends the tries with no outcome: the
 * operator ended it, so no other agent starts.
 * @param {StepContext} ctx
 * @param {AgentArgs} args
 * @param {string} schemaFile
 * @param {SessionPaths} paths
 * @returns {Promise<{ outcome: 'success'|'failure', result: Record<string, any> } | { outcome: null, note: string }>}
 *   the valid result, or the note of a session that ended with no outcome
 */
async function runTries(ctx, args, schemaFile, paths) {
  const { agents } = args;
  await preAgent(ctx);
  // Each entry tried adds `<profile>: <error>`
  // to `tried`, and is not tried again. The rule never reads an error.
  /** @type {string[]} */
  const tried = [];
  /** @type {Set<string>} */
  const skip = new Set();
  /**
   * Run a session of `profile`, a new one or the session `session`, with the
   * prompt rendered for its adapter, and give its outcome and valid result,
   * the note of a session that ended with no outcome, or `null` when it gave
   * no valid result.
   * @param {string} profile
   * @param {string|null} [session]
   * @returns {Promise<{ outcome: 'success'|'failure', result: Record<string, any> }
   *   | { outcome: null, note: string } | null>}
   */
  const attempt = async (profile, session = null) => {
    const ended = await boxSession(ctx, args, schemaFile, paths, { profile, session, view: {} });
    // A `failure` is a result too: it ends the step and never moves on.
    if (ended.outcome !== null)
      return { outcome: ended.outcome, result: /** @type {Record<string, any>} */ (ended.result) };
    // No result and no error: the operator ended the session, whatever the worktree holds.
    if (ended.error === null) return { outcome: null, note: `the ${profile} session ended with no outcome` };
    tried.push(`${profile}: ${ended.error}`);
    skip.add(profile);
    // A second agent never starts on the partial work of the first: `bl resume` reruns the box.
    if (changed(ctx.snapshot, ctx.repos)) {
      throw new Error(`the worktree changed after ${profile} gave no valid result: ${tried.join('; ')}`);
    }
    return null;
  };
  // A session that the box kept continues first (`keptSession`).
  const kept = keptSession(ctx, agents);
  if (kept !== null) {
    const ended = await attempt(kept.profile, kept.id);
    if (ended !== null) return ended;
  }
  for (;;) {
    const { name: profile, passed } = await firstWithCapacity(ctx, agents, skip);
    for (const { name, reason } of passed) {
      tried.push(`${name}: ${reason}`);
      skip.add(name);
    }
    if (profile === null) throw new Error(`no entry of agents gave a valid result: ${tried.join('; ')}`);
    const ended = await attempt(profile);
    if (ended !== null) return ended;
  }
}

/**
 * The fault of the prompt file `name` when `config/prompts/` does not have it,
 * else `null`. `checkAgentBoxes` and `bl session` both use it.
 * @param {Configuration} config
 * @param {string} name
 * @returns {string|null}
 */
export const promptFault = (config, name) =>
  config.prompt(name) === undefined ? `the prompt file config/prompts/${name} does not exist` : null;

/**
 * The files that `value` names: the one file, or each file of the map.
 * @param {string|Record<string, string>} value
 */
const filesOf = (value) => (typeof value === 'string' ? [value] : Object.values(value));

/**
 * The start faults of the `agent` and `wait` boxes of `flowSet`: one for each
 * profile that `config/agents.yaml` does not define, each prompt or schema
 * file that does not exist, and each fault that a profile's adapter gives
 * (`faults`), so a missing program is a fault at start.
 * A box with a `result` kind also gets one for each property of its outcome
 * schema that the kind reads and the schema lacks, does not require or does
 * not type as the kind reads it (`lacks`), each fault of the schema
 * that the kind refuses, and each fault of its other arguments
 * (`results.js`). Then each category literal of a condition that no schema of a
 * `result: findings` box of the types that share the findings gives
 * (`categoryFaults`).
 * Each is at the box's file and path, once. `start.js` calls it right after
 * `buildFlowSet`.
 * @param {Configuration} config
 * @param {import('../engine/flow-set.js').FlowSet} flowSet
 * @returns {Fault[]}
 */
export function checkAgentBoxes(config, flowSet) {
  /** @type {Map<string, Fault>} */
  const faults = new Map();
  /** @type {Map<string, Set<string>>} each type → the categories of its flow's `result: findings` boxes */
  const categories = new Map();
  for (const [type, flow] of Object.entries(flowSet.flows)) {
    for (const node of Object.values(flow.nodes)) {
      const step = /** @type {string} */ (node.step);
      if (!SESSION_STEPS.includes(step)) continue;
      const { file, path } = node.source;
      const add = (/** @type {string} */ message) =>
        faults.set(`${file}\0${path}\0${message}`, { file, path, rule: step, message });
      const args = /** @type {AgentArgs} */ (node.with);
      for (const name of args.agents) for (const fault of profileFaults(config, name)) add(fault);
      for (const fault of argsFaults(config, flowSet, args)) add(fault);
      if (args.result !== 'findings') continue;
      for (const name of filesOf(args.schema)) {
        const outcome = config.schema(name);
        if (outcome === undefined) continue;
        categories.set(type, new Set([...(categories.get(type) ?? []), ...categoriesOf(outcome.schema)]));
      }
    }
  }
  return [...faults.values(), ...categoryFaults(config, categories, flowSet)];
}

/**
 * The faults of the prompt, schema and result arguments of a session box's `with` `args`: each
 * prompt or schema file that does not exist, and for a `result` kind, each property of the outcome
 * schema that the kind lacks, each schema fault that the kind refuses, and each fault of the
 * kind's other arguments. `checkAgentBoxes` gives them for the configured `with`, and the `agent`
 * step's `problems` for the `with` after an invocation's overrides.
 * @param {Configuration} config
 * @param {import('../engine/flow-set.js').FlowSet} flowSet
 * @param {AgentArgs} args
 * @returns {string[]}
 */
function argsFaults(config, flowSet, args) {
  /** @type {string[]} */
  const faults = [];
  for (const name of filesOf(args.prompt)) {
    const fault = promptFault(config, name);
    if (fault !== null) faults.push(fault);
  }
  const kind = args.result === undefined ? undefined : RESULT_KINDS[args.result];
  for (const name of filesOf(args.schema)) {
    const outcome = config.schema(name);
    if (outcome === undefined) faults.push(`the schema file config/schemas/${name} does not exist`);
    else if (kind !== undefined) {
      for (const fault of lacks(outcome.schema, kind.needs)) {
        faults.push(`the schema file config/schemas/${name} ${fault}, which result: ${args.result} needs`);
      }
      for (const fault of kind.schemaFaults(outcome.schema))
        faults.push(`the schema file config/schemas/${name} ${fault}`);
    }
  }
  if (kind !== undefined) faults.push(...kind.faults(args, flowSet));
  return faults;
}
