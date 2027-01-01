/**
 * utop-backlog.js — a committed backlog of the uTop flow set that `bl-next` starts on, for the
 * tests that run `bl-next` as a process on it (`main.test.js` and
 * `resume.test.js`).
 */

import { existsSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { parse, stringify } from 'yaml';
import { agentEnv } from '../../adapters/launch.js';
import { renewer, startAt } from '../../commands/start.js';
import { fixtureText } from './config-fixture.js';
import { definedSteps, engineBacklog } from './engine-backlog.js';
import { fakeAgentPath } from './fake-agent.js';
import { SESSION_STEPS, UTOP_STEPS } from './flow-fixture.js';
import { commitFile, git } from './git.js';
import { spawnToFiles } from './spawn-files.js';
import { utopText } from './utop-pattern.js';

/** bl-next with the fake steps of the uTop flow set, which its flow set needs. */
const WITH_UTOP_STEPS = fileURLToPath(new URL('bl-next-utop-steps.js', import.meta.url));

/**
 * The names of the variables that a `bl` session gives its agent (`agentEnv`), with every one of
 * them set.
 */
export const SESSION_VARIABLES = Object.freeze(
  Object.keys(agentEnv(/** @type {any} */ ({ backlogDir: '', mode: 'headless', item: 'x', box: 'x' }))),
);

/**
 * The environment of a `bl-next` process in the fixture home `home`: `HOME` and
 * `XDG_CONFIG_HOME` in it, the walk for a backlog no higher than it, and no tmux, so it never
 * renames a real window. A `bl` session that runs the tests gives them its own variables
 * (`SESSION_VARIABLES`), such as its backlog and item; none of them reaches the child, so its `bl-next` never acts on the real
 * backlog. `extra` adds to it, or removes a variable whose value is undefined.
 * @param {string} home
 * @param {Record<string, string|undefined>} [extra]
 * @returns {Record<string, string>}
 */
export function blNextEnv(home, extra = {}) {
  const env = {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    BL_CEILING_DIRECTORIES: dirname(home),
    TMUX: undefined,
    BL_TMUX_WINDOW_ID: undefined,
    ...Object.fromEntries(SESSION_VARIABLES.map((name) => [name, undefined])),
    ...extra,
  };
  return /** @type {Record<string, string>} */ (
    Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined))
  );
}

/**
 * Run `bl-next <argv>` with the fake steps of the uTop flow set on the backlog of `ctx` (a
 * `utopBacklog`), from its fixture home, with a fake claude and codex for the start check.
 * `extra` adds to the environment, as `blNextEnv`'s does.
 * @param {{ backlogDir: string }} ctx
 * @param {string[]} argv
 * @param {Record<string, string|undefined>} [extra]
 * @param {{ stdin?: string }} [opts]  `stdin`: a file that the child reads as its stdin
 */
export function blNextOn(ctx, argv, extra = {}, { stdin } = {}) {
  const home = dirname(ctx.backlogDir);
  const env = blNextEnv(home, { BL_BACKLOG_DIR: ctx.backlogDir, PATH: fakeAgentPath('claude', 'codex'), ...extra });
  return spawnToFiles(process.execPath, [WITH_UTOP_STEPS, ...argv], { cwd: home, env, stdin }).closed;
}

/** The color scheme `mocha`, which the start check of `bl-next` needs. */
export const MOCHA = 'match: [bold]\n';

/** A rank graph, which uTop's rank boxes need at start: it ends the graphs list. */
const RANK_GRAPH = '  - { name: order, engine: rank, nodes: [feature, story] }\nrepos: {}\n';

/** The fixture's outcome schema, the text of each missing schema file of an agent or wait box. */
const OUTCOME_SCHEMA = fixtureText('schemas/implement.json');

/**
 * The files of a backlog, beside its flow set, that the start check of `bl-next` and `bl-child`
 * needs: the commands `commands`, the color scheme `mocha` and uTop's English templates,
 * which give the text of each alert kind and notify box.
 * Path under the backlog → text.
 * @param {string} [commands]  the text of `config/commands.yaml`
 * @returns {Record<string, string>}
 */
export const startFiles = (commands = 'run:\n  entry: run\n  help: run a story\n') => ({
  'config/commands.yaml': commands,
  'config/color-schemes/mocha.yaml': MOCHA,
  'config/templates/en.yaml': utopText('config/templates/en.yaml'),
});

/**
 * Write a prompt and an outcome schema file for each name of an agent or wait box of the flow set
 * of `ctx` that the backlog lacks, which the start check needs, and commit
 * the backlog.
 * @param {{ backlogDir: string, flowSet: import('../../engine/flow-set.js').FlowSet }} ctx
 */
export function commitAgentFiles(ctx) {
  const namesOf = (/** @type {string|Record<string, string>} */ value) =>
    typeof value === 'string' ? [value] : Object.values(value);
  const missing = (/** @type {string} */ dir, /** @type {string} */ name, /** @type {string} */ text) => {
    const path = join(ctx.backlogDir, 'config', dir, name);
    if (!existsSync(path)) writeFileSync(path, text);
  };
  for (const flow of Object.values(ctx.flowSet.flows)) {
    for (const node of Object.values(flow.nodes)) {
      if (!SESSION_STEPS.includes(/** @type {string} */ (node.step))) continue;
      const { prompt, schema } = /** @type {any} */ (node.with);
      for (const name of namesOf(prompt)) missing('prompts', name, 'Work\n');
      for (const name of namesOf(schema)) missing('schemas', name, OUTCOME_SCHEMA);
    }
  }
  git(ctx.backlogDir, 'add', '.');
  git(ctx.backlogDir, 'commit', '-q', '--allow-empty', '-m', 'agent files');
}

/**
 * A committed backlog of the uTop flow set with no step gates and with the flow files `flows`
 * added or replaced, the start files (`startFiles`) with the commands `commands`, the agent files
 * that the start check needs (`commitAgentFiles`), and the files `files`. Its context's flow set
 * is built with `catalogue`.
 * @param {object} [options]
 * @param {Record<string, string>} [options.flows]  flow file name → YAML text
 * @param {string} [options.commands]  the text of `config/commands.yaml`
 * @param {Readonly<Record<string, any>>} [options.catalogue]
 * @param {Record<string, string>} [options.files]  more files, path under the backlog → text
 * @param {string} [options.backlogYaml]  more top-level keys of `backlog.yaml`, for example a
 *   `plugin_registry`
 */
export function utopBacklog({ flows = {}, commands, catalogue = UTOP_STEPS, files = {}, backlogYaml = '' } = {}) {
  const ctx = engineBacklog({ 'defined-steps.yaml': definedSteps(), ...flows }, RANK_GRAPH + backlogYaml, catalogue, {
    ...files,
    ...startFiles(commands),
  });
  commitAgentFiles(ctx);
  return ctx;
}

/**
 * A `utopBacklog` with the `current` of a program's start over the step catalogue `catalogue`: after a
 * configuration file changes, `currentContext` makes the start again, with every check, as it does
 * in `bl-next` and `bl-child`.
 * @param {Readonly<Record<string, any>>} catalogue
 * @param {string} [commands]  the text of `config/commands.yaml` (`startFiles`)
 * @param {ReturnType<typeof utopBacklog>} [ctx]  the backlog, for example a `copyBacklog` of one
 *   that a test file built once; by default a new `utopBacklog` with `commands`
 */
export function startedBacklog(catalogue, commands, ctx = utopBacklog({ commands })) {
  const operator = ctx.dirs.operatorDir;
  return {
    ...ctx,
    current: renewer(ctx.backlogDir, operator, () => startAt(ctx.backlogDir, { steps: catalogue, operator })),
  };
}

/**
 * Change the story definition in `config/items/story.yaml` of the backlog of `ctx` with `edit`, which
 * changes the parsed file in place, and commit it, as a pull of another clone's change would leave it.
 * @param {{ backlogDir: string }} ctx
 * @param {(definition: any) => void} edit
 */
export function commitStoryDefinition(ctx, edit) {
  const path = join(ctx.backlogDir, 'config/items/story.yaml');
  const definition = parse(readFileSync(path, 'utf8'));
  edit(definition);
  commitFile(
    ctx.backlogDir,
    'config/items/story.yaml',
    stringify(definition),
    'chore: a change of the story definition',
  );
}
