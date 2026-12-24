/**
 * load.js — the one load of the configuration (F-136 D8).
 *
 * `loadConfiguration` reads every file of every kind, layers it per scope
 * (D4), and checks each layered result against its kind's schema. Then it
 * takes the shop predicates from the top-level scope (F-140 D2), compiles each
 * CEL string the schemas mark in the environment they give (D5), runs the CEL
 * self-test (D6), reads and parses the partials (D7), and reads the prompts
 * and compiles the outcome schemas of the shop (F-141 D2). It then throws
 * `ConfigurationFaults` with every fault, or returns the frozen configuration.
 * Nothing reads a configuration file after it returns (architecture.md,
 * "Configuration loads once").
 */

import { readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import Mustache from 'mustache';
import { celEnvironment, celSelfTest, predicateArity } from './cel.js';
import { ConfigurationFaults, attribute, compileCel, shapeChecker } from './check.js';
import { MARKER_LINE } from '../lib/conflict-marker.js';
import { pointerToken, readYaml } from './files.js';
import { applyLayers, bothAxes, reposLayers, scopesOf, whoAxis, whoEntries } from './layers.js';
import FLOWS_SCHEMA from './schemas/flows.schema.json' with { type: 'json' };

/** @typedef {import('./kinds.js').Kind} Kind */
/** @typedef {import('./layers.js').Layer} Layer */
/** @typedef {import('./layers.js').Source} Source */
/** @typedef {import('./files.js').Fault} Fault */
/** @typedef {import('./check.js').CelString} CelString */

/** The CEL inputs when the top-level scope gives no predicates. */
const NO_CEL_INPUTS = Object.freeze({ predicates: Object.freeze({}) });

/**
 * @typedef {object} Configuration
 * @property {(repo: string|null) => any} scope  the result of the `both` kind
 *   for work in `repo`, or outside any repo with `null`; `undefined` for a repo
 *   that the merged `repos` map does not name
 * @property {(kind: string, name?: string) => any} file  the result of a `who`
 *   or `none` kind; for a directory kind, of its file `name` (`en.yaml`), and
 *   `undefined` for a name that neither directory holds
 * @property {(kind: string) => string[]} names  the file names of a directory
 *   kind, sorted: each name that `file` takes (the flow set reads every file
 *   of `config/flows/`, F-139 D4)
 * @property {(kind: string, name?: string|null) => readonly Layer[]|undefined} layers
 *   the layers of that same result, lowest first, so that a check after the
 *   load names a fault's file by `attribute` (F-138 D3); for the `both` kind,
 *   of the scope of the repo `name`, the top level with none or `null`
 * @property {(name: string) => string|undefined} partial  the text of a partial,
 *   `undefined` for a name that neither directory holds; `render` takes it (D7)
 * @property {(name: string) => string|undefined} prompt  the text of the file
 *   `config/prompts/<name>`, `undefined` for a name it does not hold (F-141 D2)
 * @property {(name: string) => OutcomeSchema|undefined} schema  the outcome
 *   schema `config/schemas/<name>`, `undefined` for a name it does not hold
 * @property {import('./cel.js').CelInputs} celInputs  the inputs of `bindCel`
 */

/**
 * The names of the repos, in the order of the merged `repos` map of the top-level scope: none
 * when it gives no map.
 * @param {Configuration} config
 * @returns {string[]}
 */
export const repoNames = (config) => Object.keys(config.scope(null)?.repos ?? {});

const isFile = (path) => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
const isDirectory = (path) => statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;

/**
 * One file as a source: `null` when it is not there (no layer, D3) or does
 * not read, its faults then added to `faults`.
 * @param {string} path
 * @param {Fault[]} faults
 * @returns {Source}
 */
function readSource(path, faults) {
  if (!isFile(path)) return null;
  const read = readYaml(path);
  if ('faults' in read) {
    faults.push(...read.faults);
    return null;
  }
  return { file: path, value: read.value };
}

/**
 * The `.yaml` files of a directory kind's directory: file name → source.
 * A missing directory has none. The name of each file that does not read is
 * added to `broken`.
 * @param {string} dir
 * @param {Fault[]} faults
 * @param {Set<string>} broken
 * @returns {Record<string, Source>}
 */
function readDirectory(dir, faults, broken) {
  if (!isDirectory(dir)) return {};
  const names = readdirSync(dir).filter((name) => name.endsWith('.yaml'));
  return Object.fromEntries(
    names.flatMap((name) => {
      const before = faults.length;
      const source = readSource(join(dir, name), faults);
      if (faults.length > before) broken.add(name);
      return source === null ? [] : [[name, source]];
    }),
  );
}

/**
 * The layered results of a kind to check: `[key, layers]`, the key a repo
 * name (or `null`) for a `both` kind, a file name for a directory kind, and
 * `null` for a file kind. A file that does not read leaves out each result
 * that it is a layer of, because checking the rest of that result would
 * report faults that are not there: for a directory kind, the entry of that
 * file name; for a file kind, every result.
 * @param {Kind} kind
 * @param {string} backlogDir
 * @param {string} operatorDir
 * @param {Fault[]} faults
 * @returns {[string|null, Layer[]][]}
 */
function unitsOf(kind, backlogDir, operatorDir, faults) {
  const shopPath = join(backlogDir, kind.shop);
  // A `none` kind is the shop's file alone (D4), whatever operator path it names.
  const operatorPath = kind.operator === undefined || kind.order === 'none' ? null : join(operatorDir, kind.operator);
  if (kind.shop.endsWith('/')) {
    const broken = new Set();
    const shop = readDirectory(shopPath, faults, broken);
    const operator = operatorPath === null ? {} : readDirectory(operatorPath, faults, broken);
    return Object.entries(whoEntries(shop, operator)).filter(([name]) => !broken.has(name));
  }
  const before = faults.length;
  const shop = readSource(shopPath, faults);
  const operator = operatorPath === null ? null : readSource(operatorPath, faults);
  if (faults.length > before) return [];
  // With no file at all, the result is `{}`, and a fault names the shop's file.
  const orEmpty = (layers) => (layers.length > 0 ? layers : [{ file: shopPath, pointer: '', patch: {} }]);
  if (kind.order === 'both') {
    return scopesOf(shop, operator).map((repo) => [
      repo,
      orEmpty([...reposLayers(shop, operator), ...bothAxes(shop, operator, repo)]),
    ]);
  }
  return [[null, orEmpty(whoAxis(shop, operator))]];
}

/**
 * The fault of a git conflict marker in a prompt or a partial (F-226 D9): of the first line that
 * is a conflict marker (`MARKER_LINE`), or `undefined` with none. Such a file loads as plain
 * text, so an agent would get both sides of the merge.
 * @param {string} file
 * @param {string} text
 * @returns {Fault|undefined}
 */
function markerFault(file, text) {
  const index = text.split('\n').findIndex((line) => MARKER_LINE.test(line));
  if (index === -1) return undefined;
  return {
    file,
    path: '',
    rule: 'conflict-marker',
    message: `line ${index + 1}: a git conflict marker; resolve the merge`,
  };
}

/** The suffix of a partial's file. */
const PARTIAL = '.mustache';

/**
 * The files of `dir` whose names end in `suffix`, sorted by name: `[name, path]`.
 * A missing directory has none.
 * @param {string} dir
 * @param {string} [suffix]
 * @returns {[string, string][]}
 */
const filesOf = (dir, suffix = '') =>
  isDirectory(dir)
    ? readdirSync(dir)
        .filter((name) => name.endsWith(suffix))
        .sort()
        .map((name) => /** @type {[string, string]} */ ([name, join(dir, name)]))
        .filter(([, file]) => isFile(file))
    : [];

/**
 * The directories of the partials (D7), lowest first: the shop's
 * `config/partials/`, then the operator's `<operatorDir>/partials/`, whose
 * file replaces the shop's of the same name (D-441).
 * @param {string} backlogDir
 * @param {string} operatorDir
 */
const partialDirs = (backlogDir, operatorDir) => [
  join(backlogDir, 'config', 'partials'),
  join(operatorDir, 'partials'),
];

/**
 * The text of one partial, `<name>.mustache`, the operator's over the shop's,
 * or `undefined` when neither directory holds it. The Bash guard hook reads
 * its messages with it, outside a load (F-154 D7).
 * @param {string} backlogDir
 * @param {string} operatorDir
 * @param {string} name
 * @returns {string|undefined}
 */
export function readPartial(backlogDir, operatorDir, name) {
  const file = partialDirs(backlogDir, operatorDir)
    .map((dir) => join(dir, `${name}${PARTIAL}`))
    .findLast(isFile);
  return file === undefined ? undefined : readFileSync(file, 'utf8');
}

/**
 * The partials (D7): every partial of `partialDirs`, the operator's over the
 * shop's, as `readPartial` gives it. Each file, also one that the operator's
 * replaces, is parsed with `Mustache.parse`, and a parse error is a fault with
 * the file, as is a conflict marker (`markerFault`).
 * @param {string} backlogDir
 * @param {string} operatorDir
 * @param {Fault[]} faults
 * @returns {Map<string, string>} name → text
 */
function readPartials(backlogDir, operatorDir, faults) {
  const partials = new Map();
  for (const dir of partialDirs(backlogDir, operatorDir)) {
    for (const [name, file] of filesOf(dir, PARTIAL)) {
      const text = readFileSync(file, 'utf8');
      const marker = markerFault(file, text);
      if (marker !== undefined) faults.push(marker);
      try {
        Mustache.parse(text);
      } catch (error) {
        faults.push({ file, path: '', rule: 'mustache', message: error.message });
      }
      partials.set(name.slice(0, -PARTIAL.length), text);
    }
  }
  return partials;
}

/**
 * The prompts (F-141 D2, D-107): the text of every file of `config/prompts/`,
 * by file name. They are the shop's alone, not layered. A conflict marker is a fault
 * (`markerFault`).
 * @param {string} backlogDir
 * @param {Fault[]} faults
 * @returns {Map<string, string>} name → text
 */
function readPrompts(backlogDir, faults) {
  const prompts = new Map();
  for (const [name, file] of filesOf(join(backlogDir, 'config', 'prompts'))) {
    const text = readFileSync(file, 'utf8');
    const marker = markerFault(file, text);
    if (marker !== undefined) faults.push(marker);
    prompts.set(name, text);
  }
  return prompts;
}

/**
 * The values that an outcome schema's `outcome` may take, which are the
 * outcomes of the `agent` step (agents.md, "The agent step").
 */
export const AGENT_OUTCOMES = Object.freeze(/** @type {const} */ (['success', 'failure']));

/**
 * @typedef {object} OutcomeSchema
 * @property {Record<string, unknown>} schema  the parsed file, frozen
 * @property {(value: unknown) => Fault[]} validate  the faults of an agent's
 *   result by the schema, none when it is valid; each with `file` empty and its
 *   path in the result
 */

/**
 * The outcome schemas (F-141 D2, D-107): every `.json` file of
 * `config/schemas/`, by file name, compiled once with the load's ajv instance
 * (`checker`). They are the shop's alone, not layered. A file that is not
 * JSON, that does not compile, whose top level is not of type `object`, or
 * whose top level does not require an `outcome` with an `enum` of `success`
 * and `failure` only, is a fault with
 * the file, and is left out.
 * @param {string} backlogDir
 * @param {ReturnType<typeof shapeChecker>} checker
 * @param {Fault[]} faults
 * @returns {Map<string, OutcomeSchema>}
 */
function readSchemas(backlogDir, checker, faults) {
  const schemas = new Map();
  for (const [name, file] of filesOf(join(backlogDir, 'config', 'schemas'), '.json')) {
    const fault = (path, rule, message) => faults.push({ file, path, rule, message });
    let schema;
    try {
      schema = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      fault('', 'json', error.message);
      continue;
    }
    let check;
    try {
      check = checker.compile(schema);
    } catch (error) {
      fault('', 'schema', error.message);
      continue;
    }
    // Only an object can hold an outcome: `required` and `properties` pass every other value.
    if (schema?.type !== 'object') {
      fault('/type', 'outcome', 'the top level must be of type object');
      continue;
    }
    const values = schema.properties?.outcome?.enum;
    if (!Array.isArray(schema.required) || !schema.required.includes('outcome')) {
      fault('/required', 'outcome', 'the top level must require outcome');
      continue;
    }
    if (!Array.isArray(values) || values.length === 0 || !values.every((v) => AGENT_OUTCOMES.includes(v))) {
      fault('/properties/outcome/enum', 'outcome', `outcome must be an enum of ${AGENT_OUTCOMES.join(' and ')} only`);
      continue;
    }
    const validate = (value) => check(value, [{ file: '', pointer: '', patch: value }]).faults;
    schemas.set(name, Object.freeze({ schema: deepFreeze(schema), validate }));
  }
  return schemas;
}

/**
 * The CEL inputs (F-140 D2, Decision A1): the shop predicates of the
 * top-level scope's `plugin_registry.predicates`, each the command string
 * (`command` for the object form). A command that Mustache does not parse, or
 * whose `args.` names are not `args.0` to `args.<n - 1>` (`predicateArity`), is
 * a fault, because its number of arguments is not known. With no top-level
 * result whose shape holds, or with such a fault, the inputs are `null`: the
 * CEL environment is not known.
 * @param {{ result: any, layers: readonly Layer[], cel: CelString[]|null }|undefined} top
 * @param {Fault[]} faults
 * @returns {import('./cel.js').CelInputs|null}
 */
function celInputsOf(top, faults) {
  if (top === undefined || top.cel === null) return null;
  const before = faults.length;
  const entries = Object.entries(top.result.plugin_registry?.predicates ?? {}).map(([name, plugin]) => {
    const command = typeof plugin === 'string' ? plugin : plugin.command;
    const fault = (rule, message) => {
      const path = `/plugin_registry/predicates/${pointerToken(name)}${typeof plugin === 'string' ? '' : '/command'}`;
      faults.push({ ...attribute(path, /** @type {Layer[]} */ (top.layers)), rule, message });
    };
    try {
      Mustache.parse(command);
    } catch (error) {
      fault('mustache', error.message);
      return [name, command];
    }
    try {
      predicateArity(command);
    } catch (error) {
      fault('args', error.message);
    }
    return [name, command];
  });
  if (faults.length > before) return null;
  return Object.freeze({ predicates: Object.freeze(Object.fromEntries(entries)) });
}

/** `value` frozen all the way down. */
function deepFreeze(value) {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/**
 * The one load (D8).
 * @param {{ backlogDir: string, operatorDir: string, kinds: readonly Kind[] }} options
 * @returns {Configuration}
 * @throws {ConfigurationFaults} with every fault of every file
 */
export function loadConfiguration({ backlogDir, operatorDir, kinds }) {
  // The item definitions' schema names a status and a property as the flow schema does (F-191 D1).
  const checker = shapeChecker([FLOWS_SCHEMA]);
  /** @type {Fault[]} */
  const faults = [];
  /**
   * Each loaded unit; `cel` holds its recorded CEL strings, and is `null`
   * when its shape does not hold.
   * @type {Map<string, Map<string|null, { result: any, layers: readonly Layer[], cel: CelString[]|null }>>}
   */
  const results = new Map();
  // The first pass checks the shape of every kind, because the CEL environment comes from the
  // backlog kind's top-level scope (F-140 D2).
  for (const kind of kinds) {
    const check = checker.compile(kind.schema);
    const kindResults = new Map();
    for (const [key, layers] of unitsOf(kind, backlogDir, operatorDir, faults)) {
      // A `none` kind is one file and no patch (D4): a null in it is a value for the shape check,
      // not a deletion, so `title: null` in `commands.yaml` is a fault (S-2202).
      const result = kind.order === 'none' ? structuredClone(layers[0].patch) : applyLayers(layers);
      const checked = check(result, layers);
      faults.push(...checked.faults);
      const cel = checked.faults.length > 0 ? null : checked.cel;
      kindResults.set(key, { result: deepFreeze(result), layers: deepFreeze(layers), cel });
    }
    results.set(kind.name, kindResults);
  }
  const bothKind = kinds.find((kind) => kind.order === 'both');
  const inputs = bothKind === undefined ? NO_CEL_INPUTS : celInputsOf(results.get(bothKind.name)?.get(null), faults);
  // The second pass, the cross-check, runs only on a result whose shape holds (D-622), and
  // only in a known environment: a predicate call cannot compile while the predicates are
  // not known, and its fault would repeat the backlog's.
  if (inputs !== null) {
    const env = celEnvironment(inputs);
    for (const kindResults of results.values()) {
      for (const { cel } of kindResults.values()) if (cel !== null) faults.push(...compileCel(cel, env));
    }
  }
  const celInputs = inputs ?? NO_CEL_INPUTS;
  celSelfTest(celInputs);
  const partials = readPartials(backlogDir, operatorDir, faults);
  const prompts = readPrompts(backlogDir, faults);
  const schemas = readSchemas(backlogDir, checker, faults);
  if (faults.length > 0) throw new ConfigurationFaults(faults, backlogDir);

  /** The loaded unit of a `who` or `none` kind, as `file` and `layers` take it. */
  const unitOf = (kind, name) => {
    const found = kinds.find((k) => k.name === kind && k.order !== 'both');
    if (found === undefined) throw new Error(`no who or none configuration kind: ${kind}`);
    return results.get(kind)?.get(name ?? null);
  };
  return Object.freeze({
    scope: (repo) => (bothKind === undefined ? undefined : results.get(bothKind.name)?.get(repo)?.result),
    file: (kind, name) => unitOf(kind, name)?.result,
    names: (kind) => {
      if (!kinds.some((k) => k.name === kind && k.shop.endsWith('/'))) {
        throw new Error(`no directory configuration kind: ${kind}`);
      }
      return [.../** @type {Map<string, unknown>} */ (results.get(kind)).keys()].sort();
    },
    layers: (kind, name) =>
      kind === bothKind?.name ? results.get(kind)?.get(name ?? null)?.layers : unitOf(kind, name)?.layers,
    partial: (name) => partials.get(name),
    prompt: (name) => prompts.get(name),
    schema: (name) => schemas.get(name),
    celInputs,
  });
}
