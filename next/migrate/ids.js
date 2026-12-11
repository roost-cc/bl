/**
 * ids.js — each of today's items' new id and new directory (F-146 D5,
 * S-2094). Every migration step that names an item by its new id reads it
 * here.
 *
 * - An id keeps its prefix and its number, in its printed form (`parseId`,
 *   `store/ids.js`): a zero-padded id loses its zeros (`C00` becomes `C-0`,
 *   `S-01` becomes `S-1`), and an epic's `E50` becomes `E-50`.
 * - A theme, whose id today is its slug, takes the theme prefix and the
 *   number of its slug among the sorted slugs (D-605): `accounts` becomes
 *   `TH-1`.
 * - The directory keeps its type's directory and its name, with the new id
 *   in place of the old one (`stories/S01-login` becomes `stories/S1-login`).
 *   A theme's becomes `themes/TH<n>-<slug>`, and a flat task file
 *   `tasks/T<n>-<slug>.md` becomes the directory `tasks/T<n>-<slug>`.
 *
 * A reference to an item in today's frontmatter (`component: C01`,
 * `theme: backlog`, `found_by: F-60`) gives its new id through `ids.of`.
 */

import { dirName, formatId, IdError, parseId } from '../store/ids.js';

/**
 * @typedef {object} NewId
 * @property {string} id  the printed id (`S-1`, `TH-3`)
 * @property {string} type
 * @property {string} path  the item's new directory, backlog-relative
 */

/**
 * @typedef {object} NewIds
 * @property {(item: import('./old-items.js').OldItem) => NewId} item  the new id of one of today's items
 * @property {(text: string) => string|null} find  the new id of the item
 *   that a reference names, in any form `parseId` reads, or a theme's slug;
 *   null for a text that names no item (`S-9, S-11`, or a deleted item)
 * @property {(text: string) => string} of  `find`, for a reference that
 *   must name an item: one that names none is an error that names it
 */

/**
 * The new id and directory of each of `items`. Throws, naming both, when two
 * items get one id, and, naming the item, when an id does not read as an id
 * of its type.
 * @param {readonly import('./old-items.js').OldItem[]} items  today's items
 * @param {Record<string, string>} idPrefixes  prefix → type (`backlog.yaml`)
 * @returns {NewIds}
 */
export function newIds(items, idPrefixes) {
  const themePrefix = prefixOf(idPrefixes, 'theme');
  const slugs = items
    .filter((item) => item.type === 'theme')
    .map((item) => item.id)
    .sort();
  /** @type {Map<import('./old-items.js').OldItem, NewId>} */
  const byItem = new Map();
  /** @type {Map<string, import('./old-items.js').OldItem>} each reference key → its item */
  const byKey = new Map();
  for (const item of items) {
    const [dir, name] = item.path.split('/');
    let id;
    let rest;
    if (item.type === 'theme') {
      id = { prefix: themePrefix, number: slugs.indexOf(item.id) + 1 };
      rest = `-${name}`;
    } else {
      const parsed = parseId(item.id, idPrefixes);
      if (parsed.type !== item.type) throw new Error(`${item.path}: ${item.id} is not an id of a ${item.type}`);
      id = parsed;
      // The name after its id: `-login` of `S01-login`, and of the task file `T5-login.md`.
      rest = name.replace(/\.md$/, '').replace(/^[A-Za-z]+-?\d+/, '');
    }
    const printed = formatId(id.prefix, id.number);
    const key = keyOf(item.type === 'theme' ? item.id : printed);
    const other = byKey.get(key);
    if (other !== undefined) throw new Error(`${other.path} and ${item.path} both get the id ${printed}`);
    byKey.set(key, item);
    const base = rest.startsWith('-') ? `${id.prefix}${id.number}${rest}` : dirName(id, item.frontmatter.title ?? '');
    byItem.set(item, { id: printed, type: item.type, path: `${dir}/${base}` });
  }

  /** The key of a reference: a theme's slug as it is, any other id in its printed form. */
  function keyOf(/** @type {string} */ text) {
    try {
      return parseId(text, idPrefixes).id;
    } catch (e) {
      if (e instanceof IdError) return text;
      throw e;
    }
  }

  /** @type {(text: string) => string|null} */
  const find = (text) => {
    const item = byKey.get(keyOf(text));
    return item === undefined ? null : /** @type {NewId} */ (byItem.get(item)).id;
  };
  return {
    item: (item) => /** @type {NewId} */ (byItem.get(item)),
    find,
    of(text) {
      const id = find(text);
      if (id === null) throw new Error(`'${text}' names no item of the backlog`);
      return id;
    },
  };
}

/**
 * The first prefix of `idPrefixes` whose type is `type`. A type with none is
 * an error.
 * @param {Record<string, string>} idPrefixes
 * @param {string} type
 */
function prefixOf(idPrefixes, type) {
  const prefix = Object.keys(idPrefixes).find((key) => idPrefixes[key] === type);
  if (prefix === undefined) throw new Error(`backlog.yaml id_prefixes gives no prefix for the type ${type}`);
  return prefix;
}
