/**
 * stage.js — stages (F-140 D4): a stage is a name that `bl` calls, which the
 * configuration fills with a command: a `repo.<stage>` for each repo, a
 * `backlog.<stage>` for the backlog's files (steps.md, "The stages `bl`
 * calls", D-80; "Plugins", D-82; F-205 Decision A1). `stageDefinitions`
 * resolves a stage for one repo, over the repo's layers
 * (`config.scope(repo)`), and `runStage` runs a single-command stage for each
 * repo of an item. `runBacklogStage` runs a top-level stage once per backlog
 * file (F-153 D4). The steps that call a stage (F-141, F-143) use these, and
 * never read `plugin_registry` themselves.
 */

import { attribute, stageKey } from '../config/check.js';
import { isMapping, pointerToken } from '../config/files.js';
import { repoNames } from '../config/load.js';
import BACKLOG_SCHEMA from '../config/schemas/backlog.schema.json' with { type: 'json' };
import { failureSummary } from './command-output.js';
import { runPlugin } from './plugin.js';
import { commandView } from './view.js';

/**
 * @typedef {Record<string, unknown>} Definition
 *   a stage's definition: the stage's command under the stage's key
 *   (`regenerate: …`), plus that stage's fields (`paths`)
 */
/**
 * @typedef {{ repo: string, repo_path: string, worktree_path: string, branch: string, base: string }} RepoContext
 *   the repo a stage runs in, its worktree for the item, the item's branch and the recorded base (D-84)
 */

/**
 * The definitions of `stage` for `repo`, in the order they run: `[]` for
 * `none`, the shared definitions in list order for a list, and the one inline
 * definition otherwise. An inline command string is the definition that holds
 * it under the stage's key (`repo.post-checkout: x` is `{ post-checkout: x }`).
 * @param {import('../config/load.js').Configuration} config
 * @param {string} repo
 * @param {string} stage  a stage name, for example `repo.regenerate`
 * @returns {Definition[]}
 * @throws {Error} when the repo has no definition for the stage, a list names a shared definition that does not
 *   exist, or a definition holds no command under the stage's key (`stageFaults` reports these at start)
 */
export function stageDefinitions(config, repo, stage) {
  return namedStageDefinitions(config, repo, stage).map(({ definition }) => definition);
}

/**
 * The definitions of `stage` for `repo`, as `stageDefinitions` gives them, each with its name: the
 * shared definition's name, or the stage's name for an inline definition.
 * @param {import('../config/load.js').Configuration} config
 * @param {string} repo
 * @param {string} stage
 * @returns {Array<{ name: string, definition: Definition }>}
 * @throws {Error} as `stageDefinitions` does
 */
export function namedStageDefinitions(config, repo, stage) {
  const resolved = resolveStage(definedStages(config, repo, stage), stage);
  if ('problem' in resolved) throw new Error(`repo '${repo}' ${resolved.problem}`);
  return resolved.named;
}

/** @typedef {{ lines: string[] }} CommandLines  a command as its lines */
/**
 * @typedef {{ tests: Array<{ scope: string } & CommandLines>, format: CommandLines[], lint: CommandLines[] }} RepoCommands
 *   a repo's test, format and lint commands, as the stage runner resolves them
 */

/**
 * A command as its lines, with no empty last line, so that a prompt can
 * indent each line of a multi-line command into its list entry.
 * @param {string} command
 * @returns {CommandLines}
 */
const asLines = (command) => ({ lines: command.trimEnd().split('\n') });

/**
 * The commands of `repo`'s `repo.test`, `repo.format` and `repo.lint`, from
 * `stageDefinitions` (F-205 D6), for the prompt view, each as the
 * configuration writes it, split into `lines`: `tests` gives one
 * `{ scope, lines }` per scope of each `repo.test` definition, in order;
 * `format` and `lint` give each definition's command. A stage that is `none`
 * gives `[]`; a scope whose command is `none` keeps the line `none`.
 * @param {import('../config/load.js').Configuration} config
 * @param {string} repo
 * @returns {RepoCommands}
 * @throws {Error} as `stageDefinitions` does
 */
export function repoCommands(config, repo) {
  const commands = (/** @type {string} */ stage) =>
    stageDefinitions(config, repo, stage).map((definition) =>
      asLines(/** @type {string} */ (definition[stageKey(stage)])),
    );
  return {
    tests: stageDefinitions(config, repo, 'repo.test').flatMap((definition) =>
      Object.entries(/** @type {Record<string, string>} */ (definition.test)).map(([scope, command]) => ({
        scope,
        ...asLines(command),
      })),
    ),
    format: commands('repo.format'),
    lint: commands('repo.lint'),
  };
}

/**
 * The group stage `stage` for `repo`, over the repo's layers: its map of
 * command name to command, as the schema checked it (`repo.change`, D-79).
 * `stageDefinitions` is the reader of a single-command stage. A group that is
 * `none` gives `null`: for `repo.change`, the shop has no forge (F-205 D5).
 * @param {import('../config/load.js').Configuration} config
 * @param {string} repo
 * @param {string} stage  a group's name, for example `repo.change`
 * @returns {Record<string, string>|null}  for example `change.find` → its command; `null` for `none`
 * @throws {Error} when the repo has no definition for the stage
 */
export function stageGroup(config, repo, stage) {
  const group = definedStages(config, repo, stage)[stage];
  return group === 'none' ? null : /** @type {Record<string, string>} */ (group);
}

/**
 * The stages of `repo` over its layers, or of the top-level scope for `null`.
 * @param {import('../config/load.js').Configuration} config
 * @param {string|null} repo
 * @returns {Record<string, unknown>}
 */
const stagesOf = (config, repo) => config.scope(repo)?.plugin_registry?.stages ?? {};

/**
 * The stages of `repo`, which define `stage`.
 * @param {import('../config/load.js').Configuration} config
 * @param {string} repo
 * @param {string} stage
 * @returns {Record<string, unknown>}
 * @throws {Error} when the repo has no definition for the stage
 */
function definedStages(config, repo, stage) {
  const stages = stagesOf(config, repo);
  if (stages[stage] === undefined) throw new Error(noDefinition(repo, stage));
  return stages;
}

/** The problem of a repo that has no definition for `stage` (F-205 D3). */
const noDefinition = (/** @type {string|null} */ repo, /** @type {string} */ stage) =>
  `repo '${repo}' has no definition for the stage '${stage}' (a command, a list of shared definitions, or none)`;

/** Whether `value` is the command of `stage`: a map of scope to command for `repo.test`, else a command. */
const isCommand = (stage, value) =>
  stage === 'repo.test'
    ? isMapping(value) &&
      Object.keys(value).length > 0 &&
      Object.values(value).every((command) => typeof command === 'string')
    : typeof value === 'string';

/**
 * A shared definition's key: a key under no reserved prefix, by the pattern
 * of the `Stages` schema (F-205 D1): its negative lookahead, beside the
 * `notify.` channel pattern (D2).
 */
const SHARED = new RegExp(
  /** @type {string} */ (
    Object.keys(BACKLOG_SCHEMA.$defs.Stages.patternProperties).find((pattern) => pattern.startsWith('^(?!'))
  ),
);

/**
 * The definitions of the defined `stage` in `stages`, or the first problem
 * and the path under `stages` where it is: an empty list, a list that names no
 * shared definition, or a definition with no command under the stage's key.
 * @param {Record<string, unknown>} stages
 * @param {string} stage
 * @returns {{ named: Array<{ name: string, definition: Definition }> } | { problem: string, at: string[] }}
 */
function resolveStage(stages, stage) {
  const value = stages[stage];
  if (value === 'none') return { named: [] };
  const key = stageKey(stage);
  /** @type {Array<{ definition: unknown, at: string[] }>} */
  let named;
  if (typeof value === 'string') named = [{ definition: { [key]: value }, at: [stage] }];
  else if (!Array.isArray(value)) named = [{ definition: value, at: [stage] }];
  else if (value.length === 0) {
    // A stage that runs nothing says so with `none` (D-88): an empty list would skip every check.
    return { problem: `stage '${stage}' has an empty list; write none to run nothing`, at: [stage] };
  } else {
    named = [];
    for (const [i, name] of value.entries()) {
      if (!Object.hasOwn(stages, name) || !SHARED.test(name)) {
        return {
          problem: `stage '${stage}' names '${name}', which is not a shared definition`,
          at: [stage, String(i)],
        };
      }
      named.push({ definition: stages[name], at: [name] });
    }
  }
  const what = stage === 'repo.test' ? 'map of scope to command' : 'command';
  for (const { definition, at } of named) {
    if (!isCommand(stage, /** @type {Definition} */ (definition)[key])) {
      return { problem: `stage '${stage}' has no ${what} under '${key}' in '${at[0]}'`, at: [...at, key] };
    }
  }
  return {
    named: named.map(({ definition, at }) => ({ name: at[0], definition: /** @type {Definition} */ (definition) })),
  };
}

/**
 * The single-command stages: each named stage that the schema defines as a
 * `Stage`. The other, `repo.change`, holds a group, which `open_pr` reads
 * (D4); the `notify.<channel>` channels are a pattern of the schema, not a
 * named stage.
 */
const SINGLE = new Set(
  Object.entries(BACKLOG_SCHEMA.$defs.Stages.properties)
    .filter(([, schema]) => schema.$ref === '#/$defs/Stage')
    .map(([stage]) => stage),
);

/** The repo stages: each named stage of the schema under `repo.`, which every repo resolves (F-205 D3). */
export const REPO_STAGES = Object.freeze(
  Object.keys(BACKLOG_SCHEMA.$defs.Stages.properties).filter((stage) => stage.startsWith('repo.')),
);

/**
 * The start faults of the stages of the top-level scope and of each repo
 * scope: one `stage` fault for each `repo.` stage that a repo cannot resolve
 * from the top level or its own entry (F-205 D3), at the repo entry's file and
 * path, and one for each defined `SINGLE` stage whose list is empty or names no
 * shared definition, or whose definition holds no command under the stage's key.
 * Each is at the file and path that write it, once, though every repo scope
 * holds the top-level stages too.
 * @param {import('../config/load.js').Configuration} config
 * @returns {import('../config/files.js').Fault[]}
 */
export function stageFaults(config) {
  const repos = repoNames(config);
  /** @type {Map<string, import('../config/files.js').Fault>} */
  const faults = new Map();
  const add = (/** @type {{ file: string, path: string }} */ at, /** @type {string} */ message) =>
    faults.set(`${at.file}\0${at.path}\0${message}`, { ...at, rule: 'stage', message });
  for (const repo of [null, ...repos]) {
    const stages = stagesOf(config, repo);
    const layers = /** @type {import('../config/layers.js').Layer[]} */ (config.layers('backlog', repo));
    if (repo !== null) {
      for (const stage of REPO_STAGES) {
        if (stages[stage] !== undefined) continue;
        add(
          attribute(`/repos/${pointerToken(repo)}/plugin_registry/stages/${stage}`, layers),
          noDefinition(repo, stage),
        );
      }
    }
    for (const stage of Object.keys(stages)) {
      if (!SINGLE.has(stage)) continue;
      const resolved = resolveStage(stages, stage);
      if (!('problem' in resolved)) continue;
      add(attribute(`/plugin_registry/stages/${resolved.at.map(pointerToken).join('/')}`, layers), resolved.problem);
    }
  }
  return [...faults.values()];
}

/**
 * The view of a stage's command in one repo: the command view plus the repo
 * context and `change`, the repo's entry in `state.json`'s `changes`.
 * @param {import('./index.js').StepContext} ctx
 * @param {RepoContext} repoContext
 * @returns {Record<string, unknown>}
 */
export function stageView(ctx, repoContext) {
  const base = commandView(ctx, repoContext);
  return { ...base, change: /** @type {any} */ (base.changes)?.[repoContext.repo] };
}

/**
 * Stage the `failureSummary` block of the failed command `command` in the
 * work unit's `change.md`, and write the command's stdout to `bl`'s stderr
 * (`runPlugin` wrote its stderr there already). The `test` step's failing
 * test command and the `open_pr` step's refusing pre-push hook use it.
 * @param {import('./index.js').StepContext} ctx
 * @param {string} repo
 * @param {string} command  the command as the configuration writes it
 * @param {{ stdout: string, stderr: string, code: number }} ran  what `runPlugin` gave
 */
export function stageFailureSummary(ctx, repo, command, ran) {
  if (ran.stdout) process.stderr.write(ran.stdout);
  // stdout's last line ends before stderr's first, whether or not stdout ends in a newline.
  const output =
    ran.stdout && !ran.stdout.endsWith('\n') ? `${ran.stdout}\n${ran.stderr}` : `${ran.stdout}${ran.stderr}`;
  const block = failureSummary({ box: ctx.box, repo, command, code: ran.code, output });
  const unit = /** @type {string} */ (ctx.record.unit);
  ctx.stage((/** @type {import('../store/write.js').Writer} */ w) => w.change(unit, block));
}

/**
 * Run `stage` for each repo context in order: each definition's `key`
 * command through `runPlugin`, in the repo's `worktree_path`, with the
 * `stageView`. It stops at the first failure.
 * @param {import('./index.js').StepContext} ctx
 * @param {string} stage  a single-command stage, for example `repo.post-checkout`
 * @param {string} key  the stage's command key in a definition, for example `post-checkout`
 * @param {RepoContext[]} repos
 * @returns {Promise<{ outcome: 'success' } | { outcome: 'failure', repo: string, note?: string }>}
 * @throws {Error} on a stage with no definition for a repo, or a plugin crash
 */
export async function runStage(ctx, stage, key, repos) {
  for (const repoContext of repos) {
    const { repo, worktree_path } = repoContext;
    for (const definition of stageDefinitions(ctx.config, repo, stage)) {
      const view = stageView(ctx, repoContext);
      const { outcome, note } = await runPlugin(ctx, /** @type {string} */ (definition[key]), view, worktree_path);
      if (outcome === 'failure') return { outcome, repo, ...(note === undefined ? {} : { note }) };
    }
  }
  return { outcome: 'success' };
}

/**
 * `runStage` for a stage whose failure is a crash: `repo.pre-agent` (F-141) and
 * the checkout stages of `prepare` (F-143 D4).
 * @param {import('./index.js').StepContext} ctx
 * @param {string} stage
 * @param {string} key
 * @param {RepoContext[]} repos
 * @returns {Promise<void>}
 * @throws {Error} when the stage fails, naming the stage, the repo and the note
 */
export async function runStageOrCrash(ctx, stage, key, repos) {
  const ran = await runStage(ctx, stage, key, repos);
  if (ran.outcome === 'failure') {
    throw new Error(`${stage} failed in ${ran.repo}${ran.note === undefined ? '' : `: ${ran.note}`}`);
  }
}

/**
 * @typedef {{ stage: string, path: string, status: number, note: string|null }} BacklogStageResult
 *   one file's result: `status` the worst exit status of the stage's definitions on it, and
 *   `note` the last line that definition wrote to stderr, or `null`
 */

/**
 * Run the top-level `stage` (`backlog.format` or `backlog.lint`) once for each backlog
 * file and definition, in the backlog root, with the view `{ path }`
 * (steps.md, "Backlog Markdown", D-80; F-153 D4). Unlike `runStage`, it goes
 * on after a failure and keeps every file's status: a crash (exit 126, 127,
 * 128 or more, or a spawn error) is a result too, not an error. `none` runs
 * nothing.
 * @param {{ backlogDir: string, config: import('../config/load.js').Configuration }} ctx
 * @param {string} stage
 * @param {readonly string[]} files  backlog-relative paths
 * @returns {Promise<BacklogStageResult[]>}  one per file, in the order of `files`; `[]` for `none`
 * @throws {Error} when the stage has no definition, or a plugin's leftovers cannot be stopped
 */
export async function runBacklogStage(ctx, stage, files) {
  const key = stageKey(stage);
  const definitions = stageDefinitions(ctx.config, null, stage);
  const pluginCtx = /** @type {import('./index.js').StepContext} */ (/** @type {unknown} */ ({ id: stage }));
  /** @type {BacklogStageResult[]} */
  const results = [];
  if (definitions.length === 0) return results;
  for (const path of files) {
    let worst = { status: 0, note: /** @type {string|null} */ (null) };
    for (const [i, definition] of definitions.entries()) {
      const command = /** @type {string} */ (definition[key]);
      let ran;
      try {
        const { code, note } = await runPlugin(pluginCtx, command, { path }, ctx.backlogDir);
        ran = { status: code, note: note ?? null };
      } catch (error) {
        // A crash carries its exit status (`exitOutcome`); a scope that cannot be stopped does not.
        const { status, note } = /** @type {{ status?: number, note?: string|null }} */ (error);
        if (typeof status !== 'number') throw error;
        ran = { status, note: note ?? null };
      }
      if (i === 0 || ran.status > worst.status) worst = ran;
    }
    results.push({ stage, path, ...worst });
  }
  return results;
}
