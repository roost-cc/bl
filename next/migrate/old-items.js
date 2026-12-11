/**
 * old-items.js — the one reader of today's items for the migration (F-146 S-2091).
 *
 * `oldItems(root)` walks the item directories of a backlog of today's `bl` and
 * gives each item's type, id, path, frontmatter, body and status. Every step
 * of the migration reads today's items through it and no other reader.
 *
 * The layout is today's (`src/backlog-graph.js`, the kind table): a story,
 * feature, batch, component or epic is a directory `<prefix><n>-<slug>/` with
 * an `index.md`; a theme is a directory whose name is its id; a task is a flat
 * file `tasks/T<n>-<slug>.md`. The frontmatter is read as today's `bl` reads
 * it (`src/config.js` `parseFrontmatter`): YAML under the failsafe schema, so
 * every scalar is a string and the parse changes no value.
 */

import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { parseDocument } from 'yaml';

/**
 * Today's item types: the directory, the entry each item takes there, and the
 * frontmatter key of its id. Every type's id key is `<type>_id`.
 */
export const OLD_TYPES = Object.freeze([
  { type: 'story', dir: 'stories', entry: /^S\d+/ },
  { type: 'feature', dir: 'features', entry: /^F\d+/ },
  { type: 'batch', dir: 'batches', entry: /^B\d+/ },
  { type: 'epic', dir: 'epics', entry: /^E\d+/ },
  { type: 'component', dir: 'components', entry: /^C\d+/ },
  { type: 'theme', dir: 'themes', entry: /^[a-z][a-z0-9-]*$/ },
  { type: 'task', dir: 'tasks', entry: /^T\d+(?:-[^/]*)?\.md$/, file: true },
]);

/**
 * @typedef {object} OldItem
 * @property {string} type  `story`, `feature`, `batch`, `epic`, `component`, `theme` or `task`
 * @property {string} id  as its frontmatter writes it (`S-12`, `C00`, `backlog`)
 * @property {string} path  its markdown file, backlog-relative (`stories/S12-x/index.md`)
 * @property {Record<string, any>} frontmatter  every scalar a string
 * @property {string} body  the text after the frontmatter's closing `---`
 * @property {string|null} status  the `to` of its last transition, else its
 *   `status`, else null (an epic, a component or a theme has none)
 */

/**
 * Every item of the backlog at `root`, in the order of `OLD_TYPES`, then by
 * entry name. Throws, naming the file, when an item's frontmatter is missing,
 * is not YAML, or has no id.
 * @param {string} root
 * @returns {OldItem[]}
 */
export function oldItems(root) {
  return OLD_TYPES.flatMap(({ type, dir, entry, file }) =>
    entryNames(join(root, dir))
      .filter((name) => entry.test(name))
      .map((name) => (file ? join(dir, name) : join(dir, name, 'index.md')))
      .filter((path) => statSync(join(root, path), { throwIfNoEntry: false })?.isFile())
      .map((path) => readItem(root, type, path)),
  );
}

/**
 * A whole number of today's frontmatter, where every scalar is a string
 * (`points: "3"`). Other text, a value that is not text (a list or a
 * mapping), and a number above `Number.MAX_SAFE_INTEGER` (JSON would hold
 * another value), is an error that names the field.
 * @param {unknown} text
 * @param {string} field
 */
export function wholeNumber(text, field) {
  if (typeof text !== 'string') throw new Error(`${field} is ${JSON.stringify(text)}, not a whole number`);
  if (!/^\d+$/.test(text)) throw new Error(`${field} is '${text}', not a whole number`);
  const number = Number(text);
  if (!Number.isSafeInteger(number)) throw new Error(`${field} is ${text}, above ${Number.MAX_SAFE_INTEGER}`);
  return number;
}

/**
 * The timestamp of a date of today's frontmatter (`added: "2026-11-22"`), at
 * the start of the day in UTC. Other text, and a value that is not text, is
 * an error that names the field.
 * @param {unknown} text
 * @param {string} field
 */
export function dayStart(text, field) {
  if (typeof text !== 'string') throw new Error(`${field} is ${JSON.stringify(text)}, not a date (YYYY-MM-DD)`);
  if (!/^\d{4}-\d\d-\d\d$/.test(text)) throw new Error(`${field} is '${text}', not a date (YYYY-MM-DD)`);
  return `${text}T00:00:00Z`;
}

/**
 * The sorted entry names of the directory `dir`, none when it is missing.
 * `live.js` lists `.bl/` with it too.
 * @param {string} dir
 * @returns {string[]}
 */
export function entryNames(dir) {
  try {
    return readdirSync(dir).sort();
  } catch (e) {
    if (/** @type {NodeJS.ErrnoException} */ (e).code === 'ENOENT') return [];
    throw e;
  }
}

/**
 * @param {string} root
 * @param {string} type
 * @param {string} path  backlog-relative
 * @returns {OldItem}
 */
function readItem(root, type, path) {
  const text = readFileSync(join(root, path), 'utf8');
  const match = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!match) throw new Error(`${path}: no frontmatter`);
  const doc = parseDocument(match[1], { schema: 'failsafe' });
  if (doc.errors.length > 0) throw new Error(`${path}: frontmatter is not YAML: ${doc.errors[0].message}`);
  const frontmatter = doc.toJS() ?? {};
  if (typeof frontmatter !== 'object' || Array.isArray(frontmatter)) {
    throw new Error(`${path}: frontmatter is not a mapping`);
  }
  const id = frontmatter[`${type}_id`];
  if (typeof id !== 'string' || id === '') throw new Error(`${path}: no ${type}_id`);
  const transitions = Array.isArray(frontmatter.transitions) ? frontmatter.transitions : [];
  const status = transitions.at(-1)?.to ?? frontmatter.status ?? null;
  return { type, id, path, frontmatter, body: match[2], status };
}
