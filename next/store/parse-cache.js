/**
 * parse-cache.js — the parse cache: the outline of each item document (`outlineOf` in
 * `document.js`), kept between runs so that a read over many items parses only the documents whose
 * text changed (S-2172).
 *
 * The document's text is the source of truth. The cache holds nothing that `parseDocument` does not
 * give for that text, so a cache that cannot be used is discarded and built again, and nothing is
 * lost.
 *
 * - It is the SQLite file `.bl/documents.sqlite` in the backlog, a cache file (`cache-file.js`).
 * - `documents` holds one row for each document: `path`, its backlog path; `sha`, the SHA-256 of
 *   its text (`digest`); and `outline`, the outline of that text, as JSON.
 * - A row answers only for the text that it was made from: a document whose text has another
 *   SHA-256 is parsed, and the write replaces its row. A row whose `outline` is not UTF-8 or not an
 *   outline (`OUTLINE`) is damaged: the document is parsed, and the write replaces the row.
 * - A cache of a higher version is from a newer bl. This bl does not use it and does not change
 *   it: it parses every document, and no command fails because of the cache (S-2172, Decision 5).
 *
 * Only a listing view (`listingView` in `graphs.js`, and a commit view) and the context of shell
 * completion (`commands/complete.js`) have a parse cache: their `parses`. Such a context reads every
 * row at its first parse, and `writeParses` puts the outlines that it made in the cache. A flow, a
 * step and a store write have none: they parse the document.
 */

import { join } from 'node:path';
import { checkValue } from '../config/check.js';
import { resetSchema, schemaOf, transaction, withCache } from './cache-file.js';
import { fromOutline, outlineOf, parseDocument } from './document.js';
import { digest } from './signatures.js';

/**
 * @typedef {import('./items.js').StoreContext} StoreContext
 * @typedef {{ sha: string, outline: string | null }} Row  a row of `documents` without its path;
 *   `outline` is `null` when its bytes are not UTF-8
 * @typedef {{ kept: { rows?: Map<string, Row> }, fresh: Map<string, Row> }} Parses  the parse
 *   cache of a view: `kept.rows`, the cache's rows by path when the view has read them, with each
 *   row that the view made; `fresh`, the rows that one selection on the view made and has not
 *   written (`selectionParses`)
 */

/** The cache's file, from the backlog's root. */
export const CACHE_FILE = join('.bl', 'documents.sqlite');

/**
 * The version of everything that the cache holds: `SCHEMA`, the outline (`OUTLINE`, `outlineOf`),
 * and what `parseDocument` gives for a text, its Markdown packages included (`PARSER_PACKAGES`). A
 * change of any of them MUST raise it: the rows that an older bl wrote are then discarded.
 */
export const VERSION = 1;

/**
 * Each package that the Markdown parse of `document.js` runs, with its version: the packages that
 * `document.js` imports and every package that they depend on, as `package-lock.json` gives them.
 * A row of the cache is the parse of these versions. So a change here MUST raise `VERSION`, and a
 * test fails while this list and `package-lock.json` differ (S-2172, Decision 4).
 */
export const PARSER_PACKAGES = Object.freeze({
  '@types/debug': '4.1.13',
  '@types/mdast': '4.0.4',
  '@types/ms': '2.1.0',
  '@types/unist': '3.0.3',
  'character-entities': '2.0.2',
  debug: '4.4.3',
  'decode-named-character-reference': '1.3.0',
  dequal: '2.0.3',
  devlop: '1.1.0',
  'longest-streak': '3.1.0',
  'mdast-util-from-markdown': '2.1.0',
  'mdast-util-gfm-task-list-item': '2.0.1',
  'mdast-util-phrasing': '4.1.0',
  'mdast-util-to-markdown': '2.2.2',
  'mdast-util-to-string': '4.0.0',
  micromark: '4.0.3',
  'micromark-core-commonmark': '2.0.4',
  'micromark-extension-gfm-task-list-item': '2.1.0',
  'micromark-factory-destination': '2.0.1',
  'micromark-factory-label': '2.0.1',
  'micromark-factory-space': '2.1.0',
  'micromark-factory-title': '2.0.1',
  'micromark-factory-whitespace': '2.0.1',
  'micromark-util-character': '2.1.1',
  'micromark-util-chunked': '2.0.1',
  'micromark-util-classify-character': '2.0.1',
  'micromark-util-combine-extensions': '2.0.1',
  'micromark-util-decode-numeric-character-reference': '2.0.2',
  'micromark-util-decode-string': '2.0.1',
  'micromark-util-edit-map': '1.0.0',
  'micromark-util-encode': '2.0.1',
  'micromark-util-html-tag-name': '2.0.1',
  'micromark-util-normalize-identifier': '2.0.1',
  'micromark-util-resolve-all': '2.0.1',
  'micromark-util-sanitize-uri': '2.0.1',
  'micromark-util-subtokenize': '2.1.0',
  'micromark-util-symbol': '2.0.1',
  'micromark-util-types': '2.0.3',
  ms: '2.1.3',
  'unist-util-is': '6.0.1',
  'unist-util-stringify-position': '4.0.0',
  'unist-util-visit': '5.2.0',
  'unist-util-visit-parents': '6.1.0',
  zwitch: '2.0.4',
});

/** SQLite's `application_id` of the cache, the text `bld1`: the mark of a file that the cache made. */
export const APPLICATION_ID = 0x626c6431;

const SCHEMA = `
  CREATE TABLE documents (path TEXT PRIMARY KEY, sha TEXT NOT NULL, outline TEXT NOT NULL);
`;

/** The parse cache as a cache file (`cache-file.js`). */
const CACHE = Object.freeze({
  file: CACHE_FILE,
  version: VERSION,
  applicationId: APPLICATION_ID,
  unmarked: 0,
  tables: Object.freeze(['documents']),
  schema: SCHEMA,
  newer: 'leave',
});

const OFFSET = { type: 'integer', minimum: 0 };
const RANGE = {
  type: 'object',
  required: ['start', 'end'],
  additionalProperties: false,
  properties: { start: OFFSET, end: OFFSET },
};

/** The shape of an outline (`Outline` in `document.js`): the cache checks each row that it gives back. */
export const OUTLINE = Object.freeze({
  type: 'object',
  required: ['title', 'sections'],
  additionalProperties: false,
  properties: {
    title: { type: ['string', 'null'] },
    sections: {
      type: 'array',
      items: {
        type: 'object',
        required: ['name', 'heading', 'content', 'checkboxes'],
        additionalProperties: false,
        properties: {
          name: { type: 'string' },
          heading: RANGE,
          content: RANGE,
          checkboxes: {
            type: 'array',
            items: {
              type: 'object',
              required: ['checked', 'start', 'end', 'textEnd'],
              additionalProperties: false,
              properties: { checked: { type: 'boolean' }, start: OFFSET, end: OFFSET, textEnd: OFFSET },
            },
          },
        },
      },
    },
  },
});

/** The parse cache of a new view: nothing read, nothing made. */
export const keptParses = () => /** @type {Parses} */ ({ kept: {}, fresh: new Map() });

/**
 * The parse cache of each selection (`selectionParses`) → the one that it got: of its view, or of
 * the selection that it runs in.
 * @type {WeakMap<Parses, Parses>}
 */
const OUTER = new WeakMap();

/**
 * The parse cache of one selection on a view whose parse cache is `parses`, which may be the parse
 * cache of a selection that the new one runs in: it shares the view's rows, so that the view parses
 * a document once, and keeps the rows that the selection makes for its own end (`endSelection`).
 * So a selection that throws writes none, also when another selection on the view writes.
 * @param {Parses} parses
 * @returns {Parses}
 */
export function selectionParses(parses) {
  const own = { kept: parses.kept, fresh: new Map() };
  OUTER.set(own, parses);
  return own;
}

/**
 * End the selection on `ctx`, which did not throw, with the rows that it made (`selectionParses`).
 * A selection that runs inside another selection gives them to that one, which writes them only
 * when it ends too. Any other selection writes them (`writeParses`).
 * @param {StoreContext} ctx
 */
export function endSelection(ctx) {
  const outer = OUTER.get(/** @type {Parses} */ (ctx.parses));
  if (!OUTER.has(outer)) return writeParses(ctx);
  for (const [path, row] of /** @type {Parses} */ (ctx.parses).fresh) outer.fresh.set(path, row);
}

/**
 * Every row of the cache by path, or `null` when the cache cannot be read (`withCache`) or the
 * file is not the cache (`schemaOf`). A cache of a lower version is empty.
 * @param {StoreContext} ctx
 * @returns {Map<string, Row> | null}
 */
function readRows(ctx) {
  return withCache(CACHE, ctx, (db) =>
    transaction(db, 'BEGIN', () => {
      const schema = schemaOf(CACHE, db);
      if (schema === 'foreign') return null;
      if (schema === 'lower') return new Map();
      // The outline's bytes, so that bytes that are not UTF-8 are not read as U+FFFD (`utf8`).
      return new Map(
        db
          .prepare('SELECT path, sha, CAST(outline AS BLOB) AS outline FROM documents')
          .all()
          .map(({ path, sha, outline }) => [
            /** @type {string} */ (path),
            /** @type {Row} */ ({ sha, outline: utf8(/** @type {Uint8Array} */ (outline)) }),
          ]),
      );
    }),
  );
}

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** The text of `bytes`, or `null` when they are not UTF-8: the outline of a damaged row. */
function utf8(/** @type {Uint8Array} */ bytes) {
  try {
    return UTF8.decode(bytes);
  } catch {
    return null;
  }
}

/** The outline of a row's `outline` text, or `null` for a damaged row. */
function outlineIn(/** @type {string | null} */ text) {
  if (text === null) return null;
  try {
    const outline = JSON.parse(text);
    return checkValue(OUTLINE, outline).length === 0 ? outline : null;
  } catch {
    return null;
  }
}

/**
 * The parse of the document at the backlog path `path`, whose text is `text`: the title and the
 * sections, as `parseDocument` gives them. On a view with a parse cache (`ctx.parses`), a document
 * whose row is of this text is not parsed (`fromOutline`), and its sections have no `nodes`. Any
 * other document is parsed, and the view keeps its row for `writeParses`.
 * @param {StoreContext} ctx
 * @param {string} path
 * @param {string} text
 * @returns {Pick<import('./document.js').ParsedDocument, 'title'> &
 *   { sections: Array<Omit<import('./document.js').Section, 'nodes'>> }}
 */
export function parsedDocument(ctx, path, text) {
  const parses = ctx.parses;
  if (parses === undefined) return parseDocument(text);
  const rows = (parses.kept.rows ??= readRows(ctx) ?? new Map());
  const sha = digest(text);
  const row = rows.get(path);
  const outline = row?.sha === sha ? outlineIn(row.outline) : null;
  if (outline !== null) return fromOutline(text, outline);
  const parsed = parseDocument(text);
  const made = { sha, outline: JSON.stringify(outlineOf(parsed)) };
  rows.set(path, made);
  parses.fresh.set(path, made);
  return parsed;
}

/**
 * Put the rows that the view of `ctx` made in the cache, each in place of the row of its path. It
 * does nothing on a context with no parse cache, with no such row, when the cache cannot be
 * written (`withCache`) or when the file is not the cache (`schemaOf`).
 * @param {StoreContext} ctx
 */
export function writeParses(ctx) {
  const fresh = ctx.parses?.fresh;
  if (fresh === undefined || fresh.size === 0) return;
  withCache(CACHE, ctx, (db) =>
    transaction(db, 'BEGIN IMMEDIATE', () => {
      const schema = schemaOf(CACHE, db);
      if (schema === 'foreign') return;
      if (schema === 'lower') resetSchema(CACHE, db);
      const put = db.prepare('INSERT OR REPLACE INTO documents (path, sha, outline) VALUES (?, ?, ?)');
      for (const [path, { sha, outline }] of fresh) put.run(path, sha, outline);
    }),
  );
  fresh.clear();
}
