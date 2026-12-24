/**
 * select.js — the item selection that `list`, `burnup` and `timing` share
 * (F-150 D1, F-151 D4, F-174 D4; commands.md D-433, D-436, D-437).
 * `selectTimelines` adds each selected item's status timeline to it, and reads
 * the records and the history from one commit view (`commitView`, S-2110).
 *
 * `selectRecords` runs these steps:
 *
 * 1. Checks: the `--grep` regex, the `--where` expression, each `--type`, each
 *    `--under` id and each `ids` entry, before any record is read. The first
 *    three and the form of each id read no directory and no graph file
 *    (`checkedFilters`): they run before the listing view is made, so they do
 *    not wait for the backlog lock. The lookup of an id reads a type's
 *    directory, so it runs on the view.
 * 2. Candidates, as items on a listing view (`onListingView`, S-2108), so the
 *    run reads each type's directory once, and runs again, once, when a
 *    store write moved the backlog's `HEAD` before step 5 ended: with `ids`,
 *    those items, each
 *    through `existingItem`, so an unknown id is an error that names it;
 *    otherwise every item (`listItems`).
 * 3. Filters, on the item, before any record is built (S-2108): every filter
 *    given must match. `types` keeps those types, `under` the items under one
 *    of those items (`itemsUnder`: the items below it at any depth, and each
 *    item of a work type that has a child under it), `grep` the items whose
 *    `index.md` matches (`itemBody`, the record's `body`). Without `all`, a
 *    closed item is left out (`itemClosed`, the record's `closed`); with
 *    `ids` it stays, because the caller named it.
 * 4. Records, only of the items that passed: one `recordReader` for the whole
 *    run, each record through `engineRecord`, so `closed` and the read run
 *    state are the engine's (F-139 Decision A5). The view's parse cache gives
 *    the parse of each `index.md` whose text it holds, so the run parses only
 *    the documents that changed (S-2172). The build reads the item's
 *    files again, and another session can change them after step 3. So the
 *    closed filter and `grep` run again on the record, and each record that
 *    the run gives passes them with the `status` and the `body` that it holds.
 * 5. Gates: with `gates: true`, each kept record gets `gates`, the failing
 *    entries that hold a `gated` or `gated before` item (`heldBy`, F-150 D3),
 *    and `[]` for every other item. With `gates: false`, no gate is evaluated
 *    and no record has `gates`. An entry whose evaluation throws ends the
 *    command (D-496).
 * 6. `where`: CEL over one record in the view environment (F-150 D4), with
 *    `item(<id>)`, the record of another item (S-2157); it keeps the records
 *    for which the value is `true`. It reads `gates` only when step 5 gave
 *    them: otherwise the expression is an error that names it and the item
 *    (D-496). An `item(<id>)` whose id names no item is such an error too.
 */

import { engineRecord, itemClosed } from '../engine/conditions.js';
import { heldBy } from '../engine/continuation.js';
import { compileCel } from '../config/check.js';
import { commitView } from '../store/commit-view.js';
import { itemHistory, statusTimeline } from '../store/history.js';
import { readState } from '../store/item-json.js';
import { graphValues, itemsUnder, onListingView } from '../store/graphs.js';
import { existingItem, idOf, itemDir, itemType, listItems } from '../store/items.js';
import { itemBody, recordReader } from '../store/record.js';
import { regexArg } from './args.js';
import { evaluateStrict, kindOf, recordVars, variableNames, viewEnvironment } from './view-cel.js';
import RECORD_SCHEMA from '../config/schemas/record.schema.json' with { type: 'json' };

/** The view environment of the selected records (F-150 D4): the one that views use. */
const ENV = viewEnvironment(RECORD_SCHEMA);

/**
 * The names that an expression over a selected record can read (`--where`, `--sort`, `--measure`):
 * the variables of `ENV` over one record. `bl-complete` offers them at an argument with
 * `complete: 'variable'` (S-2193).
 */
export const VARIABLES = Object.freeze(variableNames(RECORD_SCHEMA));

/**
 * The environment of `--where`: the view environment and `item(<id>)`, the record of that item, as a
 * condition reads it (`bindConditions`).
 * @param {(id: string) => Record<string, any>} read  the record of an item
 */
const whereEnvironment = (read) =>
  viewEnvironment(RECORD_SCHEMA).registerFunction(
    'item(string): dyn',
    (/** @type {string} */ id) => recordVars(read(id)).record,
  );

/** Checks a `--where` before any record is read (`checkedFilters`); it evaluates nothing. */
const WHERE_CHECK = whereEnvironment(() => ({}));

/**
 * Check each expression of `option` in the view environment. An expression
 * that does not compile is an error that names `option`.
 * @param {string} option  for example `--where` or `--sort`
 * @param {string[]} exprs
 * @param {import('@marcbachmann/cel-js').Environment} [env]
 */
export function compiled(option, exprs, env = ENV) {
  const [fault] = compileCel(
    exprs.map((expr) => ({ file: '', path: option, expr, type: 'dyn' })),
    env,
  );
  if (fault) throw new Error(`${option}: ${fault.message}`);
}

/**
 * The value of `expr` over `record`. An evaluation that throws is an error
 * that names the option, the expression and the item (D-496).
 * @param {string} option
 * @param {string} expr
 * @param {Record<string, any>} record
 * @param {import('@marcbachmann/cel-js').Environment} [env]
 */
export function valueOf(option, expr, record, env = ENV) {
  try {
    return evaluateStrict(env, expr, recordVars(record));
  } catch (e) {
    throw new Error(`${option} ${expr}: ${record.item_id}: ${/** @type {Error} */ (e).message.split('\n')[0]}`);
  }
}

/**
 * Whether `--where <expr>` keeps `record`: only for the value `true`. A
 * value that is not a boolean is an error that names the expression and the item.
 * @param {string} expr
 * @param {Record<string, any>} record
 * @param {import('@marcbachmann/cel-js').Environment} env  of `whereEnvironment`
 */
function where(expr, record, env) {
  const value = valueOf('--where', expr, record, env);
  if (typeof value !== 'boolean') {
    throw new Error(`--where ${expr}: ${record.item_id}: the value is a ${kindOf(value)}, not a bool`);
  }
  return value;
}

/**
 * The record's `gates` (F-150 D3): the failing entries that hold the item, by
 * the rule of `heldBy`, with no repos and no overrides; none for an item that
 * is not `gated` or `gated before`.
 * @param {import('../engine/conditions.js').EngineContext} ctx
 * @param {import('../store/record.js').ItemRecord} record  a record of `engineRecord`
 */
async function gatesOf(ctx, record) {
  const state = readState(ctx, /** @type {import('../store/items.js').Item} */ (itemDir(ctx, record.item_id)));
  return await heldBy(
    ctx,
    ctx.flowSet.flows[record.type],
    /** @type {import('../engine/run-state.js').State} */ (state),
    record,
  );
}

/**
 * Give each of `records` its `gates` (step 5), in place.
 * @param {import('../engine/conditions.js').EngineContext} ctx
 * @param {Record<string, any>[]} records  records of `engineRecord`
 */
export async function withGates(ctx, records) {
  for (const record of records) record.gates = await gatesOf(ctx, /** @type {any} */ (record));
  return records;
}

/**
 * A reader of engine records (step 4): one `recordReader` for the whole run.
 * @param {import('../engine/conditions.js').EngineContext} ctx
 * @returns {(id: string) => Record<string, any>}
 */
export function engineRecords(ctx) {
  const read = recordReader(ctx);
  return (id) => engineRecord(ctx, read(id));
}

/**
 * @typedef {object} Selection
 * @property {string[] | null} [ids]  only these items, closed or not
 * @property {string[] | null} [types]  only the items of these types
 * @property {string[] | null} [under]  only the items under one of these items (`itemsUnder`)
 * @property {boolean} [all]  keep closed items too
 * @property {string | null} [grep]  only the items whose index.md matches this JavaScript regex
 * @property {string | null} [where]  only the records for which this CEL expression is true
 * @property {boolean} gates  give each kept record its `gates`
 */

/**
 * The checks of step 1 that read no directory and no graph file: the `--grep`
 * regex, the `--where` expression, each `--type`, and the form of each id
 * (`idOf`), in that order. A caller runs them before it makes its listing
 * view, so a wrong argument gives its error with no wait for the backlog lock
 * (S-2108). The lookup of an id is not here: it reads a type's directory.
 * @param {import('../store/items.js').StoreContext} ctx
 * @param {Pick<Selection, 'grep' | 'where' | 'types'> & { idTexts?: Array<string | null | undefined> }} selection
 *   `idTexts`: each text that the caller looks up as an id later; a `null` or `undefined` entry is skipped
 * @returns {{ regex: RegExp | null, kept: Set<string> | null }}  the `--grep` regex and the `--type` types
 */
export function checkedFilters(ctx, { grep = null, where: condition = null, types = null, idTexts = [] }) {
  const regex = grep == null ? null : regexArg('--grep', grep, 'm');
  compiled('--where', condition == null ? [] : [condition], WHERE_CHECK);
  const kept = types == null ? null : new Set(types.map((t) => itemType(ctx, t)));
  for (const text of idTexts) if (text != null) idOf(ctx, text);
  return { regex, kept };
}

/**
 * The records of the selected items, in the order of `ids` or of `listItems`
 * (steps 1 to 6 above).
 * @param {import('../engine/conditions.js').EngineContext} store
 * @param {Selection} selection
 * @param {ReturnType<typeof checkedFilters>} [checked]  what `checkedFilters` gave for this
 *   selection, from a caller that ran it already (`list`); without it, the checks run here
 * @returns {Promise<Record<string, any>[]>}
 */
export async function selectRecords(
  store,
  { ids = null, types = null, under = null, all = false, grep = null, where: condition = null, gates },
  checked = checkedFilters(store, { grep, where: condition, types, idTexts: [...(under ?? []), ...(ids ?? [])] }),
) {
  const { regex, kept } = checked;
  return await onListingView(store, async (ctx) => {
    const graphs = graphValues(ctx);
    const inside =
      under == null ? null : new Set(under.flatMap((u) => itemsUnder(ctx, graphs, existingItem(ctx, u).id)));
    const named = ids != null;
    const candidates = named
      ? [...new Map(ids.map((i) => existingItem(ctx, i)).map((item) => [item.id, item])).values()]
      : listItems(ctx);
    const build = engineRecords(ctx);
    // The closed filter and `grep`: on the item's files (step 3), then on its record (step 4).
    const passes = (/** @type {() => boolean} */ closed, /** @type {() => string} */ body) =>
      (named || all || !closed()) && (regex === null || regex.test(body()));
    const records = candidates
      .filter(
        (item) =>
          (kept === null || kept.has(item.type)) &&
          (inside === null || inside.has(item.id)) &&
          passes(
            () => itemClosed(ctx, item),
            () => itemBody(ctx, item),
          ),
      )
      .map((item) => build(item.id))
      .filter((record) =>
        passes(
          () => record.closed,
          () => record.body,
        ),
      );
    if (gates) await withGates(ctx, records);
    if (condition == null) return records;
    const env = whereEnvironment(build);
    return records.filter((record) => where(condition, record, env));
  });
}

/**
 * The schema of the selected record (`record.schema.json`, the `list` record) with more fields: an op
 * whose records are the selection's records plus its own fields (`next`, `timing`) gives its schema so.
 * @param {string} $id  the op's schema id, for example `timing-record.schema.json`
 * @param {Record<string, unknown>} properties  the added fields' schemas
 * @param {string[]} [required]  the added fields that every record has
 */
export function recordSchemaWith($id, properties, required = []) {
  const { $schema: _schema, $id: _id, ...record } = RECORD_SCHEMA;
  const base = record.$defs.Record;
  return Object.freeze({
    ...record,
    $id,
    $defs: {
      ...record.$defs,
      Record: {
        ...base,
        required: [...base.required, ...required],
        properties: { ...base.properties, ...properties },
      },
    },
  });
}

/** The options of the selection that `list`, `burnup` and `timing` share, as an op's `args` declares them. */
export const SELECTION_ARGS = Object.freeze({
  '--type': { nargs: '+', help: 'only the items of these types' },
  '--under': {
    nargs: '+',
    help: 'only the items under one of these items: those below it at any depth, and each item of a work type that has a child under it',
    complete: 'item',
  },
  '--where': { help: 'only the records for which this CEL expression is true', complete: 'variable' },
});

/**
 * The selected items, closed ones included, each with its log and its status timeline (F-174 D4):
 * the step that `burnup` and `timing` share. It reads the records and the history from one commit
 * view (`commitView`), so both are of one state of the backlog, and it holds the backlog lock only
 * for the view's read of `HEAD` (S-2110 Decision 1). It runs `selectRecords` with no gates and one
 * `itemHistory` for all the selected items. `timeline` is `statusTimeline`, so a status that a
 * flow sets between its `flow_start` and its `flow_end` counts from its commit (F-151 Decision A1).
 * @param {import('../engine/conditions.js').EngineContext} store
 * @param {{ types?: string[] | null, under?: string[] | null, where?: string | null }} selection
 * @returns {Promise<Array<{ record: Record<string, any>, log: import('../store/history.js').Entry[],
 *   timeline: import('../store/history.js').TimelineEntry[] }>>}  in selection order
 */
export async function selectTimelines(store, { types = null, under = null, where: condition = null }) {
  const ctx = await commitView(store);
  const records = await selectRecords(ctx, { types, under, where: condition, all: true, gates: false });
  const history = itemHistory(
    ctx,
    records.map(({ item_id }) => existingItem(ctx, item_id)),
  );
  return records.map((record) => {
    const { log, commits } = /** @type {{ log: any[], commits: any[] }} */ (history.get(record.item_id));
    return { record, log, timeline: statusTimeline(log, commits) };
  });
}
