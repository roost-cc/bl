/**
 * graphs.js — the graphs of a backlog: their
 * configuration, their files, the read, the text and the schema check of each
 * file, the check runner of a store write (`checkGraphs`), the three-way
 * merge of a file (`mergeGraph`), the listing view of a read over many items
 * (`listingView`), the work unit of an item (`workUnit`), and
 * the reads that conditions make: an item's children (`childrenOf`) and its
 * dependency entries under one status (`dependencyEntries`), the items
 * below an item at any depth (`descendantsOf`), the items under an item
 * (`itemsUnder`), and the items that an item waits for (`waitsFor`).
 *
 * `backlog.yaml` lists the graphs, each with its `name`, its `engine` and the
 * item types of its `nodes`. A graph's file is `graphs/<name>.json` at the
 * backlog's root; a missing file is the engine's `empty`. Each engine module
 * (`engines/`) gives the same shape: `schema`, `empty`, `canonical(value)`,
 * `changed(before, after)`, the keys of the value that changed,
 * `names(value, id)`, the ids that the entry of `id` names, `kind(value)`, the
 * faults of the whole file, and `check(value, ids, ctx, unitOf, before)`, the
 * faults of the entries of `ids` by the engine's per-item rules, `unitOf(id)`
 * the work unit of an item (`workUnit`) and `before` the value before the
 * change, and `merge(base, ours, theirs)`, the
 * three-way merge of three values, or `null` for a conflict. This module is the only place that picks
 * an engine module; it never branches on the engine otherwise. The store
 * write (`write.js`) writes the files.
 *
 * Git merges a graph file through the merge driver of its engine:
 * `.gitattributes` maps the file to the driver `bl-graph-<engine>`
 * (`gitattributes`), and the clone's git config names `next/bin/bl-merge-driver`
 * as that driver (`configureMergeDrivers`). The store write sets both when it
 * changes a graph file.
 */

import { quote } from 'shell-quote';
import { fileURLToPath } from 'url';
import { checkValue, tokensOf } from '../config/check.js';
import { git } from '../lib/child.js';
import { underBacklogLock } from './follow.js';
import { headOf } from './commit.js';
import { definitionFindings } from './definition-rules.js';
import * as containment from './engines/containment.js';
import * as dependency from './engines/dependency.js';
import * as rank from './engines/rank.js';
import { jsonFile, jsonText, parseJson, throwFaults } from './item-json.js';
import { backlogText, dirListings, isClosedStatus, itemTypes, keptRead, printedType } from './items.js';
import { endSelection, keptParses, selectionParses } from './parse-cache.js';
import { pendingWrite } from './write-queue.js';

/**
 * @typedef {import('./items.js').StoreContext} StoreContext
 * @typedef {typeof containment | typeof dependency | typeof rank} Engine
 * @typedef {{ name: string, engine: string, nodes: string[], path: string, module: Engine }} Graph
 *   one configured graph, `path` its file relative to the backlog's root and
 *   `module` its engine module
 */

/** Each engine name of `backlog.schema.json` → its module. */
const ENGINES = { containment, dependency, rank };

/**
 * The faults of the graph configuration, one line each: a second graph
 * of one engine or of one name, which names both graphs, and each type that a
 * graph's `nodes`, `work_types` or a parent slot's `types` names and
 * `id_prefixes` does not give. `start` (`commands/start.js`) refuses them as
 * configuration faults, which `bl-validate` reports; `graphs` throws them.
 * @param {StoreContext} ctx
 * @returns {string[]}
 */
export function graphFaults(ctx) {
  const top = ctx.config.scope(null);
  const types = new Set(itemTypes(ctx));
  const unknown = (/** @type {string} */ type, /** @type {string} */ where) =>
    types.has(type) ? [] : [`${where} names the type ${type}, which id_prefixes does not give`];
  /** @type {Array<{ name: string, engine: string, nodes: string[] }>} */
  const graphs = top.graphs ?? [];
  const twice = (/** @type {'engine'|'name'} */ key) =>
    graphs.flatMap((graph) => {
      const first = /** @type {typeof graph} */ (graphs.find((other) => other[key] === graph[key]));
      return first === graph
        ? []
        : [`the graphs ${first.name} and ${graph.name} have the same ${key}, ${graph[key]}; each graph needs its own`];
    });
  return [
    ...twice('engine'),
    ...twice('name'),
    ...graphs.flatMap((graph) => graph.nodes.flatMap((type) => unknown(type, `the nodes of the graph ${graph.name}`))),
    .../** @type {string[]} */ (top.work_types ?? []).flatMap((type) => unknown(type, 'work_types')),
    ...[...types].flatMap((type) =>
      /** @type {Array<{ name: string, types: string[] }>} */ (
        ctx.config.file('items', `${type}.yaml`)?.parents ?? []
      ).flatMap((slot) => slot.types.flatMap((t) => unknown(t, `the slot ${slot.name} of the type ${type}`))),
    ),
  ];
}

/**
 * The configured graphs, in `backlog.yaml` order. A configuration with a
 * fault (`graphFaults`) is an error that gives each one.
 * @param {StoreContext} ctx
 * @returns {Graph[]}
 */
export function graphs(ctx) {
  const faults = graphFaults(ctx);
  if (faults.length > 0) throw new Error(['the graphs of backlog.yaml have faults:', ...faults].join('\n  '));
  /** @type {Array<{ name: string, engine: keyof typeof ENGINES, nodes: string[] }>} */
  const configured = ctx.config.scope(null).graphs ?? [];
  return configured.map((graph) => ({ ...graph, path: `graphs/${graph.name}.json`, module: ENGINES[graph.engine] }));
}

/**
 * The configured graph of the engine `engine`, or `null` when no graph has it.
 * `backlog.yaml` names each graph, and gives each engine
 * at most one graph, so a step that needs the rank chain finds it by engine.
 * @param {StoreContext} ctx
 * @param {string} engine
 * @returns {Graph|null}
 */
export const graphOfEngine = (ctx, engine) => graphs(ctx).find((g) => g.engine === engine) ?? null;

/**
 * The configured graph whose engine is `engine` (`graphOfEngine`), for a
 * helper that stages a change in it. A backlog with none is an error that
 * says so.
 * @param {StoreContext} ctx
 * @param {string} engine
 * @returns {Graph}
 */
function graphOf(ctx, engine) {
  const found = graphOfEngine(ctx, engine);
  if (found === null) throw new Error(`backlog.yaml gives no graph whose engine is ${engine}`);
  return found;
}

/**
 * Stage, in the store write `w`, the edge from `child` to `parent` in the
 * containment graph, whatever its name (`containment.withEdge`),
 * and give the name of the slot that holds it after the change. The store
 * write's graph checks (`checkGraphs`) still run on the result.
 * @param {StoreContext} ctx
 * @param {import('./write.js').Writer} w
 * @param {string} child  an id in its printed form
 * @param {string} parent  an id in its printed form
 * @returns {string}
 */
export function attachEdge(ctx, w, child, parent) {
  const g = graphOf(ctx, 'containment');
  /** @type {string} */
  let slot = '';
  w.graph(g.name, (value) => {
    const after = containment.withEdge(value, child, parent, ctx);
    slot = /** @type {string} */ (containment.slotHolding(after, child, parent));
    return after;
  });
  return slot;
}

/**
 * Stage, in the store write `w`, the removal of the edge from `child` to
 * `parent` in the containment graph, whatever its name
 * (`containment.withoutEdge`), and give the name of the slot that held it.
 * @param {StoreContext} ctx
 * @param {import('./write.js').Writer} w
 * @param {string} child  an id in its printed form
 * @param {string} parent  an id in its printed form
 * @returns {string}
 */
export function detachEdge(ctx, w, child, parent) {
  const g = graphOf(ctx, 'containment');
  /** @type {string} */
  let slot = '';
  w.graph(g.name, (value) => {
    slot = /** @type {string} */ (containment.slotHolding(value, child, parent));
    return containment.withoutEdge(value, child, parent);
  });
  return slot;
}

/**
 * Stage, in the store write `w`, the entry `{ [item]: expression }` under
 * `status` of `gated` in the dependency graph, whatever its name
 * (`dependency.withEntry`). The store write's graph checks still run on the
 * result.
 * @param {StoreContext} ctx
 * @param {import('./write.js').Writer} w
 * @param {string} gated  an id in its printed form
 * @param {string} status
 * @param {string} item  an id in its printed form
 * @param {string} expression
 */
export function addDependency(ctx, w, gated, status, item, expression) {
  w.graph(graphOf(ctx, 'dependency').name, (value) => dependency.withEntry(value, gated, status, item, expression));
}

/**
 * Stage, in the store write `w`, the removal of every entry of `item` under
 * `status` of `gated` in the dependency graph, whatever its name
 * (`dependency.withoutEntries`), and give the removed expressions.
 * @param {StoreContext} ctx
 * @param {import('./write.js').Writer} w
 * @param {string} gated  an id in its printed form
 * @param {string} status
 * @param {string} item  an id in its printed form
 * @returns {string[]}
 */
export function removeDependencies(ctx, w, gated, status, item) {
  /** @type {string[]} */
  let removed = [];
  w.graph(graphOf(ctx, 'dependency').name, (value) => {
    const after = dependency.withoutEntries(value, gated, status, item);
    removed = after.removed;
    return after.value;
  });
  return removed;
}

/**
 * The configured graph `name`. A name that `backlog.yaml` does not give is an
 * error.
 * @param {StoreContext} ctx
 * @param {string} name
 * @returns {Graph}
 */
export function graph(ctx, name) {
  const found = graphs(ctx).find((g) => g.name === name);
  if (found === undefined) throw new Error(`backlog.yaml gives no graph named ${name}`);
  return found;
}

/**
 * The faults of a graph file's text by its engine's schema, and its value
 * when it has none (`jsonFile`). A text that is not JSON is one `json` fault.
 * @param {Engine} module  the graph's engine module
 * @param {string} text
 */
const graphFile = (module, text) => jsonFile(text, (value) => checkValue(module.schema, value));

/**
 * The value of a graph file's text, or a copy of the engine's `empty` when
 * the text is `null` (no file). A text that is not JSON or fails the schema is
 * an error that names the file and each fault.
 * @param {Graph} graph
 * @param {string|null} text
 * @returns {any}
 */
export function parseGraph(graph, text) {
  if (text === null) return structuredClone(graph.module.empty);
  const { faults, value } = graphFile(graph.module, text);
  throwFaults(graph.path, faults);
  return value;
}

/**
 * The value of the graph `name` as its file holds it (`fileValue`).
 * @param {StoreContext} ctx
 * @param {string} name
 */
export const readGraph = (ctx, name) => fileValue(ctx, graph(ctx, name));

/**
 * The value of the graph `g` as its file holds it: `parseGraph` of the file's
 * text (`graphFileText`). The one read of a graph's value from its file.
 * @param {StoreContext} ctx
 * @param {Graph} g
 */
const fileValue = (ctx, g) => parseGraph(g, graphFileText(ctx, g));

/**
 * The text of a graph's file, or `null` for no file. A listing view
 * (`listingView`) gives the text that it read when it was made, or throws
 * the error of that read.
 * @param {StoreContext} ctx
 * @param {Graph} g
 * @returns {string|null}
 */
export const graphFileText = (ctx, g) =>
  ctx.graphTexts === undefined
    ? backlogText(ctx, g.path)
    : /** @type {() => string|null} */ (ctx.graphTexts.get(g.path))();

/**
 * The read of each graph file for a listing view (`listingView`): the path of
 * each file → its kept read (`keptRead`), which gives its text or throws the
 * error of the read. So a file that cannot be read fails only the read that needs its
 * graph, and only after the caller's checks of its arguments. With faults in
 * the graph configuration there is no file to read: the caller's first graph
 * read throws them (`graphs`).
 * @param {StoreContext} ctx
 * @returns {Map<string, () => string|null>}
 */
function keptGraphTexts(ctx) {
  let all;
  try {
    all = graphs(ctx);
  } catch {
    return new Map();
  }
  return new Map(all.map((g) => [g.path, keptRead(() => backlogText(ctx, g.path))]));
}

/**
 * A listing view of `ctx`: a store context for one read over many
 * items (a selection, `bl next`).
 *
 * - It reads each type's `dir` once, when it is made, and answers every
 *   lookup from that read (`dirListings`, `itemsOf` in `items.js`). So the
 *   number of reads of a `dir` does not grow with the number of lookups. A
 *   lookup still searches the kept items for its id (`itemDir`).
 * - It reads each graph file once, when it is made, and answers every graph
 *   read from that text (`graphFileText`).
 * - It makes these reads under the backlog lock (`underBacklogLock`), which a store
 *   write holds from its read, through its commit, to the end of its follow
 *   (`follow.js`). So the graph files and the directories of one view are of
 *   one state of the backlog: the state before a store write of another
 *   session, or the state after it. The view frees the lock before any file
 *   of an item is read. A caller that holds the lock already keeps it.
 * - The lock lets a process that holds it take it again, so it does not keep
 *   the view out of a store write of its own process. The view therefore
 *   waits for the end of each store write of its process that is queued or
 *   runs for the backlog (`pendingWrite`), and makes its reads when there is
 *   none: after the commit and its follow, or after a write that failed. A
 *   failed write changed no file, or left `main` with its commit and a
 *   journal entry that the view's own take of the lock finishes. A view
 *   that is made inside the `fn` of a store write does not wait: that write
 *   has written no file yet.
 * - A view holds the lock for a few milliseconds, so a read command that
 *   meets the view of another read command waits about that long. While
 *   another command holds the lock for long, the command waits, and exits 1
 *   after 60 s (`acquireLock`). The finish of a journal that a killed `bl`
 *   left, under the lock (`underBacklogLock`), can throw too.
 * - A command that holds the backlog lock keeps it while it waits for a
 *   child process, and a view that the child makes waits for that lock. So a
 *   `backlog.format` command, a git hook and a git filter of the backlog run
 *   no `bl` command that reads or writes the backlog. A write command had this limit before the view took the
 *   lock.
 * - The lock needs the directory `.bl` of the backlog. In a backlog that the
 *   user cannot write and that has no `.bl`, the making of the view fails with
 *   `EACCES: permission denied, mkdir '<backlog>/.bl'`.
 * - A read that fails is an error of the first lookup or graph read that
 *   needs it, not of the making of the view (`keptRead`).
 * - A selection takes its view through `onListingView`, which sees a store
 *   write that commits after the view freed the lock.
 * - It has a parse cache, its `parses` (`parse-cache.js`): a record of the view takes
 *   the parse of an item document from the cache when the cache holds the document's text, and
 *   `onListingView` puts the outlines that the view made in the cache.
 *
 * A commit view (`commitView` in `commit-view.js`) is a listing view whose reads come from a commit.
 * A listing view of a listing view is that view. Code that lives longer than
 * one such read keeps none, and no store write runs on one (`storeWrite`
 * refuses it): the view does not see the directory that the write makes.
 *
 * @template {StoreContext} C
 * @param {C} ctx
 * @returns {Promise<C>}
 */
export async function listingView(ctx) {
  if (ctx.listings !== undefined) return ctx;
  for (;;) {
    await pendingWrite(ctx.backlogDir);
    // A store write of this process can start while the view waits for the lock: then no read, and one more wait.
    const view = await underBacklogLock(ctx.backlogDir, () =>
      pendingWrite(ctx.backlogDir) === undefined
        ? { ...ctx, listings: dirListings(ctx), graphTexts: keptGraphTexts(ctx), parses: keptParses() }
        : null,
    );
    if (view !== null) return view;
  }
}

/**
 * The commit that `HEAD` of the backlog names, `''` before the first commit,
 * or `null` when git gives no answer (a backlog that is no git repo has no
 * store write to see).
 * @param {StoreContext} ctx
 * @returns {string|null}
 */
function headCommit(ctx) {
  try {
    return headOf(ctx.backlogDir);
  } catch {
    return null;
  }
}

/**
 * The result of `selection` on a listing view of `store`: the one way that a
 * selection takes its view.
 *
 * The view frees the backlog lock before a file of an item is read. So a
 * store write of another session can commit while the selection runs, and a
 * gate (`item_valid()`, `graph_valid()`) then joins the graph of the view
 * with a status from after that write. Each store write moves `HEAD` of
 * the backlog. So `HEAD` is read before the view is made, and again after
 * the selection ran, its gates included. When the two differ, the selection
 * runs again on a new view, once. It costs two git calls for each selection.
 * The first read is not under the lock: a store write that commits between
 * that read and the making of the view costs one run that was not needed,
 * and no store write is missed.
 *
 * On a listing view, `selection` runs on that view with no check: the
 * selection that made the view makes the check.
 *
 * After each run of `selection`, the outlines of the documents that the run parsed go to the parse
 * cache (`endSelection`), also on a view that the caller gave. Each run keeps its own
 * (`selectionParses`). A run inside another selection, on the view that this one got, gives them to
 * that selection, which writes them when it ends. So a selection that throws writes none, also
 * when a call that it makes or that runs beside it on the view ends first.
 * @template {StoreContext} C
 * @template R
 * @param {C} store
 * @param {(view: C) => R | Promise<R>} selection
 * @returns {Promise<R>}
 */
export async function onListingView(store, selection) {
  const selected = async (/** @type {C} */ view) => {
    const own = view.parses === undefined ? view : { ...view, parses: selectionParses(view.parses) };
    const result = await selection(own);
    endSelection(own);
    return result;
  };
  if (store.listings !== undefined) return await selected(store);
  const head = headCommit(store);
  const result = await selected(await listingView(store));
  return head === headCommit(store) ? result : await selected(await listingView(store));
}

/**
 * The text the store writes for a graph value: `jsonText` of its canonical
 * form. A value that fails the schema has no canonical form, so its text
 * is the value as it is, and the store write's check (`checkGraphText`)
 * refuses it.
 * @param {Graph} graph
 * @param {unknown} value
 */
export function graphText(graph, value) {
  const valid = checkValue(graph.module.schema, value).length === 0;
  return jsonText(valid ? graph.module.canonical(/** @type {any} */ (value)) : value);
}

/**
 * The findings of a graph file's text as a store write leaves it: one
 * for each fault of its schema, the rule `schema`, and `item` the key that the
 * fault's path starts in (for the rank chain, the node at that place), or
 * `null` for a fault of the whole file.
 * @param {Graph} graph
 * @param {string} text
 * @returns {Array<{ item: string|null, file: string, rule: string, path: string, message: string }>}
 */
export function checkGraphText(graph, text) {
  const parsed = parseJson(text);
  const value = 'value' in parsed ? parsed.value : undefined;
  return graphFile(graph.module, text).faults.map(({ path, message }) => {
    const key = tokensOf(path)[0];
    const item = Array.isArray(value) ? value[Number(key)] : key;
    return { item: typeof item === 'string' ? item : null, file: graph.path, rule: 'schema', path, message };
  });
}

/**
 * The ids of the graph keys that a store write changed, for the commit's trailers:
 * the engine's `changed` between the file's text before the write (`null` for
 * no file) and a text that passes the schema.
 * @param {Graph} graph
 * @param {string|null} before
 * @param {string} after
 * @returns {string[]}
 */
export const changedIds = (graph, before, after) =>
  graph.module.changed(parseGraph(graph, before), parseGraph(graph, after));

/**
 * The three-way merge of the texts of one graph file, as git's merge
 * driver makes it: the base (the text at git's merge base), ours and theirs.
 * It takes the engine's name, not a graph, so it needs no configuration.
 *
 * 1. A zero-byte base is the engine's `empty`: git passes one when both sides
 *    add the file. Any other text that is not JSON or fails the engine's
 *    schema, a blank ours or theirs included, is a conflict.
 * 2. The engine's `merge` merges the three values (by key for containment and
 *    dependency, as a list for the rank chain).
 * 3. A merged value that fails the schema or the kind rule (`kind`, for
 *    example a containment cycle that two clean adds close) is a conflict.
 *
 * It gives the text of the merged value as the store writes it (`jsonText`
 * of its canonical form), or `null` for a conflict. An engine name that no
 * engine has is an error.
 * @param {string} engine  an engine name of `backlog.schema.json`
 * @param {string} baseText
 * @param {string} oursText
 * @param {string} theirsText
 * @returns {string|null}
 */
export function mergeGraph(engine, baseText, oursText, theirsText) {
  if (!Object.hasOwn(ENGINES, engine)) throw new Error(`there is no graph engine named ${engine}`);
  /** @type {any} */
  const module = ENGINES[/** @type {keyof typeof ENGINES} */ (engine)];
  const valueOf = (/** @type {string} */ text) => graphFile(module, text).value;
  const base = baseText === '' ? structuredClone(module.empty) : valueOf(baseText);
  const [ours, theirs] = [oursText, theirsText].map(valueOf);
  if (base === undefined || ours === undefined || theirs === undefined) return null;
  const merged = module.merge(base, ours, theirs);
  const valid = merged !== null && checkValue(module.schema, merged).length === 0 && module.kind(merged).length === 0;
  return valid ? jsonText(module.canonical(merged)) : null;
}

/** The merge driver's entry point, which the clone's git config names. */
const MERGE_DRIVER = fileURLToPath(new URL('../bin/bl-merge-driver', import.meta.url));

/** The name of an engine's merge driver, in `.gitattributes` and in the git config. */
const driverName = (/** @type {string} */ engine) => `bl-graph-${engine}`;

/** The path of the backlog's `.gitattributes`, relative to its root. */
export const GITATTRIBUTES = '.gitattributes';

/**
 * The backlog's `.gitattributes` as a store write that changes a graph file
 * leaves it: `base`, its text now (null for no file), and `text`, with
 * the line `/graphs/<name>.json merge=bl-graph-<engine>` of each configured
 * graph that it does not hold added at its end, in `backlog.yaml` order. Every
 * other line stays as it is. A line counts as held when it is there with
 * other white space at its ends.
 *
 * It adds the line of every configured graph, not only of the graph the
 * write changed. So each clone of one backlog gets the same lines in the same
 * order, whichever graph it writes first, and git merges the two changes of
 * `.gitattributes` with no conflict.
 * @param {StoreContext} ctx
 * @returns {{ base: string|null, text: string }}
 */
export function gitattributes(ctx) {
  const base = backlogText(ctx, GITATTRIBUTES);
  const held = new Set((base ?? '').split('\n').map((line) => line.trim()));
  const missing = graphs(ctx)
    .map((g) => `/${g.path} merge=${driverName(g.engine)}`)
    .filter((line) => !held.has(line));
  const start = base === null || base === '' || base.endsWith('\n') ? (base ?? '') : `${base}\n`;
  return { base, text: missing.length === 0 ? /** @type {string} */ (base) : `${start}${missing.join('\n')}\n` };
}

/**
 * Name `next/bin/bl-merge-driver` as the merge driver of each engine in the
 * git config of the clone at `backlogDir`: `merge.bl-graph-<engine>.name`
 * and `merge.bl-graph-<engine>.driver`, which git runs through a shell as
 * `<node> <driver> <engine> %O %A %B`, the node that runs bl and the driver's
 * path quoted for the shell (`shell-quote`). It is quiet: a repo whose config git
 * cannot set merges its graph files by line. The store write calls it before
 * it commits a graph change, and the backlog pull (`sync.js`) before each
 * rebase.
 * @param {string} backlogDir
 */
export function configureMergeDrivers(backlogDir) {
  for (const engine of Object.keys(ENGINES)) {
    const name = driverName(engine);
    git(backlogDir, ['config', `merge.${name}.name`, `bl ${engine} graph file, merged by bl-merge-driver`]);
    git(backlogDir, [
      'config',
      `merge.${name}.driver`,
      `${quote([process.execPath, MERGE_DRIVER])} ${engine} %O %A %B`,
    ]);
  }
}

/**
 * @typedef {{ item: string|null, file: string, rule: string, path?: string, message: string }} GraphFinding
 *   one broken graph rule of a store write
 */

/**
 * The graph rules of one store write, and `touched`: the ids of the
 * items whose files the write changed (`items`, the items it created
 * included) and of every key it changed in any graph (`changedIds`). The
 * store write gives the same ids its `Bl-Item` trailers.
 *
 * 1. Each changed graph file gets the check of its schema (`checkGraphText`).
 *    A file that fails it gets no other check.
 * 2. Each changed graph file gets its engine's kind rule (`kind`) on the
 *    whole file.
 * 3. In each graph, the entry of each id of `touched` whose type is one of
 *    the graph's `nodes`, and of each key the write changed in it, names only
 *    ids that are items (`no-item`: an item directory or an item the write
 *    created, the id in its printed form) of a type in `nodes` (`node-type`).
 * 4. In each graph, each id of `touched` that is an item of a type in
 *    `nodes` gets its engine's per-item rules (`check`), with the work unit
 *    of each item as the write leaves the containment graph (`workUnit`),
 *    and with the status of each item that `ctx.statusOf` gives: the store
 *    write gives each status as the write leaves it, and the whole graph
 *    pass of `bl-validate` (`next/store/validate.js`) the status on disk
 *    (`statusReader`). It gets the file's
 *    value before the write too (the `base`; the value itself for a file the
 *    write did not change), for a rule on the change: the containment engine
 *    refuses an edge that the write adds to a closed parent. A check of the
 *    files as they are (`bl-validate`, `ctx.asIs`) makes no rule on a change:
 *    each file's value before is the value itself.
 * 5. Of the findings of step 4, those of the engine's definition rules
 *    (`definitionRules`, the rules that compare an entry with an item
 *    definition) stay only as `keptFindings` says: none for the entry of an
 *    item that is closed before and after the change; each one in a check of
 *    the files as they are, for an item that the change closes or reopens,
 *    and for an item of `items` in a change by work (`ctx.edit` not set); and
 *    else only each one that the entry did not have before the change. So
 *    work on an open item needs its entries to fit its definition, and a
 *    change to a graph file only (`bl attach`, `bl detach`) is refused only for
 *    a fault that it adds. Every other rule applies to the entry of every item.
 *
 * An entry that the write did not touch gets no rule, so its fault does not
 * refuse the write; `bl-validate` reports it. A graph file that the
 * write did not change is read only when an id of `touched` is of one of its
 * `nodes`, or, for the containment file, when the rank rule needs the work
 * unit of a touched node. A file that then fails its schema is an error
 * (`parseGraph`).
 *
 * @param {import('./engines/containment.js').GraphContext} ctx
 * @param {Array<{ graph: Graph, base: string|null, text: string|null }>} files
 *   each graph file the write changed: its text before (null for no file) and after (null for a
 *   file that cannot be read, which the caller reports: like a file that fails its schema, it
 *   gets no other check)
 * @param {string[]} items  the ids of the items whose files the write changed
 * @param {(id: string) => boolean} exists  whether the item with this printed id exists
 * @returns {{ findings: GraphFinding[], touched: Set<string> }}
 */
export function checkGraphs(ctx, files, items, exists) {
  const schemaFindings = files.flatMap(({ graph, text }) => (text === null ? [] : checkGraphText(graph, text)));
  const unread = files.filter(({ text }) => text === null).map(({ graph }) => graph.path);
  const failed = new Set([...unread, ...schemaFindings.map(({ file }) => file)]);
  const valid = files.filter(({ graph }) => !failed.has(graph.path));
  const keys = new Map(valid.map(({ graph, base, text }) => [graph.path, changedIds(graph, base, text)]));
  // The value of each changed file before the write, for the rules on a change.
  const befores = new Map(valid.map(({ graph, base }) => [graph.path, parseGraph(graph, base)]));
  // A changed file that cannot be read or fails its schema reads as its engine's empty: it has its finding already.
  const values = new Map(
    files.map(({ graph, text }) => [
      graph.path,
      failed.has(graph.path) ? structuredClone(graph.module.empty) : parseGraph(graph, text),
    ]),
  );
  const ownFiles = new Set(items);
  const touched = new Set([...items, ...[...keys.values()].flat()]);
  const typeOf = (/** @type {string} */ id) => printedType(ctx, id);
  const valueOf = graphValues(ctx, (g) => values.get(g.path));
  const unitOf = (/** @type {string} */ id) => workUnit(ctx, valueOf, id);
  const findings = graphs(ctx)
    .filter((g) => !failed.has(g.path))
    .flatMap((g) => {
      const ofNodes = [...touched].filter((id) => g.nodes.includes(typeOf(id) ?? ''));
      const changedKeys = keys.get(g.path) ?? [];
      if (ofNodes.length === 0 && !keys.has(g.path)) return [];
      const value = valueOf(g.engine);
      const nodeFindings = [...new Set([...ofNodes, ...changedKeys])].flatMap((key) =>
        [...new Set(g.module.names(value, key))].flatMap((id) => {
          const type = typeOf(id);
          if (type === undefined || !exists(id)) {
            return [{ item: key, rule: 'no-item', message: `${id} is no item in the backlog` }];
          }
          return g.nodes.includes(type)
            ? []
            : [{ item: key, rule: 'node-type', message: `${id} is a ${type}, not a node type of the graph ${g.name}` }];
        }),
      );
      const before = ctx.asIs ? value : (befores.get(g.path) ?? value);
      const check = (/** @type {any} */ of, /** @type {string[]} */ ids) =>
        g.module.check(of, ids, ctx, unitOf, before);
      return [
        ...(keys.has(g.path) ? g.module.kind(value) : []),
        ...nodeFindings,
        ...keptFindings(
          ctx,
          g.module.definitionRules,
          check(value, ofNodes.filter(exists)),
          (ids) => check(before, ids),
          ownFiles,
        ),
      ].map((finding) => ({ ...finding, file: g.path }));
    });
  return { findings: [...schemaFindings, ...findings], touched };
}

/**
 * The findings of an engine's `check` that stay, in their order: each finding of a rule that is
 * not one of the engine's `rules`, and, of each item's findings of a definition rule, those that
 * `definitionFindings` keeps. The item is closed after the change when its type's `closed` list
 * holds the status that `ctx.statusOf` gives, and before it by `ctx.statusBefore`. The change
 * changes the item's own files when `ownFiles` holds its id. The findings before the change are
 * those of `checkBefore` for the item, or none for an item of `ctx.created`. `checkBefore` runs
 * at most once, when `definitionFindings` first reads them, on each item of a definition finding
 * that the change does not create.
 * @template {{ item: string, rule: string }} F
 * @param {import('./engines/containment.js').GraphContext} ctx
 * @param {ReadonlySet<string>} rules  the engine's definition rules
 * @param {F[]} after  the findings of `check` as the change leaves the graph, or as it is
 * @param {(ids: string[]) => F[]} checkBefore  the findings of `check` on the value before the change
 * @param {ReadonlySet<string>} ownFiles  the ids of the items whose files the change changes
 * @returns {F[]}
 */
function keptFindings(ctx, rules, after, checkBefore, ownFiles) {
  const byItem = Map.groupBy(
    after.filter(({ rule }) => rules.has(rule)),
    ({ item }) => item,
  );
  if (byItem.size === 0) return after;
  const closed = (/** @type {string} */ id, /** @type {import('./item-json.js').StatusOf} */ statusOf) =>
    isClosedStatus(ctx, /** @type {string} */ (printedType(ctx, id)), statusOf(id));
  // The items that had an entry before the change: all but the ones that the change creates.
  const old = [...byItem.keys()].filter((id) => !ctx.created?.has(id));
  /** @type {Map<string, F[]>|undefined} */
  let earlier;
  const beforeOf = (/** @type {string} */ id) => {
    if (ctx.created?.has(id)) return [];
    earlier ??= Map.groupBy(
      checkBefore(old).filter(({ rule }) => rules.has(rule)),
      ({ item }) => item,
    );
    return earlier.get(id) ?? [];
  };
  const kept = new Set(
    [...byItem].flatMap(([id, findings]) =>
      definitionFindings({
        after: findings,
        closedBefore: closed(id, ctx.statusBefore),
        closedAfter: closed(id, ctx.statusOf),
        asIs: ctx.asIs === true,
        edit: ctx.edit === true,
        ownFiles: ownFiles.has(id),
        before: () => beforeOf(id),
      }),
    ),
  );
  return after.filter((finding) => !rules.has(finding.rule) || kept.has(finding));
}

/**
 * @typedef {(engine: string) => any} GraphValues
 *   the value of the graph of an engine, or a copy of the engine's `empty`
 *   when no configured graph has that engine
 */

/**
 * The graph values of a read or a write (`GraphValues`): each graph's value
 * is `staged(graph)` when that gives one, else its file's (`fileValue`). It
 * reads each file at most once, at the first call for its engine.
 * @param {StoreContext} ctx
 * @param {(graph: Graph) => unknown} [staged]  a value that a write holds for the graph, or undefined
 * @returns {GraphValues}
 */
export function graphValues(ctx, staged = () => undefined) {
  const all = graphs(ctx);
  /** @type {Map<string, unknown>} */
  const read = new Map();
  return (engine) => {
    const g = all.find((other) => other.engine === engine);
    if (g === undefined) return structuredClone(ENGINES[/** @type {keyof typeof ENGINES} */ (engine)].empty);
    if (!read.has(engine)) read.set(engine, staged(g) ?? fileValue(ctx, g));
    return read.get(engine);
  };
}

/**
 * The work unit of the item `id` by the containment graph of `graphs`
 * (`containment.workUnit`): `null` for an item whose type is not in
 * `work_types`, the item's own id for a work unit, else the work unit of its
 * first parent of a work type. The rank rule and the record's `unit`
 * both use it.
 * @param {StoreContext} ctx
 * @param {GraphValues} graphs
 * @param {string} id  an id in its printed form
 * @returns {string|null}
 */
export const workUnit = (ctx, graphs, id) => containment.workUnit(graphs('containment'), id, ctx);

/**
 * The work units of the item `id` by the containment graph of `graphs`
 * (`containment.workUnits`): the item itself when it is a work unit, then
 * every work unit above it on any containment path. A dependency entry lifts
 * to these work units of its two items (`unitDependencies`, `waitingUnits`).
 * @param {StoreContext} ctx
 * @param {GraphValues} graphs
 * @param {string} id  an id in its printed form
 * @returns {string[]}
 */
export const workUnitsOf = (ctx, graphs, id) => containment.workUnits(graphs('containment'), id, ctx);

/**
 * The work units that a dependency entry of `gated` on `item` joins: it gives
 * one edge from each work unit of `gated` (`from`) to each work unit of `item`
 * (`to`). It gives null when the two share a work unit, so an entry inside a
 * work unit and a self-entry join none: they are an ordering, not a block.
 * @param {StoreContext} ctx
 * @param {GraphValues} graphs
 * @param {string} gated  the item that holds the entry
 * @param {string} item  the item that the entry names
 * @returns {{ from: string[], to: string[] } | null}
 */
export function entryUnits(ctx, graphs, gated, item) {
  const from = workUnitsOf(ctx, graphs, gated);
  const to = workUnitsOf(ctx, graphs, item);
  return to.some((unit) => from.includes(unit)) ? null : { from, to };
}

/**
 * The work parent of the item `id` by the containment graph of `graphs`
 * (`containment.workParent`): its first parent of a work type, or `null`. The
 * record's `work_parent` reads it.
 * @param {StoreContext} ctx
 * @param {GraphValues} graphs
 * @param {string} id  an id in its printed form
 * @returns {string|null}
 */
export const workParent = (ctx, graphs, id) => containment.workParent(graphs('containment'), id, ctx);

/**
 * The nearest ancestor of each item type of the item `id` by the containment
 * graph of `graphs` (`containment.ancestors`), as type → id. The record's
 * `ancestors` reads it.
 * @param {StoreContext} ctx
 * @param {GraphValues} graphs
 * @param {string} id  an id in its printed form, of an item type
 * @returns {Record<string, string>}
 */
export const ancestorsOf = (ctx, graphs, id) => containment.ancestors(graphs('containment'), id, ctx);

/**
 * The children of the item `id` by the containment graph of `graphs`
 * (`containment.childrenOf`): each item whose containment entry names it, of
 * any type. The CEL function `children(type)` reads them.
 * @param {GraphValues} graphs
 * @param {string} id  an id in its printed form
 * @returns {string[]}
 */
export const childrenOf = (graphs, id) => containment.childrenOf(graphs('containment'), id);

/**
 * The value of the graph of `engine` in `graphs`, for a read that walks its
 * edges (`descendantsOf`, `list --tree`). A cycle (the engine's `kind`
 * rule) is an error that gives each cycle: the store write refuses one, but a
 * file changed by hand can hold one, and a walk over it gives a false result.
 * @param {GraphValues} graphs
 * @param {'containment'|'dependency'} engine
 * @returns {any}
 */
export function acyclic(graphs, engine) {
  const value = graphs(engine);
  const faults = ENGINES[engine].kind(value);
  if (faults.length > 0) {
    throw new Error([`the ${engine} graph has a cycle:`, ...faults.map((f) => f.message)].join('\n  '));
  }
  return value;
}

/**
 * A depth-first walk from `start` over a graph that has no cycle (`acyclic`):
 * each id that `next(start)` gives, in its order, each followed by the walk
 * from it, with its depth, 1 for an id of `next(start)`. `start` itself is
 * not given. The walk keeps its own stack, not the call stack, so a long
 * chain cannot overflow it. `next` is read one id at a time, so a generator
 * can leave out an id that the walk gave before.
 * @param {string} start
 * @param {(id: string) => Iterable<string>} next  the ids that the edges of `id` go to
 * @returns {Generator<{ id: string, depth: number }>}
 */
export function* depthFirst(start, next) {
  const edges = [next(start)[Symbol.iterator]()];
  while (edges.length > 0) {
    const step = /** @type {Iterator<string>} */ (edges.at(-1)).next();
    if (step.done) {
      edges.pop();
      continue;
    }
    yield { id: step.value, depth: edges.length };
    edges.push(next(step.value)[Symbol.iterator]());
  }
}

/**
 * The items below the item `id` in the containment graph of `graphs`, at any
 * depth and through any slot (`list --under`): its children
 * in the order that `childrenOf` gives them, their children and so on,
 * depth-first (`depthFirst`), each id once. The item is not below itself. A
 * containment cycle is an error (`acyclic`). It reads the file once, so a
 * long chain takes time in proportion to its length.
 * @param {GraphValues} graphs
 * @param {string} id  an id in its printed form
 * @returns {string[]}
 */
export function descendantsOf(graphs, id) {
  return descendantsIn(acyclic(graphs, 'containment'), id);
}

/**
 * The walk of `descendantsOf` over the containment value `value`, with no
 * check for a cycle. Each id comes once, so the walk ends on a cycle too, and
 * a cycle away from `id` does not change its result. A check of the items
 * below `id` uses it, so a fault elsewhere in the graph does not stop it.
 * @param {any} value  a containment value that passes the engine's schema
 * @param {string} id  an id in its printed form
 * @returns {string[]}
 */
export function descendantsIn(value, id) {
  /** @type {Map<string, string[]>} each parent → its children, in the order of the file's keys */
  const children = new Map();
  for (const child of Object.keys(value)) {
    for (const parent of new Set(containment.names(value, child).slice(1))) {
      if (!children.has(parent)) children.set(parent, []);
      /** @type {string[]} */ (children.get(parent)).push(child);
    }
  }
  /** @type {Set<string>} */
  const found = new Set();
  const unseen = function* (/** @type {string} */ parent) {
    for (const child of children.get(parent) ?? []) {
      if (found.has(child)) continue;
      found.add(child);
      yield child;
    }
  };
  return [...depthFirst(id, unseen)].map((step) => step.id);
}

/**
 * The items under the item `id` (`list --under`): the items below it
 * (`descendantsOf`), then each item of a work type (`containment.ofWorkType`) that has a child
 * under `id`, through any slot. So a work unit that holds an item below `id` is under `id` too,
 * though the containment graph does not put it below `id`. The item is not under itself. A
 * containment cycle is an error (`descendantsOf`). Each id once.
 * @param {StoreContext} ctx
 * @param {GraphValues} graphs
 * @param {string} id  an id in its printed form
 * @returns {string[]}
 */
export function itemsUnder(ctx, graphs, id) {
  const found = new Set(descendantsOf(graphs, id));
  const value = graphs('containment');
  const isWork = containment.ofWorkType(ctx);
  // A set gives its loop each id that the loop adds, so the walk also goes up from a parent that joined.
  for (const item of found) {
    for (const parent of containment.names(value, item).slice(1)) {
      if (parent !== id && isWork(parent)) found.add(parent);
    }
  }
  return [...found];
}

/**
 * The dependency entries of the item `id` under `status` by the dependency
 * graph of `graphs` (`dependency.entriesOf`), each `{ item, expression }`:
 * the item may not take `status` while one of them is false. Without
 * `status`, the entries under every status (`bl next`).
 * @param {GraphValues} graphs
 * @param {string} id  an id in its printed form
 * @param {string} [status]
 */
export const dependencyEntries = (graphs, id, status) => dependency.entriesOf(graphs('dependency'), id, status);

/**
 * The items that the item `id` waits for by the dependency graph of `graphs`
 * (`list --tree`): the ids that its dependency entries name under
 * any status (`dependency.names`), each once, in the file's order, without
 * `id` itself, because a self-entry is no edge.
 * @param {GraphValues} graphs
 * @param {string} id  an id in its printed form
 * @returns {string[]}
 */
export const waitsFor = (graphs, id) => [
  ...new Set(dependency.names(graphs('dependency'), id).filter((item) => item !== id)),
];
