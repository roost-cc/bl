/**
 * backlog-yaml.js — the migration step that writes `backlog.yaml` from
 * today's `backlog.json` and components (F-146 D4, S-2092). It runs first,
 * because `bl-init roost` (the next step) keeps a `backlog.yaml` that exists.
 *
 * It starts from the seed's `backlog.yaml` (`next/seed/roost/`), so every key
 * that no rule below names keeps its seed value, and the seed's comments
 * stay. Then:
 *
 * - `repos`: one entry for each repo of `backlog.json` `repos` and each
 *   component's `repo`, with its `path` and `deployable` (F-143 Decision A1),
 *   and every `repo.` stage but `repo.change`. A stage is the list of the
 *   plugins that today's `plugins-<stage>` names, each a shared definition, or
 *   `none` (steps.md, "The stages `bl` calls", the "Today's stage" column,
 *   D-80). `repo.change` is the seed's GitHub group at the top level (D-83).
 * - the shared definitions: each plugin that a repo stage names, with its
 *   command under the stage's key and the stage's fields. A plugin that a
 *   repo's `overrides` change is defined in that repo's entry.
 * - `backlog.format` and `backlog.lint`: the command of the `.md` entry of
 *   `language_dispatch.format` and `.lint`, or `none` (D-80).
 * - `worktrees` from `backlog.json` (F-143 Decision A2), and `time_zone`, the
 *   workstation's IANA zone (F-193 Decision A5).
 *
 * Each command's template variables take their new names (steps.md, "Names
 * `bl` defines", D-81). Each `backlog.json` key with no new home is a line of
 * the step's output, with its source.
 */

import { readFileSync } from 'fs';
import { join } from 'path';
import { isDeepStrictEqual } from 'util';
import { parse, parseDocument } from 'yaml';
import { REPO_STAGES, stageKey } from '../config/check.js';

/** The seed whose `backlog.yaml` the step starts from, and whose test scopes it reads. */
const SEED = new URL('../seed/roost/', import.meta.url);

/**
 * Today's repo stages, by the name of their `plugins-<stage>` key: the new
 * stage (steps.md, "The stages `bl` calls", "Today's stage"), and the fields
 * a definition of it carries beside its command (steps.md, "Plugins").
 */
const STAGES = Object.freeze({
  bootstrap: { stage: 'repo.post-checkout', fields: [] },
  workon: { stage: 'repo.pre-agent', fields: [] },
  test: { stage: 'repo.test', fields: [] },
  regenerate: { stage: 'repo.regenerate', fields: ['paths'] },
  cleanup: { stage: 'repo.cleanup', fields: [] },
});

/**
 * Today's template variables in a repo stage's command, and their new names
 * (D-81). A command that uses another name stops the step.
 */
const REPO_VARIABLES = Object.freeze({ repoPath: '{{repo_path}}', worktreePath: '{{worktree_path}}' });

/**
 * The same for a `backlog.` stage, which runs in the backlog root with the
 * view `{ path }` (F-153 D4): `roostDir`, the backlog's parent, is `..` there.
 */
const BACKLOG_VARIABLES = Object.freeze({ path: '{{path}}', roostDir: '..' });

/** The only forge today's `bl` has; the seed's `repo.change` is its group (D-79, D-84). */
const FORGE = 'github';

/** The top-level keys of `backlog.json` with no new home, and where each went. */
const DROPPED = Object.freeze({
  title: 'backlog.yaml has no title (next/config/schemas/backlog.schema.json)',
  dictionaries: 'the backlog\'s dictionary.yaml (migration.md, "Dictionaries")',
  session_stack: "the seed's guard-docker partial and config/permissions.yaml (F-154 Decision A1, S-1672)",
  agent: 'the profiles of config/agents.yaml that each agent step names (D-498)',
  review_agent: 'the profiles of config/agents.yaml that each agent step names (D-498)',
  effort: "the agent step's with.effort, else the item's effort attribute (F-154 Decision A2)",
  local: 'the local profile of config/agents.yaml (D-498)',
  updates: 'removed with bl updates (items.md, "Not carried over")',
  forge: "the four-layer cascade and the forge key go; repo.change is the seed's GitHub group (D-83, D-84)",
});

/** The keys of a `backlog.json` repo entry with no new home, and where each went. */
const DROPPED_REPO_KEYS = Object.freeze({
  update_tests: 'removed with bl updates (items.md, "Not carried over")',
});

/**
 * The text of the new `backlog.yaml` for the backlog at `root`, and one line
 * for each `backlog.json` key with no new home. Throws, naming the key, on
 * what no rule covers: a component's repo that `backlog.json` does not list,
 * a forge other than GitHub, a key with no rule, or a template variable with
 * no new name.
 * @param {string} root
 * @param {readonly import('./old-items.js').OldItem[]} items  today's items
 * @param {string} timeZone  an IANA zone name
 * @returns {{ text: string, dropped: string[] }}
 */
export function backlogYaml(root, items, timeZone) {
  const old = JSON.parse(readFileSync(join(root, 'backlog.json'), 'utf8'));
  const doc = parseDocument(readFileSync(new URL('backlog.yaml', SEED), 'utf8'));
  /** @type {string[]} */
  const dropped = [];
  const drop = (/** @type {string} */ key, /** @type {string} */ source) =>
    dropped.push(`backlog.json ${key}: dropped, ${source}`);

  for (const key of Object.keys(old)) {
    if (Object.hasOwn(DROPPED, key)) drop(key, DROPPED[key]);
    else if (!['repos', 'worktrees', 'plugins', 'language_dispatch'].includes(key)) {
      throw new Error(`backlog.json has the key '${key}', which no migration rule names`);
    }
  }
  if (old.forge !== undefined && old.forge !== FORGE) {
    throw new Error(`backlog.json forge is '${old.forge}': the migration knows only the ${FORGE} forge`);
  }

  const plugins = old.plugins ?? {};
  const { repos, shared, used } = repoEntries(old, items, plugins, drop);
  const backlog = backlogStages(old.language_dispatch ?? {}, plugins, used, drop);
  for (const name of Object.keys(plugins)) {
    if (used.has(name)) continue;
    drop(`plugins.${name}`, name === old.forge ? DROPPED.forge : 'no stage uses it (D-83)');
  }

  doc.set('time_zone', timeZone);
  doc.set('worktrees', old.worktrees);
  doc.set('repos', repos);
  for (const [stage, value] of Object.entries({ ...backlog, ...shared })) {
    doc.setIn(['plugin_registry', 'stages', stage], value);
  }
  return { text: doc.toString({ lineWidth: 100, flowCollectionPadding: false }), dropped };
}

/**
 * The `repos` map, the top-level shared definitions, and the names of the
 * plugins they use.
 * @param {any} old  `backlog.json`
 * @param {readonly import('./old-items.js').OldItem[]} items
 * @param {Record<string, any>} plugins  `backlog.json` `plugins`
 * @param {(key: string, source: string) => void} drop
 */
function repoEntries(old, items, plugins, drop) {
  const oldRepos = old.repos ?? {};
  for (const item of items) {
    const repo = item.type === 'component' ? item.frontmatter.repo : undefined;
    if (repo !== undefined && !Object.hasOwn(oldRepos, repo)) {
      throw new Error(`${item.id} (${item.path}) names the repo '${repo}', which backlog.json repos does not list`);
    }
  }
  const scopes = testScopes();
  /** @type {Record<string, Record<string, unknown>>} */
  const shared = {};
  const used = new Set();
  /** @type {Record<string, unknown>} */
  const repos = {};
  for (const [repo, entry] of Object.entries(oldRepos)) {
    const at = `repos.${repo}`;
    /** @type {Record<string, unknown>} */
    const stages = Object.fromEntries(REPO_STAGES.filter((s) => s !== 'repo.change').map((s) => [s, 'none']));
    /** @type {Record<string, Record<string, unknown>>} */
    const own = {};
    // Today's registry for work in the repo: its overrides merged over the top level, one level deep.
    const overrides = entry.overrides?.plugins ?? {};
    const registry = { ...plugins };
    for (const [name, def] of Object.entries(overrides)) registry[name] = { ...plugins[name], ...def };
    const usedHere = new Set();
    for (const [key, value] of Object.entries(entry)) {
      if (['path', 'deployable', 'overrides'].includes(key)) continue;
      if (Object.hasOwn(DROPPED_REPO_KEYS, key)) {
        drop(`${at}.${key}`, DROPPED_REPO_KEYS[key]);
        continue;
      }
      const oldStage = key.match(/^plugins-(.+)$/)?.[1];
      if (oldStage === undefined) {
        throw new Error(`backlog.json ${at} has the key '${key}', which no migration rule names`);
      }
      const mapped = STAGES[oldStage];
      if (mapped === undefined) {
        drop(`${at}.${key}`, `the ${oldStage} stage goes (steps.md, "The stages bl calls", D-80)`);
        continue;
      }
      // As today: a name counts only when the registry gives it a command for the stage.
      const names = value.filter((/** @type {string} */ name) => registry[name]?.[oldStage] !== undefined);
      if (names.length > 0) stages[mapped.stage] = names;
      for (const name of names) {
        const part = definition(registry[name], oldStage, mapped, scopes, `${at} plugin ${name}`);
        const top =
          plugins[name]?.[oldStage] === undefined ? null : definition(plugins[name], oldStage, mapped, scopes, '');
        const target = isDeepStrictEqual(part, top) ? shared : own;
        target[name] = { ...target[name], ...part };
        usedHere.add(name);
        used.add(name);
      }
    }
    for (const key of Object.keys(entry.overrides ?? {})) {
      if (key !== 'plugins') drop(`${at}.overrides.${key}`, 'the four-layer cascade goes (D-83)');
    }
    for (const name of Object.keys(overrides)) {
      if (!usedHere.has(name)) drop(`${at}.overrides.plugins.${name}`, 'no stage of the repo uses it (D-83)');
    }
    repos[repo] = {
      path: entry.path,
      deployable: entry.deployable,
      plugin_registry: { stages: { ...stages, ...own } },
    };
  }
  return { repos, shared, used };
}

/**
 * A plugin's shared definition for one stage: its command under the new
 * stage's key (for `repo.test`, the same command for each scope), plus the
 * stage's fields that the plugin sets.
 * @param {Record<string, unknown>} plugin
 * @param {string} oldStage
 * @param {{ stage: string, fields: string[] }} mapped
 * @param {string[]} scopes
 * @param {string} where  for the error of an unknown variable
 */
function definition(plugin, oldStage, mapped, scopes, where) {
  const command = renamed(/** @type {string} */ (plugin[oldStage]), REPO_VARIABLES, where);
  const value = mapped.stage === 'repo.test' ? Object.fromEntries(scopes.map((s) => [s, command])) : command;
  const fields = mapped.fields.filter((f) => plugin[f] !== undefined).map((f) => [f, plugin[f]]);
  return { [stageKey(mapped.stage)]: value, ...Object.fromEntries(fields) };
}

/**
 * `backlog.format` and `backlog.lint`: the `.md` entry of each
 * `language_dispatch` stage, as its plugin's command, or `none`. Every other
 * entry is a line of the output: a repo's format and lint call the repo's
 * own entry point (D-80).
 * @param {Record<string, Record<string, string|string[]>>} dispatch
 * @param {Record<string, any>} plugins
 * @param {Set<string>} used
 * @param {(key: string, source: string) => void} drop
 */
function backlogStages(dispatch, plugins, used, drop) {
  /** @type {Record<string, string>} */
  const stages = { 'backlog.format': 'none', 'backlog.lint': 'none' };
  for (const [stage, byExtension] of Object.entries(dispatch)) {
    for (const [extension, value] of Object.entries(byExtension)) {
      const at = `language_dispatch.${stage}.${extension}`;
      if (extension !== '.md' || !['format', 'lint'].includes(stage)) {
        drop(at, `a repo's repo.format and repo.lint call the repo's own entry point (steps.md, D-80)`);
        continue;
      }
      const names = [value].flat();
      if (names.length !== 1)
        throw new Error(`backlog.json ${at} names ${names.length} plugins; the migration takes one`);
      const command = plugins[names[0]]?.[stage];
      if (command === undefined) continue;
      stages[`backlog.${stage}`] = renamed(command, BACKLOG_VARIABLES, `${at} plugin ${names[0]}`);
      used.add(names[0]);
    }
  }
  return stages;
}

/**
 * `command` with each of today's `{{name}}` in its new form from `variables`.
 * @param {string} command
 * @param {Readonly<Record<string, string>>} variables
 * @param {string} where  what names the command, for the error
 * @throws {Error} on a name that `variables` does not hold
 */
function renamed(command, variables, where) {
  return command.replace(/\{\{([^{}]*)\}\}/g, (match, name) => {
    if (Object.hasOwn(variables, name)) return variables[name];
    throw new Error(`backlog.json ${where}: the template variable ${match} has no new name (steps.md, D-81)`);
  });
}

/**
 * The scopes of the seed's `test` steps: the `with.scope` of each defined
 * step that uses `test` (steps.md, "The `test` step", D-88). Each repo's
 * `repo.test` declares one command for each.
 * @returns {string[]}
 */
function testScopes() {
  const { defined_steps } = parse(readFileSync(new URL('config/flows/defined-steps.yaml', SEED), 'utf8'));
  return Object.values(defined_steps)
    .filter((step) => step.use === 'test')
    .map((step) => step.with.scope);
}

/** @type {import('./txn.js').MigrationStep} */
export const BACKLOG_YAML = Object.freeze({
  name: 'backlog-yaml',
  run({ root, items, ops }) {
    const { text, dropped } = backlogYaml(root, items, Intl.DateTimeFormat().resolvedOptions().timeZone);
    ops.write(join(root, 'backlog.yaml'), text);
    for (const line of dropped) console.log(line);
  },
});
