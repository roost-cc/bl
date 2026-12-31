/**
 * record.js — the record of an item: the one value that conditions, views and
 * prompts read, in the shape of `config/schemas/record.schema.json`.
 *
 * A record comes from the item's own files (`index.md`, `state.json`,
 * `attributes.json`, `log.jsonl` for `signatures`, and
 * `usage.jsonl` for `usage`),
 * the graph files (the containment entry, the work unit
 * and the place in the rank chain), and the `change.md` and `findings.json`
 * of the item's work unit. `recordReader` reads each graph file once for all the records it
 * builds.
 *
 * The title, the sections, the checkboxes and the signatures come from one parse of `index.md`
 * (`parsedDocument` in `parse-cache.js`). On a listing view, that parse comes from the
 * parse cache when the cache holds the document's text; on any other context, the document is
 * parsed. `checkboxes` also has a key for every section that the item's type defines
 * (`sectionsOf`), with no checkbox for one that the document lacks: a condition can read the
 * checkboxes of an optional section of any item. `sections` holds only the sections of
 * the document.
 *
 * `itemRepos` gives the repos that an item works in, from the `repos`
 * attribute of the item and of its children.
 */

import { join } from 'path';
import { documentPath } from './document.js';
import { readFindings } from './findings.js';
import { ancestorsOf, childrenOf, graphValues, workParent, workUnit } from './graphs.js';
import { ATTRIBUTES, STATE, readAttributes, readState } from './item-json.js';
import { attributesOf, backlogText, existingItem, itemDir, sectionsOf } from './items.js';
import { LOG, USAGE, readJsonl } from './jsonl.js';
import { parsedDocument } from './parse-cache.js';
import { signatureFacts } from './signatures.js';
import USAGE_ENTRY_SCHEMA from './schemas/usage-entry.schema.json' with { type: 'json' };

/**
 * @typedef {import('./items.js').StoreContext} StoreContext
 * @typedef {import('./items.js').Item} Item
 * @typedef {Record<string, any>} ItemRecord  a value of `record.schema.json`
 */

/** The file name of a work unit's change document. */
export const CHANGE = 'change.md';

/**
 * The backlog-relative path of the change document of the work unit `unit`,
 * whose item is already found.
 * @param {Item} unit
 * @returns {string}
 */
const changeFile = (unit) => `${unit.path}/${CHANGE}`;

/**
 * The backlog-relative path of the change document of the work unit `unit`.
 * It reads no `commit`, so a step's context, whose `commit` is a function, is one too.
 * @param {Omit<StoreContext, 'commit'>} ctx
 * @param {string} unit
 * @returns {string}
 * @throws {Error} when the unit has no item directory
 */
export const changePath = (ctx, unit) => changeFile(existingItem(ctx, unit));

/**
 * `value`, or an error that names the item file `path` when it is `null`
 * (not there): every item directory holds it.
 * @template T
 * @param {T|null} value
 * @param {string} path
 * @returns {T}
 */
function present(value, path) {
  if (value === null) throw new Error(`${path} is not there; every item directory holds it`);
  return value;
}

/**
 * The item's `state.json`, which every item directory holds: the source of the record's `status`,
 * `run` and `counters`.
 * @param {StoreContext} ctx
 * @param {Item} item
 * @returns {Record<string, any>}
 */
export const itemState = (ctx, item) =>
  /** @type {Record<string, any>} */ (present(readState(ctx, item), `${item.path}/${STATE}`));

/**
 * The text of the item's `index.md`, which every item directory holds: the record's `body`.
 * @param {StoreContext} ctx
 * @param {Item} item
 * @returns {string}
 */
export const itemBody = (ctx, item) => present(backlogText(ctx, documentPath(item)), documentPath(item));

/** The token kinds of a usage entry: its properties of type `Tokens` (`schemas/usage-entry.schema.json`). */
const TOKEN_KINDS = Object.entries(USAGE_ENTRY_SCHEMA.properties)
  .filter(([, node]) => node.$ref === '#/$defs/Tokens')
  .map(([kind]) => kind);

/**
 * The record's `usage`: each token kind summed over the usage entries, or
 * `null` when there is none.
 * @param {Array<Record<string, any>>} entries  the item's `usage.jsonl` entries
 * @returns {Record<string, number>|null}
 */
const usageSums = (entries) =>
  entries.length === 0
    ? null
    : Object.fromEntries(TOKEN_KINDS.map((kind) => [kind, entries.reduce((sum, entry) => sum + entry[kind], 0)]));

/**
 * A function that gives the record of an item, with any id form that
 * `parseId` reads. It reads each graph file at most once, at its first use;
 * so a command that builds many records uses one reader. An id with no item
 * directory, or an item file that is not there or cannot be read (a JSON file
 * that is not JSON, a `state.json` that fails its schema, an `attributes.json`
 * that holds no JSON object), is an error that names it. The record gives the
 * attributes that `attributes.json` holds, also when they differ from the
 * attributes of the item's type.
 * @param {StoreContext} ctx
 * @returns {(id: string) => ItemRecord}
 */
export function recordReader(ctx) {
  const graphs = graphValues(ctx);
  /**
   * The item's work unit, and the work unit's `change.md`, the absolute path of that file
   * and the work unit's `findings.json`: empty when the item has no work unit or the file is
   * not there. The path is `null` when the item has no work unit or the work unit has no
   * directory.
   * @param {Item} item
   */
  const changeOf = (item) => {
    const unit = workUnit(ctx, graphs, item.id);
    const dir = unit === null ? null : unit === item.id ? item : itemDir(ctx, unit);
    if (dir === null) return { unit, change: '', change_path: null, findings: [] };
    return {
      unit,
      change: backlogText(ctx, changeFile(dir)) ?? '',
      change_path: join(ctx.backlogDir, changeFile(dir)),
      findings: readFindings(ctx, dir) ?? [],
    };
  };
  return (id) => {
    const item = existingItem(ctx, id);
    const body = itemBody(ctx, item);
    const { title, sections } = parsedDocument(ctx, documentPath(item), body);
    const state = itemState(ctx, item);
    const attributes = /** @type {Record<string, unknown>} */ (
      present(readAttributes(ctx, item), `${item.path}/${ATTRIBUTES}`)
    );
    const declared = attributesOf(ctx, item.type);
    const containment = graphs('containment');
    const place = graphs('rank').indexOf(item.id);
    return {
      item_id: item.id,
      type: item.type,
      title: title ?? '',
      id_prefix: item.prefix,
      id_number: item.number,
      status: state.status,
      run: state.run,
      counters: Object.fromEntries(
        Object.entries(state.counters ?? {}).map(([name, counter]) => [name, { value: 0, ...counter }]),
      ),
      attributes,
      attribute_list: declared
        .filter(({ name }) => Object.hasOwn(attributes, name))
        .map(({ name }) => ({ name, value: attributes[name] })),
      sections: Object.fromEntries(sections.map((section) => [section.name, section.text])),
      body,
      // The defined sections first, each with no checkbox; a section of the document then takes its key.
      checkboxes: Object.fromEntries([
        ...sectionsOf(ctx, item.type).map(({ name }) => [name, []]),
        ...sections.map((section) => [
          section.name,
          section.checkboxes.map(({ checked, text }) => ({ checked, text })),
        ]),
      ]),
      signatures: signatureFacts(readJsonl(ctx, item, LOG), body, sections),
      path: join(ctx.backlogDir, documentPath(item)),
      dir: join(ctx.backlogDir, item.path),
      parents: Object.hasOwn(containment, item.id) ? containment[item.id] : {},
      work_parent: workParent(ctx, graphs, item.id),
      ancestors: ancestorsOf(ctx, graphs, item.id),
      ...changeOf(item),
      rank: place === -1 ? null : place + 1,
      usage: usageSums(readJsonl(ctx, item, USAGE)),
    };
  };
}

/**
 * The repos that the item `id` works in: its own
 * `repos` attribute joined with the `repos` attribute of each of its children
 * in the containment graph (`childrenOf`), each name once, sorted by name. An
 * item without the attribute, such as a task, adds nothing. It is computed at
 * each read and never stored, so a write to a child does not have to change
 * its parent, and the value cannot drift from the children.
 * @param {StoreContext} ctx
 * @param {string} id  any id form that `parseId` reads
 * @returns {string[]}
 */
export function itemRepos(ctx, id) {
  const item = existingItem(ctx, id);
  const items = [item, ...childrenOf(graphValues(ctx), item.id).map((child) => existingItem(ctx, child))];
  /** @type {(other: Item) => string[]} */
  const reposOf = (other) =>
    /** @type {{ repos?: string[] }} */ (present(readAttributes(ctx, other), `${other.path}/${ATTRIBUTES}`)).repos ??
    [];
  return [...new Set(items.flatMap(reposOf))].sort();
}

/**
 * The record of one item (`recordReader`).
 * @param {StoreContext} ctx
 * @param {string} id
 * @returns {ItemRecord}
 */
export const record = (ctx, id) => recordReader(ctx)(id);
