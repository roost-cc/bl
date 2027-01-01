// Fixture flow sets for tests of `buildFlowSet` (`engine/flow-set.js`,
// `engine/derive.js`): the uTop flow set, fake code steps, the flow set of a
// fixture backlog, and the fault lines of a flow set that must fail.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { parse, stringify } from 'yaml';
import { sectionLiterals } from '../../config/cel.js';
import { ConfigurationFaults } from '../../config/check.js';
import { buildFlowSet } from '../../engine/flow-set.js';
import { faultFacts } from './faults.js';
import { fixture, itemSectionLines, itemStatusLines, load, TASK_LIST } from './config-fixture.js';
import { utopDir } from './utop-pattern.js';

// The code steps whose boxes need agent files at start, for tests of
// layers that may not import steps/.
export { SESSION_STEPS } from '../../steps/capacity.js';

const FLOWS = join(utopDir(), 'config', 'flows');
const ITEMS = join(utopDir(), 'config', 'items');
const BACKLOG = 'color_scheme: mocha\nlanguage: en\nrepos: {}\nid_prefixes:\n  S: story\n';

/** The `.yaml` file names of the pattern directory `dir`. */
const yamlNames = (/** @type {string} */ dir) => readdirSync(dir).filter((name) => name.endsWith('.yaml'));

/** The uTop flow set of the pattern `utop`: file name → text. */
export const UTOP = Object.fromEntries(yamlNames(FLOWS).map((name) => [name, readFileSync(join(FLOWS, name), 'utf8')]));

/**
 * An item definition for each uTop type, with its `initial`, statuses and properties
 * (`itemStatusLines`) and its sections (`itemSectionLines`): file name → text. Each flow names
 * its type's statuses and sections.
 */
const UTOP_ITEMS = Object.fromEntries(
  yamlNames(ITEMS).map((name) => {
    const type = /** @type {any} */ (name.replace(/\.yaml$/, ''));
    return [name, `dir: items\n${itemStatusLines(type)}${itemSectionLines(type)}`];
  }),
);

/**
 * A fake code step that ends with `success`.
 * @param {Record<string, unknown>|null} [schema]  its `with` schema
 * @param {('success'|'failure')[]} [outcomes]  the outcomes it can return; both by default
 */
export const step = (schema = null, outcomes = ['success', 'failure']) => ({
  outcomes,
  with: schema,
  run: async () => 'success',
});

/**
 * The code steps that the uTop flow set names, as fake steps that take any
 * `with:`, with the outcomes of the real steps: `failure` is not used
 * by `cleanup`, `increment`, `prepare`, `rank`, `set_status` and `succeed`. The schema of
 * `agent` names the property `agents`, which the entries' `--agent` options
 * set.
 */
export const UTOP_STEPS = Object.fromEntries([
  ['agent', step({ type: 'object', properties: { agents: {} } })],
  ...[
    'assert',
    'fast_forward',
    'join',
    'merge',
    'notify',
    'open_pr',
    'release',
    'run_children',
    'run_task_list',
    'test',
    'wait',
  ].map((name) => [name, step({})]),
  ...['cleanup', 'increment', 'prepare', 'rank', 'set_status', 'succeed'].map((name) => [name, step({}, ['success'])]),
]);

/**
 * An item definition whose statuses are `open` and `closed`, `initial` the first `open` status,
 * as YAML text: for a test's own item type or statuses.
 * @param {string[]} open
 * @param {string[]} [closed]
 */
export const statusItem = (open, closed = []) =>
  stringify({ dir: 'items', initial: open[0], statuses: { open, closed } });

/**
 * The configuration and the flow set of a fixture backlog whose `config/flows/` holds `files`,
 * and whose `config/items/` holds the uTop item definitions with `items` added or replaced.
 * @param {Record<string, string|object>} files  file name → YAML text, or a value to write as YAML
 * @param {Record<string, any>} catalogue
 * @param {Record<string, string>} [items]  item definition file name → YAML text
 */
export function buildLoaded(files, catalogue, items = {}) {
  const written = { 'backlog/backlog.yaml': BACKLOG };
  for (const [name, value] of Object.entries(files)) {
    written[`backlog/config/flows/${name}`] = typeof value === 'string' ? value : stringify(value);
  }
  for (const [name, text] of Object.entries(UTOP_ITEMS)) written[`backlog/config/items/${name}`] = text;
  for (const [name, text] of Object.entries(items))
    written[`backlog/config/items/${name}`] = withUtopSections(name.replace(/\.yaml$/, ''), text);
  const dirs = fixture(written);
  const config = load(dirs);
  return { config, backlogDir: dirs.backlogDir, flowSet: buildFlowSet(config, catalogue, dirs.backlogDir) };
}

/**
 * The flow set of a fixture backlog whose `config/flows/` holds `files`, as `buildLoaded` gives it.
 * @param {Record<string, string|object>} files  file name → YAML text, or a value to write as YAML
 * @param {Record<string, any>} catalogue
 * @param {Record<string, string>} [items]  item definition file name → YAML text
 */
export const build = (files, catalogue, items) => buildLoaded(files, catalogue, items).flowSet;

/**
 * The `supersede` entry of a test's own task flow, and the box it starts, as YAML lines under
 * `entries:` and `steps:`: the uTop story, feature and batch flows run that entry on their tasks
 * (`run_children`), which the start checks. The box `drop` runs `succeed`.
 */
export const TASK_SUPERSEDE = Object.freeze({
  entry: '      supersede: { from: [draft], run_states: [idle, waiting, gated, interrupted], start: drop }',
  step: '      drop: { use: succeed, success: { status: superseded, next: stop } }',
});

/** @type {Record<string, Set<string>>|undefined} each uTop type → the sections its flow names */
let flowSections;

/**
 * The item definition `text` of the type `type`, given each section that the uTop flow of `type`
 * names and `text` lacks, after its own: by name alone, and the task list with `TASK_LIST`. The
 * flow set checks those names, so a test's own definition of a uTop type needs
 * them. The names come from the uTop flow set: each node's `with.section` and each section
 * literal of its conditions (`sectionLiterals`).
 * @param {string} type
 * @param {string} text
 * @returns {string}
 */
export function withUtopSections(type, text) {
  flowSections ??= Object.fromEntries(
    Object.entries(build(UTOP, UTOP_STEPS).flows).map(([name, flow]) => [
      name,
      new Set([
        ...Object.values(flow.nodes).flatMap((node) => {
          const section = /** @type {any} */ (node.with)?.section;
          return typeof section === 'string' ? [section] : [];
        }),
        ...flow.conditions.flatMap(({ ast }) => [...sectionLiterals(ast)]),
      ]),
    ]),
  );
  const named = flowSections[type];
  if (named === undefined) return text;
  const definition = parse(text) ?? {};
  const own = /** @type {Array<{ name: string }>} */ (definition.sections ?? []);
  const added = [...named]
    .filter((name) => !own.some((section) => section.name === name))
    .map((name) => (name === TASK_LIST.name ? TASK_LIST : { name }));
  return added.length === 0 ? text : stringify({ ...definition, sections: [...own, ...added] });
}

/**
 * The faults of a flow set that must fail, in the order and with the files that
 * `ConfigurationFaults` shows.
 * @param {Record<string, string|object>} files
 * @param {Record<string, any>} catalogue
 * @param {Record<string, string>} [items]  item definition file name → YAML text
 */
export function buildFaults(files, catalogue, items) {
  try {
    build(files, catalogue, items);
  } catch (error) {
    if (error instanceof ConfigurationFaults) return error.faults;
    throw error;
  }
  assert.fail('the flow set gave no fault');
}

/**
 * The faults of a flow set that must fail, each as `<file>: <path>: <rule>`.
 * @param {Record<string, string|object>} files
 * @param {Record<string, any>} catalogue
 * @param {Record<string, string>} [items]  item definition file name → YAML text
 */
export const faultLines = (files, catalogue, items) => faultFacts(buildFaults(files, catalogue, items));
