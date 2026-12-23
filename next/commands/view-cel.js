/**
 * view-cel.js — the view environment, the one place that evaluates view CEL
 * (F-138 D5, Decision A5).
 *
 * A view's CEL is checked by name, not by type: each top-level property name
 * of the op's output schema is a variable of type `dyn`, beside `record`
 * (`dyn`) and `records` (`list<dyn>`). The start check passes each view
 * expression to F-136's `compileCel` with this environment; the renderer
 * evaluates in the same environment, and a failed evaluation gives
 * `undefined` (D-466, D-468, D-476).
 */

import { Environment } from '@marcbachmann/cel-js';
import { toCelValue } from '../config/cel.js';
import { tokensOf } from '../config/check.js';

/** An untyped schema node: `toCelValue` makes each integer a `BigInt` and walks lists and objects. */
const UNTYPED = {};

/** The environment before an op's fields: CEL's own names, `record` and `records`. */
const baseEnvironment = () =>
  new Environment({ enableOptionalTypes: true })
    .registerVariable('record', 'dyn')
    .registerVariable('records', 'list<dyn>');

/**
 * The top-level properties of `schema` that are variables, in the schema's order. A property
 * whose name `env` declares already (`type`, `record`, `records`) is none: it is read as
 * `record.<name>`.
 * @param {Parameters<typeof viewEnvironment>[0]} schema
 * @param {Environment} env  a `baseEnvironment`
 * @returns {string[]}
 */
function fieldVariables(schema, env) {
  const root = schema.$ref?.startsWith('#') ? tokensOf(schema.$ref.slice(1)).reduce((n, t) => n[t], schema) : schema;
  return Object.keys(root.properties ?? {}).filter((name) => !env.hasVariable(name));
}

/**
 * The view environment of an op's output schema.
 * @param {{ properties?: Record<string, unknown>, $ref?: string }} schema  the JSON Schema of one
 *   output record; a root `$ref` into the schema itself (`record.schema.json`'s `#/$defs/Record`)
 *   names the node that holds the properties
 * @returns {Environment}
 */
export function viewEnvironment(schema) {
  const env = baseEnvironment();
  for (const name of fieldVariables(schema, env)) env.registerVariable(name, 'dyn');
  return env;
}

/**
 * The names of the variables of an expression over one record of `schema` (`recordVars`): the
 * fields that `viewEnvironment` declares, then `record`. `bl-complete` offers them (S-2193).
 * @param {Parameters<typeof viewEnvironment>[0]} schema
 * @returns {string[]}
 */
export const variableNames = (schema) => [...fieldVariables(schema, baseEnvironment()), 'record'];

/**
 * The variables of an expression over one record: its top-level fields and
 * `record`. A field named `records` is read as `record.records` only.
 */
export function recordVars(record) {
  // A map as CEL takes it: a `Map` (`toCelValue`).
  const value = /** @type {Map<string, unknown>} */ (toCelValue(UNTYPED, record));
  const { records: _records, ...fields } = Object.fromEntries(value);
  return { ...fields, record: value };
}

/** The variables of an expression over a record set: `records`. */
export const recordsVars = (records) => ({ records: toCelValue(UNTYPED, records) });

/** Each environment's parsed expressions, so a column parses once per render. */
const parsed = new WeakMap();

/**
 * `expr` in `env` with `vars` (from `recordVars` or `recordsVars`), for
 * `list --where` and `--sort` (F-150 D4): a failed evaluation never counts as
 * a value (D-496).
 * @param {Environment} env
 * @param {string} expr
 * @param {Record<string, unknown>} vars
 * @returns {unknown} the value
 * @throws {Error} when `expr` does not parse or its evaluation fails
 */
export function evaluateStrict(env, expr, vars) {
  if (!parsed.has(env)) parsed.set(env, new Map());
  const cache = parsed.get(env);
  if (!cache.has(expr)) cache.set(expr, env.parse(expr));
  return cache.get(expr)(vars);
}

/**
 * `expr` in `env` with `vars`, as `evaluateStrict` gives it, for a view.
 * @param {Environment} env
 * @param {string} expr
 * @param {Record<string, unknown>} vars
 * @returns {unknown} the value, or `undefined` when the evaluation fails
 */
export function evaluate(env, expr, vars) {
  try {
    return evaluateStrict(env, expr, vars);
  } catch {
    return undefined;
  }
}

/** The class of a CEL `uint`, which `@marcbachmann/cel-js` does not export: its `valueOf()` is a `BigInt`. */
const UINT = /** @type {Function} */ (/** @type {object} */ (new Environment().parse('0u')()).constructor);

/**
 * The kind of a CEL value, as an order and an error name it: an int, a uint
 * and a double are each a `number`.
 * @param {unknown} value
 */
export function kindOf(value) {
  if (value === null) return 'null';
  if (typeof value === 'bigint' || typeof value === 'number' || value instanceof UINT) return 'number';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'boolean') return 'bool';
  if (value instanceof Date) return 'timestamp';
  if (Array.isArray(value)) return 'list';
  return 'map';
}

/** The kinds that `compareValues` orders. */
const ORDERED = new Set(['number', 'string', 'bool', 'timestamp']);

/** A timestamp's and a uint's `valueOf()` is a number or a `BigInt`, which `<` compares by value. */
const plain = (/** @type {unknown} */ v) => (v instanceof Date || v instanceof UINT ? v.valueOf() : v);

/**
 * Check that `compareValues` can order `value` against a value of its kind:
 * `null`, or an ordered kind that is not NaN. `list --sort` checks each key
 * with it, so a key that is never compared is checked too.
 * @param {unknown} value
 * @throws {Error} for a kind with no order, or a NaN, which no value is
 *   below, above or equal to
 */
export function checkOrderable(value) {
  if (value === null) return;
  const kind = kindOf(value);
  if (!ORDERED.has(kind)) throw new Error(`cannot order a ${kind}`);
  if (Number.isNaN(plain(value))) throw new Error(`cannot order a ${kind} that is NaN`);
}

/**
 * The order of two CEL values for `list --sort` (F-150 D4): `null` after
 * every other value, numbers by value, strings by code unit, booleans
 * `false` first and timestamps by time.
 * @param {unknown} a
 * @param {unknown} b
 * @returns {number} below 0 when `a` comes first, above 0 when `b` does, else 0
 * @throws {Error} for two values of different kinds, or a value that
 *   `checkOrderable` refuses
 */
export function compareValues(a, b) {
  if (a === null || b === null) {
    checkOrderable(a);
    checkOrderable(b);
    return (a === null ? 1 : 0) - (b === null ? 1 : 0);
  }
  const [ka, kb] = [kindOf(a), kindOf(b)];
  if (ka !== kb) throw new Error(`cannot order a ${ka} and a ${kb}`);
  checkOrderable(a);
  checkOrderable(b);
  const [x, y] = [a, b].map(plain);
  return x < y ? -1 : x > y ? 1 : 0;
}
