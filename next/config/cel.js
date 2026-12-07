/**
 * cel.js — the CEL environment of conditions, views and `list --where`
 * (F-136 D6), with `@marcbachmann/cel-js` (D-495) and optional types on
 * (D-496).
 *
 * The record schema (`schemas/record.schema.json`) gives the types, with the
 * state and findings schemas (`schemas/state.schema.json`,
 * `schemas/findings.schema.json`) that it refers to: each `$defs` entry of
 * any of them is a registered class, and each top-level property of
 * `Record` is a variable. One schema walker (`shapeOf`) serves both
 * `celTypeOf`, the CEL type of a schema node, and `toCelValue`, a JSON value
 * as CEL takes it. The library does not convert plain objects nested in maps
 * or returned by functions into a registered type, so `toCelValue` makes the
 * class instances itself (the spike's workaround, D-495).
 *
 * Two kinds of environment share one set of declarations:
 *
 *   - `celEnvironment(inputs)` type-checks; its function handlers throw
 *     `not bound: <name>`;
 *   - `bindCel(inputs, handlers)` evaluates, with the caller's handlers. The
 *     library passes a handler only its arguments, so a handler that needs
 *     the current item is a closure that the caller makes per item.
 *
 * `inputs` is `{ predicates }`: a map from a shop predicate's name to its
 * command template (steps.md, "Plugins", D-481).
 */

import { Environment } from '@marcbachmann/cel-js';
import { tokensOf } from './check.js';
import { templateNames } from './template.js';
import RECORD_SCHEMA from './schemas/record.schema.json' with { type: 'json' };
import STATE_SCHEMA from './schemas/state.schema.json' with { type: 'json' };
import FINDINGS_SCHEMA from './schemas/findings.schema.json' with { type: 'json' };

/**
 * @typedef {object} CelInputs
 * @property {Record<string, string>} predicates  predicate name → its command template
 */

/** @typedef {Record<string, any>} SchemaNode */

/** The schemas that a `$ref` names, by `$id`. */
const SCHEMAS = new Map([RECORD_SCHEMA, STATE_SCHEMA, FINDINGS_SCHEMA].map((schema) => [schema.$id, schema]));
/** The `$defs` entries of every schema, by name. */
const DEFS = Object.fromEntries([...SCHEMAS.values()].flatMap((schema) => Object.entries(schema.$defs)));
const DEF_REF = '#/$defs/';
const RECORD_REF = { $ref: `${DEF_REF}Record` };
const BOOL = { type: 'boolean' };
const TIMESTAMP = 'google.protobuf.Timestamp';

/** The string formats that CEL reads as a timestamp: JSON Schema's, and the store's (`config/check.js`). */
const TIMESTAMP_FORMATS = ['date-time', 'utc-timestamp'];

/** A map's values, each through `f`. */
const mapValues = (object, f) => Object.fromEntries(Object.entries(object).map(([k, v]) => [k, f(v)]));

/** The base of the registered classes: an instance holds the fields it is given. */
class CelObject {
  /** @param {Record<string, unknown>} fields */
  constructor(fields) {
    Object.assign(this, fields);
  }
}

/** `$defs` name → its class, named as the entry. */
const CLASSES = new Map(Object.keys(DEFS).map((name) => [name, { [name]: class extends CelObject {} }[name]]));

/** The type of the `predicates` constant; each shop predicate is a receiver function on it. */
class Predicates {}

/**
 * The shape of a schema node, the one walk behind `celTypeOf` and
 * `toCelValue`. A `$ref` to a `$defs` entry, in any of the schemas, is that
 * entry's class; any other `$ref` names a node of another schema
 * (`state.schema.json#/properties/run`) or a whole schema
 * (`findings.schema.json`), which the walk follows.
 * @param {SchemaNode} node
 * @returns {{ kind: 'ref', name: string } | { kind: 'list' | 'map', of: SchemaNode }
 *   | { kind: 'string' | 'timestamp' | 'int' | 'double' | 'bool' | 'dyn' }}
 */
function shapeOf(node) {
  if (node.$ref !== undefined) {
    const at = node.$ref.indexOf(DEF_REF);
    if (at !== -1) return { kind: 'ref', name: node.$ref.slice(at + DEF_REF.length) };
    const [id, pointer = ''] = node.$ref.split('#');
    return shapeOf(tokensOf(pointer).reduce((n, token) => n[token], SCHEMAS.get(id)));
  }
  switch (node.type) {
    case 'string':
      return { kind: TIMESTAMP_FORMATS.includes(node.format) ? 'timestamp' : 'string' };
    case 'integer':
      return { kind: 'int' };
    case 'number':
      return { kind: 'double' };
    case 'boolean':
      return { kind: 'bool' };
    case 'array':
      return { kind: 'list', of: node.items ?? {} };
    case 'object': {
      const values = node.additionalProperties;
      const typed = values !== null && typeof values === 'object';
      return typed && node.properties === undefined ? { kind: 'map', of: values } : { kind: 'dyn' };
    }
    default:
      // No type, several types, or a type that allows null.
      return { kind: 'dyn' };
  }
}

const SCALAR_TYPES = { string: 'string', timestamp: TIMESTAMP, int: 'int', double: 'double', bool: 'bool', dyn: 'dyn' };

/**
 * The CEL type of a schema node (D6): `string`, a `date-time` or `utc-timestamp` string as
 * `google.protobuf.Timestamp`, `int`, `double`, `bool`, `list<T>`, a `$ref`
 * as the `$defs` entry's name, an object with schema-typed
 * `additionalProperties` as `map<string, T>`, and anything else as `dyn`.
 * @param {SchemaNode} node
 * @returns {string}
 */
export function celTypeOf(node) {
  const shape = shapeOf(node);
  if (shape.kind === 'ref') return shape.name;
  if (shape.kind === 'list') return `list<${celTypeOf(shape.of)}>`;
  if (shape.kind === 'map') return `map<string, ${celTypeOf(shape.of)}>`;
  return SCALAR_TYPES[shape.kind];
}

/**
 * A `dyn` value as CEL takes it: each integer a `BigInt`, lists and objects
 * walked.
 * @param {unknown} value
 */
function dynValue(value) {
  if (Number.isInteger(value)) return BigInt(/** @type {number} */ (value));
  if (Array.isArray(value)) return value.map(dynValue);
  if (value !== null && typeof value === 'object') return mapValues(value, dynValue);
  return value;
}

/**
 * A JSON value as CEL takes it, by the schema node it has: an integer
 * becomes a `BigInt`, a timestamp string a `Date`, and a named object an
 * instance of its class. `null` stays `null`.
 * @param {SchemaNode} node
 * @param {unknown} value
 * @returns {unknown}
 */
export function toCelValue(node, value) {
  if (value === null || value === undefined) return value;
  const shape = shapeOf(node);
  switch (shape.kind) {
    case 'ref': {
      const properties = DEFS[shape.name].properties;
      const Class = /** @type {typeof CelObject} */ (CLASSES.get(shape.name));
      return new Class(
        Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toCelValue(properties[k] ?? {}, v)])),
      );
    }
    case 'list':
      return /** @type {unknown[]} */ (value).map((v) => toCelValue(shape.of, v));
    case 'map':
      return mapValues(value, (v) => toCelValue(shape.of, v));
    case 'timestamp':
      return new Date(/** @type {string} */ (value));
    case 'int':
      return BigInt(/** @type {number} */ (value));
    case 'dyn':
      return dynValue(value);
    default:
      return value;
  }
}

/**
 * A CEL value as plain JSON, the inverse of `toCelValue` (F-140 Decision
 * A6): an int becomes a JSON number with its exact digits (`JSON.rawJSON`),
 * a timestamp its `toISOString()` text, a list or map value by value, and
 * any other value stays as it is.
 * @param {unknown} value
 * @returns {unknown}
 */
export function fromCelValue(value) {
  if (typeof value === 'bigint') return JSON.rawJSON(String(value));
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(fromCelValue);
  if (value !== null && typeof value === 'object') return mapValues(value, fromCelValue);
  return value;
}

/**
 * The functions of core.md's table ("Records and CEL"). `returns` is a
 * schema node, because `bindCel` converts each result by it.
 */
const FUNCTIONS = [
  { name: 'item', params: ['string'], returns: RECORD_REF },
  { name: 'children', params: ['string'], returns: { type: 'array', items: RECORD_REF } },
  { name: 'signed', params: ['string', 'string'], returns: BOOL },
  ...[
    'has_capacity',
    'has_terminal',
    'worktree_clean',
    'worktree_unchanged',
    'conflict_free',
    'item_valid',
    'graph_valid',
  ].map((name) => ({ name, params: [], returns: BOOL })),
];

/** The handler names `bindCel` takes: one per function, and `predicate` for the shop predicates. */
const HANDLER_NAMES = [...FUNCTIONS.map((fn) => fn.name), 'predicate'];

/**
 * The number of parameters of a shop predicate: the number of distinct
 * `{{args.<n>}}` names that its command template reads, in sections too.
 * Those names must be `args.0` up to `args.<count - 1>`, each index written
 * without leading zeros, so each call argument fills one name.
 * @param {string} template
 * @returns {number}
 * @throws {Error} naming the first `args.` name that is not such an index
 */
export function predicateArity(template) {
  const keys = templateNames(template, 'args');
  // The keys are distinct, so with each below their count they are 0 to count - 1.
  const bad = keys.find((key) => !/^(0|[1-9]\d*)$/.test(key) || Number(key) >= keys.length);
  if (bad !== undefined) {
    throw new Error(
      `'args.${bad}' is no argument: a command that reads ${keys.length} args. names reads args.0 to args.${keys.length - 1}`,
    );
  }
  return keys.length;
}

/**
 * An environment with every declaration of D6, its handlers from
 * `functionHandler` and `predicateHandler`.
 * @param {CelInputs} inputs
 * @param {(fn: (typeof FUNCTIONS)[number]) => Function} functionHandler
 * @param {(name: string) => Function} predicateHandler
 */
function environment({ predicates }, functionHandler, predicateHandler) {
  const env = new Environment({ enableOptionalTypes: true });
  for (const [name, def] of Object.entries(DEFS)) {
    env.registerType(name, { ctor: CLASSES.get(name), fields: mapValues(def.properties, celTypeOf) });
  }
  // A property whose name the library declares already (`type`) is read as `record.<name>`.
  for (const [name, node] of Object.entries(DEFS.Record.properties)) {
    if (!env.hasVariable(name)) env.registerVariable(name, celTypeOf(node));
  }
  env.registerVariable('record', 'Record').registerVariable('now', TIMESTAMP);
  for (const fn of FUNCTIONS) {
    env.registerFunction(`${fn.name}(${fn.params.join(', ')}): ${celTypeOf(fn.returns)}`, functionHandler(fn));
  }
  env.registerType('Predicates', Predicates).registerConstant('predicates', 'Predicates', new Predicates());
  for (const [name, template] of Object.entries(predicates)) {
    env.registerFunction({
      name,
      receiverType: 'Predicates',
      returnType: 'bool',
      params: Array.from({ length: predicateArity(template) }, (_, i) => ({ name: `arg${i}`, type: 'dyn' })),
      handler: predicateHandler(name),
    });
  }
  return env;
}

/** A handler that refuses to run. */
const notBound = (name) => () => {
  throw new Error(`not bound: ${name}`);
};

/**
 * One handler per name that `bindCel` takes, each throwing
 * `not bound: <name>`; `predicate` throws `not bound: predicates.<name>`. A
 * caller of `bindCel` spreads it under the handlers it binds, so each function
 * that no feature binds yet refuses to run (F-139 D7).
 * @type {Readonly<Record<string, Function>>}
 */
export const UNBOUND = Object.freeze({
  ...Object.fromEntries(FUNCTIONS.map((fn) => [fn.name, notBound(fn.name)])),
  predicate: (/** @type {string} */ name) => notBound(`predicates.${name}`)(),
});

/**
 * The environment that type-checks: every declaration, and handlers that
 * throw `not bound: <name>` (`UNBOUND`).
 * @param {CelInputs} inputs
 * @returns {Environment}
 */
export function celEnvironment(inputs) {
  return environment(
    inputs,
    (fn) => UNBOUND[fn.name],
    (name) => () => UNBOUND.predicate(name),
  );
}

/** A node of the parse tree of `@marcbachmann/cel-js` (`env.parse(expr).ast`). */
/** @typedef {{ op: string, args: unknown }} CelNode */

/**
 * Each node of the parse tree `ast`, the root first, then the nodes in its
 * `args`, depth first. The status literals of a property (D-40) and the
 * `has_capacity()` call of a gate entry (`engine/wake.js`, F-152 D3) are both
 * found by this walk.
 * @param {unknown} ast
 * @returns {Generator<CelNode>}
 */
export function* celNodes(ast) {
  if (Array.isArray(ast)) {
    for (const node of ast) yield* celNodes(node);
    return;
  }
  if (ast === null || typeof ast !== 'object') return;
  const node = /** @type {CelNode} */ (ast);
  yield node;
  yield* celNodes(node.args);
}

/** @type {(node: any) => boolean} a string literal */
const isString = (node) => node?.op === 'value' && typeof node.args === 'string';
/** @type {(node: any, name: string) => boolean} the variable `name` */
const isId = (node, name) => node?.op === 'id' && node.args === name;

/**
 * The value and the name of a field that `node` reads, `x.name` or `x["name"]`, else undefined.
 * @param {any} node
 * @returns {{ object: any, name: string } | undefined}
 */
function fieldOf(node) {
  if (node?.op === '.' && typeof node.args?.[1] === 'string') return { object: node.args[0], name: node.args[1] };
  if (node?.op === '[]' && isString(node.args?.[1])) return { object: node.args[0], name: node.args[1].args };
  return undefined;
}

/**
 * Whether `node` is the item's own field `name`: the variable `name`, or the field `name` of
 * `record`, in either form (`fieldOf`).
 * @param {any} node
 * @param {string} name
 */
function isOwn(node, name) {
  const field = fieldOf(node);
  return isId(node, name) || (field?.name === name && isId(field.object, 'record'));
}

/** @type {(node: any) => boolean} the item's `status`: `status`, `record.status` or `record["status"]` */
const isStatus = (node) => isOwn(node, 'status');
/** @type {(node: any) => boolean} a map of the item's sections: `sections` or `checkboxes`, or the same of `record` */
const isSectionMap = (node) => isOwn(node, 'sections') || isOwn(node, 'checkboxes');

/** The CEL macros that bind a variable to each element of a list (cel-spec, "Macros"). */
const COMPREHENSIONS = new Set(['all', 'exists', 'exists_one', 'filter', 'map']);

/**
 * Each comprehension of `ast` (`list.exists(v, body)` and the other `COMPREHENSIONS`): its list,
 * the name of its variable and its body.
 * @param {unknown} ast
 * @returns {Generator<{ list: any, name: string, body: unknown[] }>}
 */
function* comprehensions(ast) {
  for (const node of celNodes(ast)) {
    const [macro, list, [variable, ...body] = []] = node.op === 'rcall' ? /** @type {any[]} */ (node.args) : [];
    if (COMPREHENSIONS.has(macro) && variable?.op === 'id') yield { list, name: variable.args, body };
  }
}

/**
 * The string literals that `ast` compares a subject with, where `isSubject` is true of the
 * subject's node: `s == "x"`, `"x" != s` and `s in ["x", "y"]`, anywhere in the expression.
 * @param {unknown} ast
 * @param {(node: any) => boolean} isSubject
 * @returns {Generator<string>}
 */
function* comparedLiterals(ast, isSubject) {
  for (const node of celNodes(ast)) {
    const [a, b] = Array.isArray(node.args) ? node.args : [];
    if (node.op === '==' || node.op === '!=') {
      for (const [x, y] of [
        [a, b],
        [b, a],
      ]) {
        if (isSubject(x) && isString(y)) yield y.args;
      }
    }
    if (node.op === 'in' && isSubject(a) && b?.op === 'list') {
      for (const item of b.args) if (isString(item)) yield item.args;
    }
  }
}

/**
 * The string literals that `ast` compares the item's `status` with (`isStatus`,
 * `comparedLiterals`).
 * @param {unknown} ast
 * @returns {Generator<string>}
 */
export const statusLiterals = (ast) => comparedLiterals(ast, isStatus);

/**
 * The string literals that `ast` compares the category of a finding with (D-112), each with the
 * owner of the findings: in a comprehension over a list of findings, as
 * `findings.exists(f, f.category == "Bug")`, the field `category` of its variable, in either form
 * (`fieldOf`). `owner` is null for the item's own `findings` or `record.findings`, the type of a
 * child for `c.findings` where `c` is the variable of a comprehension over `children("<type>")`,
 * and undefined for the findings of any other value. A field named `category` of another value,
 * such as `attributes.category`, is no finding's category.
 * @param {unknown} ast
 * @returns {Generator<{ literal: string, owner: string|null|undefined }>}
 */
export function* categoryLiterals(ast) {
  /** @type {Map<string, string>} each variable of a comprehension over `children("<type>")` → the type */
  const children = new Map();
  for (const { list, name } of comprehensions(ast)) {
    const [fn, [type] = []] = list?.op === 'call' ? list.args : [];
    if (fn === 'children' && isString(type)) children.set(name, type.args);
  }
  for (const { list, name, body } of comprehensions(ast)) {
    const field = fieldOf(list);
    if (!isOwn(list, 'findings') && field?.name !== 'findings') continue;
    const owner = isOwn(list, 'findings')
      ? null
      : field?.object?.op === 'id'
        ? children.get(field.object.args)
        : undefined;
    const isCategory = (/** @type {any} */ node) => {
      const read = fieldOf(node);
      return read?.name === 'category' && isId(read.object, name);
    };
    for (const literal of comparedLiterals(body, isCategory)) yield { literal, owner };
  }
}

/**
 * The section names that `ast` gives as string literals (items.md, "Sections named in
 * configuration"), anywhere in the expression: a field of a map of the item's own sections
 * (`isSectionMap`: `sections` or `checkboxes`, or the same of `record`) in either form,
 * `sections["X"]` or `sections.X` (so `has(sections.X)` too), the left side of
 * `"X" in sections`, and the first argument of `signed("X", …)`.
 * @param {unknown} ast
 * @returns {Generator<string>}
 */
export function* sectionLiterals(ast) {
  for (const node of celNodes(ast)) {
    const args = Array.isArray(node.args) ? node.args : [];
    const field = fieldOf(node);
    if (field !== undefined && isSectionMap(field.object)) yield field.name;
    if (node.op === 'in' && isString(args[0]) && isSectionMap(args[1])) yield args[0].args;
    if (node.op === 'call' && args[0] === 'signed' && isString(args[1]?.[0])) yield args[1][0].args;
  }
}

/** A handler's result as CEL takes it, after the promise when it gives one. */
const celResult = (node, result) =>
  typeof result?.then === 'function' ? result.then((v) => toCelValue(node, v)) : toCelValue(node, result);

/**
 * An environment for evaluation, with the caller's handlers: one function
 * per declared name, which gets the call's arguments and may return plain
 * JSON, and `predicate(name, args)` for the shop predicates. A handler may be
 * async; evaluation then returns a promise.
 * @param {CelInputs} inputs
 * @param {Record<string, Function>} handlers
 * @returns {{ evaluate: (expr: string, record: Record<string, unknown>) => unknown }}
 */
export function bindCel(inputs, handlers) {
  const missing = HANDLER_NAMES.filter((name) => typeof handlers[name] !== 'function');
  const unknown = Object.keys(handlers).filter((name) => !HANDLER_NAMES.includes(name));
  const faults = [
    ...(missing.length > 0 ? [`missing handlers: ${missing.join(', ')}`] : []),
    ...(unknown.length > 0 ? [`unknown handlers: ${unknown.join(', ')}`] : []),
  ];
  if (faults.length > 0) throw new Error(`bindCel: ${faults.join('; ')}`);
  const env = environment(
    inputs,
    (fn) =>
      (...args) =>
        celResult(fn.returns, handlers[fn.name](...args)),
    (name) =>
      (_predicates, ...args) =>
        handlers.predicate(name, args),
  );
  /** @type {Map<string, Function>} */
  const parsed = new Map();
  return {
    /**
     * `expr` over `record` (plain JSON, as the record schema gives it), with
     * `now` the time of the call.
     */
    evaluate(expr, record) {
      if (!parsed.has(expr)) parsed.set(expr, env.parse(expr));
      const value = /** @type {CelObject} */ (toCelValue(RECORD_REF, record));
      return /** @type {Function} */ (parsed.get(expr))({ ...value, record: value, now: new Date() });
    },
  };
}

/** The fixed record of the self-test. */
const SELF_TEST_RECORD = {
  item_id: 'S-1',
  type: 'story',
  title: 'self-test',
  unit: 'S-1',
  id_prefix: 'S',
  id_number: 1,
  status: 'review',
  run: 'idle',
  attributes: {},
  attribute_list: [],
  parents: {},
  sections: {},
  body: '',
  path: '',
  dir: '',
  rank: null,
  counters: { x: { value: 1, threshold: 2 } },
  findings: [{ id: 'R1-1', round: 1, category: 'Nit', text: '', file: '', state: 'open' }],
  checkboxes: {},
  gates: [],
  signatures: [],
  change: '',
  usage: null,
};

/** The stub handlers of the self-test: `item` and `children` give the fixed record, the rest `true`. */
const SELF_TEST_HANDLERS = {
  ...Object.fromEntries(HANDLER_NAMES.map((name) => [name, () => true])),
  item: () => SELF_TEST_RECORD,
  children: () => [{ ...SELF_TEST_RECORD, closed: true }],
};

/**
 * The self-test at load ("Libraries": "A self-test at load covers the type
 * names, nested objects and predicates"): fixed expressions on the fixed
 * record through an environment with stub handlers. Each shop predicate is
 * called once.
 * @param {CelInputs} inputs
 * @throws {Error} `CEL self-test: <expression>: <the error>` on the first failure
 */
export function celSelfTest(inputs) {
  const cases = [
    ['counters.x.value < counters.x.threshold', true],
    ['findings.exists(f, f.state == "open" && f.round == 1)', true],
    ['attributes.?owner.orValue("none")', 'none'],
    ['item(unit).counters.x.value', 1n],
    ['children("story").all(c, c.closed)', true],
    ...Object.entries(inputs.predicates).map(([name, template]) => [
      `predicates.${name}(${Array(predicateArity(template)).fill('""').join(', ')})`,
      true,
    ]),
  ];
  const bound = bindCel(inputs, SELF_TEST_HANDLERS);
  for (const [expr, want] of cases) {
    let got;
    try {
      got = bound.evaluate(expr, SELF_TEST_RECORD);
    } catch (err) {
      throw new Error(`CEL self-test: ${expr}: ${String(err.message).split('\n')[0]}`);
    }
    if (got !== want) throw new Error(`CEL self-test: ${expr}: gave ${String(got)}, not ${String(want)}`);
  }
}
