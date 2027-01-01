// Fixture backlogs for tests of the one configuration load (`config/load.js`):
// a home directory with the files a test names, the load on it, and the fault
// lines of a load that must fail.
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { isMap, isScalar, parse, parseDocument, stringify } from 'yaml';
import { ConfigurationFaults, REPO_STAGES } from '../../config/check.js';
import { KINDS } from '../../config/kinds.js';
import { loadConfiguration } from '../../config/load.js';
import { withEnv } from './env.js';
import { faultFacts } from './faults.js';
import { mkTempDir } from './tempdir.js';
import { utopText } from './utop-pattern.js';

/**
 * The smallest alert routing, `config/alerts.yaml`: each kind's key is
 * required, so every fixture backlog that loads `KINDS` has one.
 */
export const ALERTS = 'gated: []\nended: []\nnotify: []\n';

/** The path of the shop's alert routing under a fixture home. */
export const ALERTS_PATH = 'backlog/config/alerts.yaml';

/**
 * The smallest language file, `config/templates/en.yaml`: `bl-next`'s start
 * check needs a template file for the backlog's `language: en`,
 * with a text for each alert kind. A flow set with
 * `notify` boxes needs their templates too, as uTop's `templates/en.yaml` has.
 */
export const TEMPLATES = "gated: '{{item_id}} is held'\nended: '{{item_id}}: bl ended'\n";

/** The path of the shop's English language file under a fixture home. */
export const TEMPLATES_PATH = 'backlog/config/templates/en.yaml';

/**
 * The smallest top-level backlog stages: `backlog.yaml` must define
 * `backlog.format` and `backlog.lint` at the top level.
 */
export const BACKLOG_STAGES = Object.freeze({ 'backlog.format': 'none', 'backlog.lint': 'none' });

/**
 * The worktree root of a fixture `backlog.yaml` that sets none: `worktrees`
 * is a required top-level key.
 */
export const WORKTREES = 'worktrees';

/**
 * The required top-level keys of a fixture `backlog.yaml` that the tests do
 * not vary, with their values: `worktrees` (`WORKTREES`) and `time_zone`.
 */
export const TOP_LEVEL_KEYS = Object.freeze({ worktrees: WORKTREES, time_zone: 'UTC' });

/** The paths of a stage map in a `backlog.yaml` or a repo entry, outermost first. */
const REGISTRY_PATHS = [['plugin_registry'], ['plugin_registry', 'stages']];

/** Whether the YAML node at `path` under `node` is missing or a mapping. */
const mappingOrMissing = (/** @type {any} */ node, /** @type {string[]} */ path) =>
  !node.hasIn(path) || isMap(node.getIn(path, true));

/**
 * `text`, a `backlog.yaml`, with the required keys that it does not set: each
 * stage of `BACKLOG_STAGES` that its `plugin_registry.stages` does not set,
 * each key of `TOP_LEVEL_KEYS`, and in each repo entry that is a mapping, its
 * `path`, which is the repo's name, its `deployable` and its `public`, which
 * are `false`, and `none` for each stage of `REPO_STAGES` that neither
 * the top level nor the entry sets. A test of a repo that does not
 * resolve a stage writes its `backlog.yaml` with `rawFixture`. A text that does
 * not parse, is not a mapping, or has a `plugin_registry` or a `stages` that is
 * not a mapping, comes back unchanged, so a test of that fault reaches the
 * load: `yaml` finds an unresolved alias only when it writes the text. A repo
 * entry with such a `plugin_registry` or `stages` gets no stage.
 * @param {string} text
 */
export function withRequiredKeys(text) {
  const doc = parseDocument(text);
  if (doc.errors.length > 0 || !isMap(doc.contents)) return text;
  if (!REGISTRY_PATHS.every((path) => mappingOrMissing(doc, path))) return text;
  for (const [stage, value] of Object.entries(BACKLOG_STAGES)) {
    const path = ['plugin_registry', 'stages', stage];
    if (!doc.hasIn(path)) doc.setIn(path, value);
  }
  for (const [key, value] of Object.entries(TOP_LEVEL_KEYS)) if (!doc.has(key)) doc.set(key, value);
  const repos = doc.get('repos', true);
  for (const { key, value } of isMap(repos) ? repos.items : []) {
    if (!isMap(value)) continue;
    if (!value.has('path')) value.set('path', String(isScalar(key) ? key.value : key));
    if (!value.has('deployable')) value.set('deployable', false);
    if (!value.has('public')) value.set('public', false);
    if (!REGISTRY_PATHS.every((path) => mappingOrMissing(value, path))) continue;
    for (const stage of REPO_STAGES) {
      const path = ['plugin_registry', 'stages', stage];
      if (!doc.hasIn(path) && !value.hasIn(path)) value.setIn(path, 'none');
    }
  }
  try {
    return doc.toString();
  } catch {
    return text;
  }
}

/**
 * The repo entry `name` as `withRequiredKeys` fills an empty one: its `path`,
 * its `deployable`, its `public` and `none` for each stage of `REPO_STAGES`.
 * @param {string} name
 */
export const filledEntry = (name) => ({
  path: name,
  deployable: false,
  public: false,
  plugin_registry: { stages: Object.fromEntries(REPO_STAGES.map((stage) => [stage, 'none'])) },
});

/**
 * The scope of the repo `name` whose entry `withRequiredKeys` filled: the top
 * level `top`, then `more` of the entry's own keys, then `filledEntry(name)`,
 * with the top level's stages and the entry's in one map.
 * @param {{ plugin_registry: { stages: Record<string, unknown> } } & Record<string, unknown>} top
 * @param {string} name
 * @param {Record<string, unknown>} [more]
 */
export function filledScope(top, name, more = {}) {
  const entry = filledEntry(name);
  const stages = { ...top.plugin_registry.stages, ...entry.plugin_registry.stages };
  return { ...top, ...more, ...entry, plugin_registry: { stages } };
}

/** The path of the backlog's `backlog.yaml` under a fixture home. */
export const BACKLOG_PATH = 'backlog/backlog.yaml';

/** The text of the file `name` of `next/test/fixtures/`. */
export const fixtureText = (/** @type {string} */ name) =>
  readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');

/**
 * The `initial`, `statuses` and `properties` of the uTop item type `type`, from
 * the pattern `utop` (`utopText`), as YAML lines. A test's
 * item definition that writes only `dir:` and its parents adds them.
 * @param {'story'|'feature'|'batch'|'task'} type
 * @returns {string}
 */
export function itemStatusLines(type) {
  const { initial, statuses, properties } = parse(utopText(`config/items/${type}.yaml`));
  return stringify({ initial, statuses, properties });
}

/**
 * The section names of the uTop item type `type`, from the pattern `utop` (`utopText`),
 * as YAML lines: each section with its `name` alone, so no section is required and none has an
 * initial text, but `TASK_LIST`. The uTop flow set names some of them, which the flow set checks,
 * so a test's item definition for the uTop flows adds them.
 * @param {'story'|'feature'|'batch'|'task'} type
 * @returns {string}
 */
export function itemSectionLines(type) {
  const { sections } = parse(utopText(`config/items/${type}.yaml`));
  return stringify({
    sections: sections.map((/** @type {{ name: string }} */ { name }) =>
      name === TASK_LIST.name ? TASK_LIST : { name },
    ),
  });
}

/**
 * The uTop task's task list section, whose list the store checks: its initial text is
 * a list of one item, so a test's new task passes that check.
 */
export const TASK_LIST = Object.freeze({ name: 'Task List', initial: '- [ ] `true`' });

/**
 * The statuses of a test's item type that uTop does not have (an epic, a
 * theme), as YAML lines: `open` and `closed`, one each, and no properties.
 */
export const OPEN_CLOSED_LINES = 'initial: open\nstatuses: { open: [open], closed: [closed] }\n';

/**
 * The agent files of every fixture backlog: the profiles of the pattern `utop`, and each prompt
 * and outcome schema of `next/test/fixtures/`: those of `implement` and of the session at a wait
 * box, the five result-kind schemas and the prompts of the review and triage boxes, path under
 * the home → text.
 */
export const AGENT_FILES = Object.freeze({
  'backlog/config/agents.yaml': utopText('config/agents.yaml'),
  ...Object.fromEntries(
    ['prompts', 'schemas'].flatMap((dir) =>
      readdirSync(new URL(`../fixtures/${dir}/`, import.meta.url)).map((name) => [
        `backlog/config/${dir}/${name}`,
        fixtureText(`${dir}/${name}`),
      ]),
    ),
  ),
});

/**
 * A home directory with a backlog in `<home>/backlog` and the operator's
 * directory in `<home>/.config/bl`, and `files` written under the home. The
 * backlog has `ALERTS` and `AGENT_FILES` unless `files` gives their paths,
 * and its `backlog.yaml` has the required keys that it does not set
 * (`withRequiredKeys`).
 * @param {Record<string, string>} files  path under the home → text
 */
export function fixture(files) {
  const home = mkTempDir('bl-load-');
  for (const [path, text] of Object.entries({ [ALERTS_PATH]: ALERTS, ...AGENT_FILES, ...files })) {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    writeFileSync(join(home, path), path === BACKLOG_PATH ? withRequiredKeys(text) : text);
  }
  return { home, backlogDir: join(home, 'backlog'), operatorDir: join(home, '.config', 'bl') };
}

/**
 * `fixture`, with `backlog.yaml` written as `text` is: `withRequiredKeys` adds
 * nothing, so a test can leave out a required key or stage.
 * @param {string} text
 */
export function rawFixture(text) {
  const dirs = fixture({});
  writeFileSync(join(dirs.backlogDir, 'backlog.yaml'), text);
  return dirs;
}

/**
 * `loadConfiguration` on the fixture, with `$HOME` its home.
 * @param {{ home: string, backlogDir: string, operatorDir: string }} dirs
 * @param {readonly import('../../config/kinds.js').Kind[]} [kinds]
 */
export function load({ home, backlogDir, operatorDir }, kinds = KINDS) {
  return withEnv({ HOME: home }, () => loadConfiguration({ backlogDir, operatorDir, kinds }));
}

/**
 * The store context of the fixture (`StoreContext`, `store/items.js`): its backlog, the load on
 * it, and no task-list sections, as a backlog with no flow set has none.
 * @param {{ home: string, backlogDir: string, operatorDir: string }} dirs
 */
export const storeContext = (dirs) => ({ backlogDir: dirs.backlogDir, config: load(dirs), taskLists: {} });

/**
 * The faults of a load that must fail, in the order and with the files that `ConfigurationFaults`
 * shows.
 * @param {{ home: string, backlogDir: string, operatorDir: string }} dirs
 * @param {readonly import('../../config/kinds.js').Kind[]} [kinds]
 */
export function loadFaults(dirs, kinds) {
  try {
    load(dirs, kinds);
  } catch (error) {
    if (error instanceof ConfigurationFaults) return error.faults;
    throw error;
  }
  assert.fail('the load gave no fault');
}

/**
 * The faults of a load that must fail, each as `<file>: <path>: <rule>`.
 * @param {{ home: string, backlogDir: string, operatorDir: string }} dirs
 * @param {readonly import('../../config/kinds.js').Kind[]} [kinds]
 */
export const faultLines = (dirs, kinds) => faultFacts(loadFaults(dirs, kinds));
