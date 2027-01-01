/**
 * items.js — find, list and number item directories.
 *
 * An item of a type lives in `<dir>/<directory name>`, `dir` the key of the
 * type's item definition (`config/items/<type>.yaml`), relative to the
 * backlog's root. The types are the values of `id_prefixes`. An entry of a
 * type's `dir` is an item when it is a directory whose name is a prefix of
 * that type and a number, followed by `-` (`ids.js` reads it). Two such
 * directories for one id are an error that names both. `idPrefixes` and
 * `backlogText` (one backlog file) are the reads that the store's other
 * modules share; `prefixFaults` is the start check of `id_prefixes`. An
 * item's branch is its directory name, lowercased (`branchOf`).
 */

import { accessSync, constants, existsSync, lstatSync, readFileSync, readdirSync, statSync } from 'fs';
import { basename, join, sep } from 'path';
import { attribute } from '../config/check.js';
import { pointerToken } from '../config/files.js';
import { canonical } from '../lib/lock.js';
import { IdError, parseId, printedId } from './ids.js';
import { digest } from './signatures.js';

/**
 * @typedef {{ backlogDir: string, config: import('../config/load.js').Configuration,
 *   taskLists: Record<string, string[]>,
 *   staged?: ReadonlyMap<string, { base: string|null, text: string }>,
 *   reads?: Map<string, { size: number, hash: string }|null>,
 *   listings?: ReadonlyMap<string, () => DirListing>,
 *   graphTexts?: ReadonlyMap<string, () => string|null>,
 *   commit?: string, committed?: (path: string) => string|null,
 *   parses?: import('./parse-cache.js').Parses, asIs?: boolean, edit?: boolean,
 *   current?: () => Current|null }} StoreContext
 *   the backlog's root, the frozen configuration, and each type's task-list sections, the
 *   sections that its flow's `run_task_list` nodes name (`taskListSections`);
 *   `staged`, in a staged view only (`stagedView`): backlog path → the text that a box's
 *   commit will give it, which `backlogText` reads in place of the file, and `base`, the file's
 *   text when the view read it;
 *   `reads`, in a read view only (`readView`), and in a staged view of a read view, which shares
 *   them: backlog path → the size and the hash of the bytes that the view first read from the
 *   file, or null when it was not there, which a store write compares (`changedReads`);
 *   `listings`, in a listing view only (`listingView` in `graphs.js`): type → a function
 *   that gives the read of the type's `dir`, as the view made it (`dirListing`), or throws the
 *   error of that read (`dirListings`); and `graphTexts`, in a
 *   listing view: the path of each graph file → a function that gives its text when the view
 *   was made, null for no file, or throws the error of that read; every graph read of the view
 *   calls it (`graphFileText`); the checks of `bl sync --commit` also set it, to the text that the
 *   commit leaves;
 *   `commit` and `committed`, in a commit view only (`commitView` in `commit-view.js`):
 *   the commit that the view reads, and a function that gives the text of a file of that commit
 *   by backlog path, or null for none, which `backlogText` reads in place of the files on disk;
 *   `parses`, in a listing view and in the context of shell completion only: the parse cache of the
 *   view (`parse-cache.js`), from which `parsedDocument` takes the parse of an item document;
 *   `asIs`, in the passes of `validate.js` only: the check is of the files as they are, not of a
 *   change, so no rule on a change applies (`definition-rules.js`);
 *   `edit`, in the check of an edit command only (`bl item set` and the other section writes,
 *   `bl sync --commit`, and `bl force` of a status that the item's type does not give): the
 *   change is an edit of the item, not work on it, so it is refused only for a definition fault
 *   that it adds, unless it closes or reopens the item, which is refused for every fault
 *   (`definition-rules.js`);
 *   `current`, in the context of a program that started (`start.js`): the configuration as the
 *   files hold it now, or null when they have not changed since the start (`currentContext`)
 * @typedef {{ config: import('../config/load.js').Configuration, taskLists: Record<string, string[]>,
 *   flowSet: unknown, catalogue: unknown }} Current
 *   a start made again (`renewer` in `start.js`): its configuration, task-list sections, flow set
 *   and step catalogue
 * @typedef {import('./ids.js').ItemId & { path: string }} Item
 *   `path` the item's directory, relative to the backlog's root
 * @typedef {{ items: Item[], twice: Array<{ item: Item, message: string }> }} DirListing
 *   one read of a type's `dir` (`dirListing`): every item directory, in number order, and each
 *   one whose id an earlier one has, with the message that names both (`duplicateDirs`)
 */

/**
 * `ctx` with the configuration, task-list sections, flow set and step catalogue that the files
 * hold now (`current`), or `ctx` itself when they have not changed or `ctx` has no `current`. A
 * check under the backlog lock, and each invocation of a flow, read the item definitions through
 * it, so a definition that another process pulled while this one waited counts. It throws the
 * `ConfigurationFaults` of a definition that a start would refuse.
 * @template {StoreContext} C
 * @param {C} ctx
 * @returns {C}
 */
export function currentContext(ctx) {
  const now = ctx.current?.() ?? null;
  if (now === null) return ctx;
  const { config, taskLists, flowSet, catalogue } = now;
  return { ...ctx, config, taskLists, flowSet, catalogue };
}

/**
 * `id_prefixes`: prefix → type. A backlog that sets none has no item types.
 *
 * @param {StoreContext} ctx
 * @returns {Record<string, string>}
 */
export function idPrefixes(ctx) {
  return ctx.config.scope(null).id_prefixes ?? {};
}

/**
 * The start faults of `id_prefixes`, each at the path of its key: a key that
 * equals an earlier key when case is ignored, which names both keys, and the first key of a type
 * that has no item definition (`config/items/<type>.yaml`). An id is read with its case ignored,
 * so such keys would read one id two ways; and every read of an item needs its definition.
 * @param {import('../config/load.js').Configuration} config
 * @returns {import('../config/files.js').Fault[]}
 */
export function prefixFaults(config) {
  const fault = (/** @type {string} */ prefix, /** @type {string} */ message) => ({
    ...attribute(`/id_prefixes/${pointerToken(prefix)}`, config.layers('backlog')),
    rule: 'id_prefixes',
    message,
  });
  /** @type {Map<string, string>} each key, case ignored → the first key */
  const first = new Map();
  /** @type {Set<string>} the types whose first key was seen */
  const types = new Set();
  return Object.entries(idPrefixes({ backlogDir: '', config, taskLists: {} })).flatMap(([prefix, type]) => {
    const undefinedType =
      types.has(type) || config.file('items', `${type}.yaml`) !== undefined
        ? []
        : [fault(prefix, `the type ${type} has no item definition: config/items/${type}.yaml`)];
    types.add(type);
    const earlier = first.get(prefix.toLowerCase());
    if (earlier === undefined) {
      first.set(prefix.toLowerCase(), prefix);
      return undefinedType;
    }
    return [
      ...undefinedType,
      fault(prefix, `the prefixes '${earlier}' and '${prefix}' are equal when case is ignored`),
    ];
  });
}

/**
 * The item types: the values of `id_prefixes`, each once, in its order.
 *
 * @param {StoreContext} ctx
 * @returns {string[]}
 */
export const itemTypes = (ctx) => [...new Set(Object.values(idPrefixes(ctx)))];

/**
 * `type`, checked to be an item type (`itemTypes`). Any other text is an
 * error that lists the item types.
 *
 * @param {StoreContext} ctx
 * @param {string} type
 * @returns {string}
 */
export function itemType(ctx, type) {
  const types = itemTypes(ctx);
  if (!types.includes(type)) throw new Error(`'${type}' is not an item type; the item types are ${types.join(', ')}`);
  return type;
}

/**
 * The type of the id `text` when it is an id in its printed form
 * (`printedId`), else undefined. The graph files hold ids only in that form.
 *
 * @param {StoreContext} ctx
 * @param {string} text
 * @returns {string|undefined}
 */
export function printedType(ctx, text) {
  return printedId(text, idPrefixes(ctx))?.type;
}

/**
 * A type's item definition (`config/items/<type>.yaml`). A type with no
 * definition is an error.
 *
 * @param {StoreContext} ctx
 * @param {string} type
 * @returns {Record<string, any>}
 */
export function itemDefinition(ctx, type) {
  const definition = ctx.config.file('items', `${type}.yaml`);
  if (definition === undefined) throw new Error(`no item definition for type ${type}: config/items/${type}.yaml`);
  return definition;
}

/**
 * Whether a type is retired: its item definition sets `retired: true`. `bl new` makes no item of a
 * retired type; every other command works on its items as before.
 * @param {StoreContext} ctx
 * @param {string} type
 * @returns {boolean}
 */
export const isRetired = (ctx, type) => itemDefinition(ctx, type).retired === true;

/**
 * The attributes of a type's item definition: none when it gives none.
 * @param {StoreContext} ctx
 * @param {string} type
 * @returns {Array<{ name: string, schema: object, required?: boolean }>}
 */
export const attributesOf = (ctx, type) => itemDefinition(ctx, type).attributes ?? [];

/**
 * The sections of a type's item definition, in its order: none when it gives none.
 * @param {StoreContext} ctx
 * @param {string} type
 * @returns {Array<{ name: string, purpose?: string, required?: boolean, initial?: string }>}
 */
export const sectionsOf = (ctx, type) => itemDefinition(ctx, type).sections ?? [];

/**
 * A type's statuses, from its item definition: `initial`,
 * the `open` and the `closed` list, and `all`, the `open` statuses then the
 * `closed` ones. It is the one reader of a type's statuses.
 *
 * @param {StoreContext} ctx
 * @param {string} type
 * @returns {{ initial: string, open: string[], closed: string[], all: string[] }}
 */
export function statusesOf(ctx, type) {
  const { initial, statuses } = itemDefinition(ctx, type);
  return { initial, open: statuses.open, closed: statuses.closed, all: [...statuses.open, ...statuses.closed] };
}

/**
 * Whether `status` is in the `closed` list of the type's statuses (`statusesOf`). A status that is
 * undefined, or that the type does not give, is not closed.
 *
 * @param {StoreContext} ctx
 * @param {string} type
 * @param {string|undefined} status
 * @returns {boolean}
 */
export const isClosedStatus = (ctx, type, status) =>
  status !== undefined && statusesOf(ctx, type).closed.includes(status);

/**
 * Throw when the backlog path `path` (relative to its root) leaves the
 * backlog: when it resolves, through its links, to the root or to a place
 * outside it, or when it is a link to a missing file, which a write would
 * create at the link's target. The schema of `dir` already refuses `..` and
 * absolute paths; this catches the links.
 *
 * @param {StoreContext} ctx
 * @param {string} path
 */
export function checkInside(ctx, path) {
  const full = join(ctx.backlogDir, path);
  const root = canonical(ctx.backlogDir);
  const abs = canonical(full);
  if (!abs.startsWith(root + sep)) throw new Error(`${path} is not inside the backlog ${root}: it resolves to ${abs}`);
  let link = false;
  try {
    link = lstatSync(full).isSymbolicLink();
  } catch {
    // Not there: nothing to follow.
  }
  if (link && !existsSync(full)) throw new Error(`${path} is a link to a missing file, outside what bl may write`);
}

/**
 * The `dir` of a type's item definition, checked to be inside the backlog.
 *
 * @param {StoreContext} ctx
 * @param {string} type
 */
export function typeDir(ctx, type) {
  const dir = /** @type {string} */ (itemDefinition(ctx, type).dir);
  checkInside(ctx, dir);
  return dir;
}

/**
 * The items of one type, in number order. A `dir` that does not exist yet
 * holds none. Two directories for one id are an error (`duplicateDirs`). A
 * listing view (`listingView` in `graphs.js`) reads the `dir` when it is made
 * (`dirListings`), and answers every lookup from that read.
 *
 * @param {StoreContext} ctx
 * @param {string} type
 * @returns {Item[]}
 */
function itemsOf(ctx, type) {
  const { items, twice } = dirListing(ctx, type);
  if (twice.length > 0) throw new Error(twice[0].message);
  return items;
}

/**
 * The one read of a type's `dir`, for every reader of it: every directory
 * whose name reads as an id of the type, in number order (`namedListing`),
 * and `twice`, each one whose id an earlier one has (`duplicateDirs`). So
 * the directories of one read are searched for two of one id once: a lookup
 * throws the first (`itemsOf`), and `bl-validate` reports each one
 * (`listing` in `validate.js`). A `dir` that does not exist yet
 * holds none. A listing view keeps the read of each type (`dirListings`), so
 * a lookup and a validation pass on one view share it.
 *
 * @param {StoreContext} ctx
 * @param {string} type
 * @returns {DirListing}
 */
export function dirListing(ctx, type) {
  const kept = ctx.listings?.get(type);
  if (kept !== undefined) return kept();
  const dir = typeDir(ctx, type);
  return namedListing(ctx, type, dir, readItemDirs(ctx, type, dir));
}

/**
 * One read, kept: `read` runs now, and the function that this gives returns
 * its value at each call, or throws its error. So a read that fails is an
 * error of the caller that needs it, not of the code that made the read.
 *
 * @template T
 * @param {() => T} read
 * @returns {() => T}
 */
export function keptRead(read) {
  try {
    const value = read();
    return () => value;
  } catch (error) {
    return () => {
      throw error;
    };
  }
}

/**
 * The read of each item type's `dir` for a listing view (`listingView` in
 * `graphs.js`): type → its kept read (`keptRead` of `dirListing`).
 *
 * @param {StoreContext} ctx
 * @returns {Map<string, () => DirListing>}
 */
export const dirListings = (ctx) =>
  new Map(itemTypes(ctx).map((type) => [type, keptRead(() => dirListing(ctx, type))]));

/**
 * Each directory in `items` whose id an earlier one has, with the message
 * that names both: the `twice` of a read of a type's `dir` (`dirListing`).
 *
 * @param {Item[]} items
 * @returns {Array<{ item: Item, message: string }>}
 */
function duplicateDirs(items) {
  /** @type {Map<string, Item>} */
  const first = new Map();
  return items.flatMap((item) => {
    const other = first.get(item.id);
    if (other === undefined) {
      first.set(item.id, item);
      return [];
    }
    return [{ item, message: `two directories for ${item.id}: ${other.path} and ${item.path}` }];
  });
}

/**
 * The names of the directories in a type's `dir` on disk, as one `readdir` gives them.
 *
 * @param {StoreContext} ctx
 * @param {string} type
 * @param {string} dir  the type's `dir`, checked (`typeDir`)
 * @returns {string[]}
 */
function readItemDirs(ctx, type, dir) {
  let entries;
  try {
    entries = readdirSync(join(ctx.backlogDir, dir), { withFileTypes: true });
  } catch (error) {
    const code = /** @type {NodeJS.ErrnoException} */ (error).code;
    if (code === 'ENOENT') return [];
    if (code === 'ENOTDIR') throw new Error(`the dir of type ${type}, ${dir}, is not a directory`);
    throw error;
  }
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

/**
 * The listing of a type's `dir` that holds the directories `names`: each one whose name reads as an
 * id of the type, in number order, and `twice` (`duplicateDirs`). The one rule of a listing, for a
 * `dir` on disk (`dirListing`) and in a commit (`commitView` in `commit-view.js`), which takes `dir`
 * from the type's definition and checks nothing on disk.
 *
 * @param {StoreContext} ctx
 * @param {string} type
 * @param {string} dir  the type's `dir`
 * @param {string[]} names
 * @returns {DirListing}
 */
export function namedListing(ctx, type, dir, names) {
  const prefixes = idPrefixes(ctx);
  const items = names
    .flatMap((name) => {
      const id = idOfName(prefixes, type, name);
      return id === null ? [] : [{ ...id, path: `${dir}/${name}` }];
    })
    .sort((a, b) => a.number - b.number);
  return { items, twice: duplicateDirs(items) };
}

/**
 * Every item directory that holds the backlog path `path`, by its name alone: `<dir>/<name>` for
 * the `dir` of a type's definition and a `name` that reads as an id of that type, by the rule of
 * `namedListing`. One type's `dir` may be inside an item directory of another type, so a path can
 * be under two item directories, and it is under each. A directory that the disk or a commit no
 * longer holds is one too. For the history reader (`history.js`), whose commits name directories
 * that may be gone.
 *
 * @param {StoreContext} ctx
 * @returns {(path: string) => string[]}
 */
export function itemDirsOf(ctx) {
  const prefixes = idPrefixes(ctx);
  const dirs = itemTypes(ctx).map((type) => ({ type, dir: /** @type {string} */ (itemDefinition(ctx, type).dir) }));
  return (path) =>
    dirs.flatMap(({ type, dir }) => {
      if (!path.startsWith(`${dir}/`)) return [];
      const rest = path.slice(dir.length + 1);
      // A file under the item directory: a name, a slash and more.
      const slash = rest.indexOf('/');
      const name = rest.slice(0, slash);
      return slash > 0 && idOfName(prefixes, type, name) !== null ? [`${dir}/${name}`] : [];
    });
}

/**
 * Throw unless the path of the listed item `item` is still what a read of
 * its type's `dir` takes for an item (`dirListing`): the `dir` is inside
 * the backlog (`typeDir`) and can be read, and the path is a directory, not a
 * link, a file or nothing. For a caller that keeps an `Item` of `listItems`
 * and acts on it without a new read of the `dir` (the sweep of `bl gc`). It
 * does not look for a second directory of the item's id.
 *
 * @param {StoreContext} ctx
 * @param {Item} item
 */
export function checkListed(ctx, item) {
  accessSync(join(ctx.backlogDir, typeDir(ctx, item.type)), constants.R_OK);
  if (!lstatSync(join(ctx.backlogDir, item.path), { throwIfNoEntry: false })?.isDirectory())
    throw new Error(`${item.path} is no longer a directory`);
}

/**
 * The id that the name `name` of an entry of a type's `dir` reads as: a
 * prefix of `type` and a number, followed by `-`. Null for any other name.
 * The name rule of an item's directory, on disk or gone from it.
 *
 * @param {StoreContext} ctx
 * @param {string} type
 * @param {string} name
 * @returns {import('./ids.js').ItemId | null}
 */
export const itemIdOfName = (ctx, type, name) => idOfName(idPrefixes(ctx), type, name);

/** `itemIdOfName`, with the prefixes read once. */
function idOfName(
  /** @type {Record<string, string>} */ prefixes,
  /** @type {string} */ type,
  /** @type {string} */ name,
) {
  const dash = name.indexOf('-');
  if (dash < 1) return null;
  try {
    const id = parseId(name.slice(0, dash), prefixes);
    return id.type === type ? id : null;
  } catch (e) {
    if (e instanceof IdError) return null;
    throw e;
  }
}

/**
 * The id that `text` gives, in any form `parseId` reads: the form check of an
 * id. It reads `id_prefixes` of the configuration and no directory, so a
 * caller can run it before it makes a listing view. A text that is
 * no id is an `IdError` that names it.
 *
 * @param {StoreContext} ctx
 * @param {string} text
 * @returns {import('./ids.js').ItemId}
 */
export const idOf = (ctx, text) => parseId(text, idPrefixes(ctx));

/**
 * The directory of the item with id `text` (any form `parseId` reads), or
 * `null` when its type's `dir` holds none.
 *
 * @param {StoreContext} ctx
 * @param {string} text
 * @returns {Item|null}
 */
export function itemDir(ctx, text) {
  const { id, type } = idOf(ctx, text);
  return itemsOf(ctx, type).find((item) => item.id === id) ?? null;
}

/**
 * The directory of the item with id `text`, as `itemDir` gives it, for a
 * caller that needs the item to exist.
 *
 * @param {StoreContext} ctx
 * @param {string} text
 * @returns {Item}
 * @throws {Error} that names `text`, when its type's `dir` holds no such item
 */
export function existingItem(ctx, text) {
  const item = itemDir(ctx, text);
  if (item === null) throw new Error(`there is no item ${text} in the backlog`);
  return item;
}

/**
 * The item's branch: its directory name, lowercased. Its
 * unit directory and the worktree of each of its repos are named by it.
 *
 * @param {Item} item
 * @returns {string}
 */
export const branchOf = (item) => basename(item.path).toLowerCase();

/**
 * Every item of every type: the types in `id_prefixes` order, each type's
 * items in number order.
 *
 * @param {StoreContext} ctx
 * @returns {Item[]}
 */
export function listItems(ctx) {
  return itemTypes(ctx).flatMap((type) => itemsOf(ctx, type));
}

/**
 * The next number of a type: one more than the highest number in its `dir`,
 * and 1 when it holds no item.
 *
 * @param {StoreContext} ctx
 * @param {string} type
 */
export function nextNumber(ctx, type) {
  return Math.max(0, ...itemsOf(ctx, type).map((item) => item.number)) + 1;
}

/**
 * The text of the backlog file `path` (relative to the backlog's root), or
 * `null` when it is not there. In a commit view (`ctx.committed`), the path's
 * text in the view's commit, or `null` when the commit holds no such file: the
 * view reads no file on disk, so no link on disk is followed. A directory of
 * the commit at the path, or a file above it, is an error. In a staged
 * view (`ctx.staged`), a path that the view holds gives its staged text. A
 * path that leaves the backlog through a link is an error. In a read view
 * (`ctx.reads`), the first read of a file from disk notes it (`readView`).
 *
 * @param {StoreContext} ctx
 * @param {string} path
 * @returns {string|null}
 */
export function backlogText(ctx, path) {
  if (ctx.committed !== undefined) return ctx.committed(path);
  checkInside(ctx, path);
  const staged = ctx.staged?.get(path);
  if (staged !== undefined) return staged.text;
  /** @type {Buffer|null} */
  let bytes;
  try {
    bytes = readFileSync(join(ctx.backlogDir, path));
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code !== 'ENOENT') throw e;
    bytes = null;
  }
  if (ctx.reads !== undefined && !ctx.reads.has(path)) {
    ctx.reads.set(path, bytes === null ? null : { size: bytes.length, hash: digest(bytes) });
  }
  return bytes === null ? null : bytes.toString('utf8');
}

/**
 * A read view of `ctx`: `ctx` with empty notes (`reads`). Each read of a
 * backlog file through it (`backlogText`) notes the file the first time: the
 * size and the hash of its bytes, or null when the file is not there. A
 * store write that gets the view compares the notes with the files under the
 * backlog lock (`changedReads`), so it commits nothing that was decided on a
 * file that another writer changed since.
 * @template {StoreContext} C
 * @param {C} ctx
 * @returns {C}
 */
export function readView(ctx) {
  return { ...ctx, reads: new Map() };
}

/**
 * The paths of the notes of `ctx` (`readView`) whose files changed since the
 * view read them. A file that appeared, went away, or has another size
 * changed, and is not read. A file of the same size is read, and its hash
 * decides. The unit is the whole file.
 * @param {StoreContext} ctx
 * @returns {string[]}
 */
export function changedReads(ctx) {
  return [...(ctx.reads ?? [])].flatMap(([path, noted]) => {
    const file = join(ctx.backlogDir, path);
    const stat = statSync(file, { throwIfNoEntry: false });
    if (stat === undefined || noted === null) return (stat === undefined) === (noted === null) ? [] : [path];
    if (stat.size !== noted.size) return [path];
    return digest(readFileSync(file)) === noted.hash ? [] : [path];
  });
}
