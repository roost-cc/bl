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
import { serialize } from '@marcbachmann/cel-js/serialize';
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

/**
 * A JSON object as a CEL map, its values each through `f`: a `Map`, because the library tells a map
 * by its `constructor`, which a key such as a section named `constructor` hides (S-2191, R2-2).
 */
const celMap = (object, f) => new Map(Object.entries(object).map(([k, v]) => [k, f(v)]));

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
 * A `dyn` value as CEL takes it: each integer a `BigInt`, lists walked, and
 * objects walked as maps (`celMap`).
 * @param {unknown} value
 */
function dynValue(value) {
  if (Number.isInteger(value)) return BigInt(/** @type {number} */ (value));
  if (Array.isArray(value)) return value.map(dynValue);
  if (value !== null && typeof value === 'object') return celMap(value, dynValue);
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
      return celMap(value, (v) => toCelValue(shape.of, v));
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
  if (value instanceof Map) return Object.fromEntries([...value].map(([k, v]) => [k, fromCelValue(v)]));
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
 * What a node of a condition is, for the literal checks: the item itself (`record`), a list of
 * findings or one finding, a list of children or one child. `owner` is null for the item's own,
 * the type for a child's or a `children("<type>")` list's, and undefined for any other value's
 * findings.
 * @typedef {{ kind: 'item'|'findings'|'finding'|'children'|'child', owner: string|null|undefined }} Denoted
 * @typedef {Map<string, Denoted|undefined>} Scope
 *   each variable of a comprehension around a node → what it is bound to, or undefined when it
 *   is none of `Denoted`; a variable hides the item's field of its name
 */

/** The CEL macros that bind a variable to each element of a list (cel-spec, "Macros"). */
const COMPREHENSIONS = new Set(['all', 'exists', 'exists_one', 'filter', 'map']);

/**
 * What `node` is in `scope` (`Denoted`), or undefined: a variable by the scope, else `record` the
 * item and `findings` its findings; `x.findings` the findings of an item or a child `x` (of any
 * other value, findings of no known owner); `children("<type>")` its list; a list `filter`ed the
 * same list; an index into a list one element; and a list literal of findings or of children
 * of one owner, as `[f]`, that list.
 * @param {any} node
 * @param {Scope} scope
 * @returns {Denoted|undefined}
 */
function denote(node, scope) {
  if (node?.op === 'id') {
    if (scope.has(node.args)) return scope.get(node.args);
    if (node.args === 'record') return { kind: 'item', owner: null };
    return node.args === 'findings' ? { kind: 'findings', owner: null } : undefined;
  }
  const field = fieldOf(node);
  if (field !== undefined) {
    if (field.name !== 'findings') return undefined;
    const of = denote(field.object, scope);
    return { kind: 'findings', owner: of?.kind === 'item' || of?.kind === 'child' ? of.owner : undefined };
  }
  const args = Array.isArray(node?.args) ? node.args : [];
  if (node?.op === 'call' && args[0] === 'children' && isString(args[1]?.[0])) {
    return { kind: 'children', owner: args[1][0].args };
  }
  if (node?.op === 'rcall' && args[0] === 'filter') return denote(args[1], scope);
  if (node?.op === '[]') return elementOf(denote(args[0], scope));
  if (node?.op === 'list') {
    const [first, ...rest] = args.map((element) => denote(element, scope));
    const kind = first?.kind === 'finding' ? 'findings' : first?.kind === 'child' ? 'children' : undefined;
    if (kind !== undefined && rest.every((other) => other?.kind === first?.kind && other?.owner === first?.owner)) {
      return { kind, owner: first?.owner };
    }
  }
  return undefined;
}

/**
 * What one element of the list `list` is: a finding of a findings list, a child of a children list.
 * @param {Denoted|undefined} list
 * @returns {Denoted|undefined}
 */
function elementOf(list) {
  if (list?.kind === 'findings') return { kind: 'finding', owner: list.owner };
  return list?.kind === 'children' ? { kind: 'child', owner: list.owner } : undefined;
}

/**
 * Each node of `ast`, as `celNodes` walks it, with the scope it is in: the body of a
 * comprehension (`list.exists(v, body)` and the other `COMPREHENSIONS`) binds `v` to an element
 * of `list` (`elementOf`).
 * @param {unknown} ast
 * @param {Scope} [scope]
 * @returns {Generator<{ node: CelNode, scope: Scope }>}
 */
function* scoped(ast, scope = new Map()) {
  if (Array.isArray(ast)) {
    for (const node of ast) yield* scoped(node, scope);
    return;
  }
  if (ast === null || typeof ast !== 'object') return;
  const node = /** @type {CelNode} */ (ast);
  yield { node, scope };
  const [macro, list, [variable, ...body] = []] = node.op === 'rcall' ? /** @type {any[]} */ (node.args) : [];
  if (!COMPREHENSIONS.has(macro) || variable?.op !== 'id') {
    yield* scoped(node.args, scope);
    return;
  }
  yield* scoped(list, scope);
  yield* scoped(body, new Map([...scope, [variable.args, elementOf(denote(list, scope))]]));
}

/**
 * Whether `node` is the item's own field `name` in `scope`: the variable `name` when no
 * comprehension variable hides it, or the field `name` of the item (`record`), in either form
 * (`fieldOf`).
 * @param {any} node
 * @param {string} name
 * @param {Scope} scope
 */
function isOwn(node, name, scope) {
  const field = fieldOf(node);
  if (field !== undefined) return field.name === name && denote(field.object, scope)?.kind === 'item';
  return isId(node, name) && !scope.has(name);
}

/** @type {(node: any, scope: Scope) => boolean} a map of the item's sections: `sections` or `checkboxes`, or the same of `record` */
const isSectionMap = (node, scope) => isOwn(node, 'sections', scope) || isOwn(node, 'checkboxes', scope);

/**
 * The string literals that `ast` compares a subject with: `s == "x"`, `"x" != s` and
 * `s in ["x", "y"]`, anywhere in the expression. `subjectOf` gives a node's subject in its scope,
 * or undefined for a node that is none.
 * @template S
 * @param {unknown} ast
 * @param {(node: any, scope: Scope) => S|undefined} subjectOf
 * @returns {Generator<{ literal: string, subject: S }>}
 */
function* comparedLiterals(ast, subjectOf) {
  for (const { node, scope } of scoped(ast)) {
    const [a, b] = Array.isArray(node.args) ? node.args : [];
    const pairs =
      node.op === '==' || node.op === '!='
        ? [
            [a, b],
            [b, a],
          ]
        : [];
    for (const [x, y] of pairs) {
      const subject = subjectOf(x, scope);
      if (subject !== undefined && isString(y)) yield { literal: y.args, subject };
    }
    const subject = node.op === 'in' && b?.op === 'list' ? subjectOf(a, scope) : undefined;
    if (subject !== undefined) for (const item of b.args) if (isString(item)) yield { literal: item.args, subject };
  }
}

/**
 * The string literals that `ast` compares the item's `status` with: `status`, `record.status` or
 * `record["status"]` (`isOwn`, `comparedLiterals`).
 * @param {unknown} ast
 * @returns {Generator<string>}
 */
export function* statusLiterals(ast) {
  for (const { literal } of comparedLiterals(ast, (node, scope) => isOwn(node, 'status', scope) || undefined)) {
    yield literal;
  }
}

/**
 * The string literals that `ast` compares the category of a finding with (D-112), each with the
 * owner of the findings: the field `category`, in either form (`fieldOf`), of a node that is one
 * finding (`denote`): the variable of a comprehension over a list of findings, a filtered one
 * included, or an index into one, as `findings[0]`. `owner` is null for the item's own `findings`
 * or `record.findings`, the type of a child for the findings of a child of `children("<type>")`,
 * a filtered one included, and undefined for the findings of any other value. A field named
 * `category` of another value, such as `attributes.category`, is no finding's category.
 * @param {unknown} ast
 * @returns {Generator<{ literal: string, owner: string|null|undefined }>}
 */
export function* categoryLiterals(ast) {
  const findingOf = (/** @type {any} */ node, /** @type {Scope} */ scope) => {
    const field = fieldOf(node);
    const of = field?.name === 'category' ? denote(field.object, scope) : undefined;
    return of?.kind === 'finding' ? of : undefined;
  };
  for (const { literal, subject } of comparedLiterals(ast, findingOf)) yield { literal, owner: subject.owner };
}

/**
 * The section names that `ast` gives as string literals (items.md, "Sections named in
 * configuration"), anywhere in the expression: a field of a map of the item's own sections
 * (`isSectionMap`: `sections` or `checkboxes`, or the same of `record`, when no comprehension
 * variable hides it) in either form, `sections["X"]` or `sections.X` (so `has(sections.X)` too),
 * the left side of `"X" in sections`, and the first argument of `signed("X", …)`.
 * @param {unknown} ast
 * @returns {Generator<string>}
 */
export function* sectionLiterals(ast) {
  for (const { node, scope } of scoped(ast)) {
    const args = Array.isArray(node.args) ? node.args : [];
    const field = fieldOf(node);
    if (field !== undefined && isSectionMap(field.object, scope)) yield field.name;
    if (node.op === 'in' && isString(args[0]) && isSectionMap(args[1], scope)) yield args[0].args;
    if (node.op === 'call' && args[0] === 'signed' && isString(args[1]?.[0])) yield args[1][0].args;
  }
}

/** Parses a condition for its form only: it checks no name and no type. */
const PARSER = new Environment({ enableOptionalTypes: true });

/**
 * For a condition `children("<type>").all(<v>, <body>)`, the expression that gives the ids of the
 * children for which `<body>` is not true, in the order of `children()`. Undefined for a condition
 * of any other form, which names no child.
 * @param {string} expr
 * @returns {string|undefined}
 */
export function unmetChildren(expr) {
  const { op, args } = PARSER.parse(expr).ast;
  if (op !== 'rcall' || args[0] !== 'all' || denote(args[1], new Map())?.kind !== 'children') return undefined;
  const [list, v, body] = [args[1], ...args[2]].map(serialize);
  return `${list}.filter(${v}, !(${body})).map(${v}, ${v}.item_id)`;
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
