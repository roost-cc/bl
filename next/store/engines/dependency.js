/**
 * dependency.js — the dependency engine: the schema, the empty value, the
 * canonical form, the rules and the merge of its file. The file is keyed by
 * gated item, then by status; each status holds a list of entries, each an
 * object of one item id → one CEL expression.
 *
 * A definition rule compares an entry with the configuration, here the statuses of the gated
 * item's type. So an entry that matched can break one after a change of a definition, with no
 * change of its own. `definitionRules` names them; the check runner (`graphs.js`) gives their
 * findings by the rules of `definition-rules.js`.
 */

import { celEnvironment } from '../../config/cel.js';
import { compileCel } from '../../config/check.js';
import SCHEMA from '../schemas/graph-dependency.schema.json' with { type: 'json' };
import { printedType, statusesOf } from '../items.js';
import { byText, changedKeys, cycles, mergeByKey, sortedObject } from './keyed.js';

/** @typedef {Record<string, Record<string, Array<Record<string, string>>>>} Dependency */

/** The schema of the file. */
export const schema = SCHEMA;

/** The value of a missing file. */
export const empty = Object.freeze({});

/**
 * The definition rules of `check`: the one that reads the statuses of the gated item's type.
 * @type {ReadonlySet<string>}
 */
export const definitionRules = new Set(['status']);

/**
 * The entries of one status in canonical form: sorted by item, then by
 * expression, each repeat dropped. The entries of one status are all true
 * together, so their order carries no meaning.
 * @param {Array<Record<string, string>>} entries
 */
function canonicalEntries(entries) {
  const pairs = entries.map((entry) => /** @type {[string, string]} */ (Object.entries(entry)[0]));
  const unique = new Map(pairs.map((pair) => [JSON.stringify(pair), pair]));
  return [...unique.values()]
    .sort(([a, x], [b, y]) => byText(a, b) || byText(x, y))
    .map(([item, expression]) => ({ [item]: expression }));
}

/**
 * The canonical form: gated items and statuses sorted, each status's
 * entries in canonical order (`canonicalEntries`), and each empty status and
 * each gated item with no status left dropped.
 * @param {Dependency} value  a value that passes `schema`
 * @returns {Dependency}
 */
export const canonical = (value) => sortedObject(value, (statuses) => sortedObject(statuses, canonicalEntries));

/**
 * The keys whose entry changed, for the commit's trailers: each gated item whose
 * statuses or entries differ.
 * @param {Dependency} before  a value that passes `schema`
 * @param {Dependency} after  a value that passes `schema`
 */
export const changed = (before, after) => changedKeys(canonical(before), canonical(after));

/**
 * The ids that the entry of `id` names: the gated item and
 * the item of each of its entries, or none when the file holds no entry for
 * it.
 * @param {Dependency} value  a value that passes `schema`
 * @param {string} id
 */
export const names = (value, id) =>
  Object.hasOwn(value, id) ? [id, ...Object.values(value[id]).flat().flatMap(Object.keys)] : [];

/**
 * The entries of the gated item `id` under `status`, or under every status
 * when `status` is not given (`bl next`), each `{ item, expression }`, in the file's order; none when the
 * file holds none.
 * @param {Dependency} value  a value that passes `schema`
 * @param {string} id
 * @param {string} [status]
 * @returns {Array<{ item: string, expression: string }>}
 */
export function entriesOf(value, id, status) {
  if (!Object.hasOwn(value, id)) return [];
  const statuses = status === undefined ? Object.keys(value[id]) : Object.hasOwn(value[id], status) ? [status] : [];
  return statuses.flatMap((s) =>
    value[id][s].map((entry) => {
      const [[item, expression]] = Object.entries(entry);
      return { item, expression };
    }),
  );
}

/**
 * The value with the entry `{ [item]: expression }` added under
 * `value[gated][status]`. An entry that is already there gives the
 * value unchanged, because `canonical` drops a repeat. The value passed in
 * does not change.
 * @param {Dependency} value  a value that passes `schema`
 * @param {string} gated  an id in its printed form
 * @param {string} status
 * @param {string} item  an id in its printed form
 * @param {string} expression
 * @returns {Dependency}
 */
export function withEntry(value, gated, status, item, expression) {
  const held = entriesOf(value, gated, status);
  if (held.some((entry) => entry.item === item && entry.expression === expression)) return value;
  const statuses = Object.hasOwn(value, gated) ? value[gated] : {};
  const entries = Object.hasOwn(statuses, status) ? statuses[status] : [];
  return { ...value, [gated]: { ...statuses, [status]: [...entries, { [item]: expression }] } };
}

/**
 * The value without every entry of `item` under `value[gated][status]`, and
 * the removed expressions, in the file's order. A status left with
 * no entry, and a gated item left with no status, go. When there is no such
 * entry, it throws. The value passed in does not change.
 * @param {Dependency} value  a value that passes `schema`
 * @param {string} gated
 * @param {string} status
 * @param {string} item
 * @returns {{ value: Dependency, removed: string[] }}
 */
export function withoutEntries(value, gated, status, item) {
  const held = entriesOf(value, gated, status);
  const removed = held.filter((entry) => entry.item === item).map((entry) => entry.expression);
  if (removed.length === 0) throw new Error(`${gated} has no entry of ${item} under ${status}`);
  const { [status]: _, ...kept } = value[gated];
  const rest = held.filter((entry) => entry.item !== item).map((entry) => ({ [entry.item]: entry.expression }));
  const statuses = rest.length > 0 ? { ...kept, [status]: rest } : kept;
  const { [gated]: __, ...others } = value;
  return { value: Object.keys(statuses).length === 0 ? others : { ...others, [gated]: statuses }, removed };
}

/**
 * The faults of the whole file by the kind rule: the dependency graph
 * has no cycle (`cycles`, from gated item to the item of each entry). A
 * self-entry, an entry of the gated item itself,
 * is no edge.
 * @param {Dependency} value  a value that passes `schema`
 * @returns {Array<{ item: string, rule: string, path: string, message: string }>}
 */
export const kind = (value) => cycles(value, (id) => names(value, id).filter((item) => item !== id));

/**
 * The keys of a value for the merge: (gated item, status, item,
 * expression) → `true`, each key the JSON text of its four strings.
 * @param {Dependency} value  a value that passes `schema`
 * @returns {Map<string, true>}
 */
const keysOf = (value) =>
  new Map(
    Object.entries(value).flatMap(([gated, statuses]) =>
      Object.entries(statuses).flatMap(([status, entries]) =>
        entries.map(
          (entry) =>
            /** @type {[string, true]} */ ([JSON.stringify([gated, status, ...Object.entries(entry)[0]]), true]),
        ),
      ),
    ),
  );

/**
 * The three-way merge of the file: the keys of each value (`keysOf`)
 * merged by `mergeByKey`, then built back in canonical form. So an entry that
 * either side added or removed is kept as that side left it.
 * @param {Dependency} base  a value that passes `schema`
 * @param {Dependency} ours  a value that passes `schema`
 * @param {Dependency} theirs  a value that passes `schema`
 * @returns {Dependency|null}
 */
export function merge(base, ours, theirs) {
  const merged = mergeByKey(keysOf(base), keysOf(ours), keysOf(theirs));
  if (merged === null) return null;
  /** @type {Dependency} */
  const value = Object.create(null);
  for (const key of merged.keys()) {
    const [gated, status, item, expression] = JSON.parse(key);
    const statuses = (value[gated] ??= Object.create(null));
    statuses[status] = [...(statuses[status] ?? []), { [item]: expression }];
  }
  return canonical(value);
}

/**
 * The faults of the entries of `ids`, each an existing item of one of the
 * graph's node types, by the per-item rules: each status key of a gated
 * item is a status of its type (`status`, `statusesOf`), so a typo
 * such as `in_progres` gates nothing unseen; and each expression compiles and
 * type-checks as `bool` in the one CEL environment (`celEnvironment`,
 * `compileCel`), a `cel` fault with the compiler's message and the path of the
 * expression.
 * @param {Dependency} value  a value that passes `schema`
 * @param {string[]} ids
 * @param {import('../items.js').StoreContext} ctx
 * @returns {Array<{ item: string, rule: string, path: string, message: string }>}
 */
export function check(value, ids, ctx) {
  const gated = ids.filter((id) => Object.hasOwn(value, id));
  if (gated.length === 0) return [];
  const env = celEnvironment(ctx.config.celInputs);
  return gated.flatMap((id) => {
    const type = /** @type {string} */ (printedType(ctx, id));
    const known = statusesOf(ctx, type).all;
    const unknown = Object.keys(value[id])
      .filter((status) => !known.includes(status))
      .map((status) => ({
        item: id,
        rule: 'status',
        path: `/${id}/${status}`,
        message: `the type ${type} has no status ${status}`,
      }));
    const expressions = Object.entries(value[id]).flatMap(([status, entries]) =>
      entries.flatMap((entry, i) =>
        Object.entries(entry).map(([item, expr]) => ({
          file: '',
          path: `/${id}/${status}/${i}/${item}`,
          expr,
          type: 'bool',
        })),
      ),
    );
    return [
      ...unknown,
      ...compileCel(expressions, env).map(({ rule, path, message }) => ({ item: id, rule, path, message })),
    ];
  });
}
