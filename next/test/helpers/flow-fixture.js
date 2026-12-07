// Fixture flow sets for tests of `buildFlowSet` (`engine/flow-set.js`,
// `engine/derive.js`): the uTop flow set, fake code steps, the flow set of a
// fixture backlog, and the fault lines of a flow set that must fail.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'fs';
import { fileURLToPath } from 'url';
import { stringify } from 'yaml';
import { ConfigurationFaults } from '../../config/check.js';
import { buildFlowSet } from '../../engine/flow-set.js';
import { fixture, itemStatusLines, load } from './config-fixture.js';

// The code steps whose boxes need agent files at start (F-156 D2), for tests of
// layers that may not import steps/.
export { SESSION_STEPS } from '../../steps/capacity.js';

const FLOWS = fileURLToPath(new URL('../fixtures/flows/', import.meta.url));
const ITEMS = fileURLToPath(new URL('../fixtures/items/', import.meta.url));
const BACKLOG = 'color_scheme: mocha\nlanguage: en\nrepos: {}\nid_prefixes:\n  S: story\n';

/** The `.yaml` file names of the fixture directory `dir`. */
const yamlNames = (/** @type {string} */ dir) => readdirSync(dir).filter((name) => name.endsWith('.yaml'));

/** The uTop flow set: file name → text. */
export const UTOP = Object.fromEntries(yamlNames(FLOWS).map((name) => [name, readFileSync(FLOWS + name, 'utf8')]));

/**
 * An item definition for each uTop type, with its `initial`, statuses and properties
 * (`itemStatusLines`): file name → text. Each flow names its type's statuses (F-191 D2).
 */
const UTOP_ITEMS = Object.fromEntries(
  yamlNames(ITEMS).map((name) => [
    name,
    `dir: items\n${itemStatusLines(/** @type {any} */ (name.replace(/\.yaml$/, '')))}`,
  ]),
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
 * `with:`, with the outcomes of steps.md's catalogue: `failure` is not used
 * by `cleanup`, `increment`, `prepare`, `rank` and `succeed`. The schema of
 * `agent` names the property `agents`, which the entries' `--agent` options
 * set (F-152 D4).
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
  ...['cleanup', 'increment', 'prepare', 'rank', 'succeed'].map((name) => [name, step({}, ['success'])]),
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
  for (const [name, text] of Object.entries({ ...UTOP_ITEMS, ...items }))
    written[`backlog/config/items/${name}`] = text;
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
 * The fault lines of a flow set that must fail.
 * @param {Record<string, string|object>} files
 * @param {Record<string, any>} catalogue
 * @param {Record<string, string>} [items]  item definition file name → YAML text
 */
export function faultLines(files, catalogue, items) {
  try {
    build(files, catalogue, items);
  } catch (error) {
    if (error instanceof ConfigurationFaults) return error.message.split('\n');
    throw error;
  }
  assert.fail('the flow set gave no fault');
}
