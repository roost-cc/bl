/**
 * list.js — `bl list`: select items into records (F-150 D1; commands.md
 * D-433, D-434, D-436, D-437). `commands.yaml` lines such as
 * `state: { op: list, args: [--id] }` make other read commands of it.
 *
 * 1. Candidates: with `--id`, those items, each through `existingItem`, so an
 *    unknown id is an error that names it; otherwise every item (`listItems`).
 * 2. Records: one `recordReader` for the whole run, each record through
 *    `engineRecord`, so `closed` and the read run state are the engine's
 *    (F-139 Decision A5).
 * 3. Filters: every filter given must match. `--type` keeps those types,
 *    `--under` the items below one of those items at any depth
 *    (`descendantsOf`), `--grep` the records whose `body` matches. Without
 *    `--all`, a closed record is left out; with `--id` it stays, because the
 *    caller named it.
 * 4. Gates: each kept record gets `gates`, the failing entries that hold a
 *    `gated` or `gated before` item (`heldBy`, D3), and `[]` for every other
 *    item. With `--no-gate-check`, no gate is evaluated and no record has
 *    `gates`. An entry whose evaluation throws ends the command (D-496).
 * 5. `--where`: CEL over one record in the view environment (D4); it keeps the
 *    records for which the value is `true`, and reads `gates`.
 * 6. Order: by each `--sort` key in turn, `null` last (`compareValues`), then
 *    by `id_prefix`, then `id_number` (D-434). A `--where` or `--sort`
 *    evaluation that throws is an error, never false (D-496).
 *
 * The `--grep` regex, the `--where` and `--sort` expressions, each `--type`
 * and each `--under` id are checked before any record is read.
 */

import { engineRecord } from '../../engine/conditions.js';
import { heldBy } from '../../engine/continuation.js';
import { descendantsOf, graphValues } from '../../store/graphs.js';
import { readState } from '../../store/item-json.js';
import { existingItem, itemDir, itemType, listItems } from '../../store/items.js';
import { recordReader } from '../../store/record.js';
import { compileCel } from '../../config/check.js';
import { compareValues, evaluateStrict, kindOf, recordVars, viewEnvironment } from '../view-cel.js';
import RECORD_SCHEMA from '../../config/schemas/record.schema.json' with { type: 'json' };

/**
 * The regex of `--grep`, as `new RegExp(value, 'm')` compiles it. A value
 * that does not compile is an error that names `--grep`.
 * @param {string} value
 */
function grepRegex(value) {
  try {
    return new RegExp(value, 'm');
  } catch (e) {
    throw new Error(`--grep: ${/** @type {Error} */ (e).message}`);
  }
}

/** The view environment of the list op's records (D4): the one that views use. */
const ENV = viewEnvironment(RECORD_SCHEMA);

/**
 * Check each expression of `option` in the view environment. An expression
 * that does not compile is an error that names `option`.
 * @param {string} option  `--where` or `--sort`
 * @param {string[]} exprs
 */
function compiled(option, exprs) {
  const [fault] = compileCel(
    exprs.map((expr) => ({ file: '', path: option, expr, type: 'dyn' })),
    ENV,
  );
  if (fault) throw new Error(`${option}: ${fault.message}`);
}

/**
 * The value of `expr` over `record`. An evaluation that throws is an error
 * that names the option, the expression and the item (D-496).
 * @param {string} option
 * @param {string} expr
 * @param {Record<string, any>} record
 */
function valueOf(option, expr, record) {
  try {
    return evaluateStrict(ENV, expr, recordVars(record));
  } catch (e) {
    throw new Error(`${option} ${expr}: ${record.item_id}: ${/** @type {Error} */ (e).message.split('\n')[0]}`);
  }
}

/**
 * Whether `--where <expr>` keeps `record`: only for the value `true`. A
 * value that is not a boolean is an error that names the expression and the item.
 * @param {string} expr
 * @param {Record<string, any>} record
 */
function where(expr, record) {
  const value = valueOf('--where', expr, record);
  if (typeof value !== 'boolean') {
    throw new Error(`--where ${expr}: ${record.item_id}: the value is a ${kindOf(value)}, not a bool`);
  }
  return value;
}

/**
 * The default order of records (D-434): by `id_prefix` by code unit, then
 * by `id_number`.
 * @param {Record<string, any>} a
 * @param {Record<string, any>} b
 */
const byId = (a, b) => (a.id_prefix < b.id_prefix ? -1 : a.id_prefix > b.id_prefix ? 1 : a.id_number - b.id_number);

/**
 * `records` ordered by each `--sort` key in turn, as SQL's `ORDER BY a, b`,
 * then by the default order (D4). Each key is evaluated once per record. Two
 * values that `compareValues` cannot order are an error that names the
 * expression and the items.
 * @param {Record<string, any>[]} records
 * @param {string[]} exprs
 */
function sorted(records, exprs) {
  const keys = new Map(records.map((record) => [record, exprs.map((expr) => valueOf('--sort', expr, record))]));
  return records.sort((a, b) => {
    for (const [i, expr] of exprs.entries()) {
      let order;
      try {
        order = compareValues(keys.get(a)[i], keys.get(b)[i]);
      } catch (e) {
        throw new Error(`--sort ${expr}: ${a.item_id}, ${b.item_id}: ${/** @type {Error} */ (e).message}`);
      }
      if (order !== 0) return order;
    }
    return byId(a, b);
  });
}

/**
 * The record's `gates` (D3): the failing entries that hold the item, by the
 * rule of `heldBy`, with no repos and no overrides; none for an item that is
 * not `gated` or `gated before`.
 * @param {import('../../engine/conditions.js').EngineContext} ctx
 * @param {import('../../store/record.js').ItemRecord} record  a record of `engineRecord`
 */
async function gatesOf(ctx, record) {
  const state = readState(ctx, /** @type {import('../../store/items.js').Item} */ (itemDir(ctx, record.item_id)));
  return await heldBy(
    ctx,
    ctx.flowSet.flows[record.type],
    /** @type {import('../../engine/run-state.js').State} */ (state),
    record,
  );
}

/** @type {import('./index.js').Op} */
export const list = {
  args: {
    '--id': { nargs: '+', help: 'only these items, closed or not' },
    '--type': { nargs: '+', help: 'only the items of these types' },
    '--under': { nargs: '+', help: 'only the items below one of these items, at any depth' },
    '--all': { action: 'store_true', help: 'keep closed items too' },
    '--grep': { help: 'only the items whose index.md matches this JavaScript regex' },
    '--no-gate-check': { action: 'store_true', help: 'evaluate no gate; the records have no gates' },
    '--where': { help: 'only the records for which this CEL expression is true' },
    '--sort': { action: 'append', help: 'order by this CEL expression, null last; repeat for more keys' },
  },
  schema: RECORD_SCHEMA,
  run: async ({ id: ids, type: types, under, all, grep, no_gate_check: noGateCheck, where: whereExpr, sort }, ctx) => {
    const regex = grep == null ? null : grepRegex(/** @type {string} */ (grep));
    const condition = /** @type {string | null} */ (whereExpr ?? null);
    const sortKeys = /** @type {string[]} */ (sort ?? []);
    compiled('--where', condition === null ? [] : [condition]);
    compiled('--sort', sortKeys);
    const kept = types == null ? null : new Set(/** @type {string[]} */ (types).map((t) => itemType(ctx, t)));
    const graphs = graphValues(ctx);
    const below =
      under == null
        ? null
        : new Set(/** @type {string[]} */ (under).flatMap((u) => descendantsOf(graphs, existingItem(ctx, u).id)));
    const named = ids != null;
    const candidates = named
      ? [...new Map(/** @type {string[]} */ (ids).map((i) => [existingItem(ctx, i).id, null])).keys()]
      : listItems(ctx).map((item) => item.id);
    const read = recordReader(ctx);
    const records = candidates
      .map((id) => engineRecord(ctx, ctx.flowSet, read(id)))
      .filter(
        (record) =>
          (kept === null || kept.has(record.type)) &&
          (below === null || below.has(record.item_id)) &&
          (named || all || !record.closed) &&
          (regex === null || regex.test(record.body)),
      );
    if (!noGateCheck) for (const record of records) record.gates = await gatesOf(ctx, record);
    return sorted(condition === null ? records : records.filter((record) => where(condition, record)), sortKeys);
  },
};
