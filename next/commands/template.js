/**
 * template.js — template views and the Markdown form of a `columns` view
 * (F-138 D7, Decision A6; views.md D-464; commands.md D-442, D-443).
 *
 *   - `template`: Mustache renders it once per record, with the record's
 *     fields as the view; each rendered record ends with a newline. The
 *     template's own newlines at its end give one; a value's newlines at
 *     the end stay (`item get --raw`, F-150).
 *   - `records_template`: Mustache renders it once, with `{ records }`.
 *   - Both views also get `records_json`, the records that the render gets, as JSON
 *     text, so a view can write a whole chart spec (F-174 D1).
 *   - `markdownTable`: a `columns` view as a Markdown table, for a `{{#bl}}`
 *     lambda: no truncation and no styles.
 *
 * The renderer is `renderAsync` (`config/template.js`), with the partials of
 * the configuration: `{{#bl}}` runs a command, which is async, so a template
 * with `bl` renders in two passes, as prompts do (F-141 D5).
 */

import { renderAsync } from '../config/template.js';
import { oneLine, tableCells } from './table.js';

/** @typedef {import('../config/load.js').Configuration} Configuration */
/** @typedef {import('./table.js').Column} Column */
/** @typedef {import('@marcbachmann/cel-js').Environment} Environment */

/**
 * @typedef {object} TemplateOptions
 * @property {Configuration} config  gives the partials
 * @property {(line: string) => Promise<string>} [bl]  runs a `{{#bl}}` command line and gives its Markdown form
 */

/**
 * The text of records through a `template` or a `records_template` view.
 * @param {{ template?: string, records_template?: string }} view
 * @param {unknown[]} records
 * @param {TemplateOptions} options
 * @returns {Promise<string>}
 */
export async function renderTemplate(view, records, { config, bl }) {
  const options = { partial: config.partial, bl };
  // With `bl`, every render reads one copy: a command that `bl` runs can change `records`.
  const snapshot = bl === undefined ? records : structuredClone(records);
  const records_json = JSON.stringify(snapshot);
  if (view.records_template !== undefined) {
    return renderAsync(view.records_template, { records: snapshot, records_json }, options);
  }
  // The template's line endings at its end (`\n` or `\r\n`) give one: the first, or `\n` when it has none.
  const [, template, ending = '\n'] = /** @type {RegExpMatchArray} */ (
    /** @type {string} */ (view.template).match(/^([^]*?)(\r?\n)?(?:\r?\n)*$/)
  );
  let out = '';
  for (const record of snapshot) {
    const text = await renderAsync(template, /** @type {any} */ ({ ...record, records_json }), options);
    out += text.endsWith('\n') ? text : `${text}${ending}`;
  }
  return out;
}

/** The alignment row's cell for each `justify`. */
const ALIGN = Object.freeze({ left: ':--', right: '--:', center: ':-:' });

/**
 * A cell's text that keeps the table one row per record: a line break as a
 * space, and `|` as `\|`. Each backslash before a `|` is doubled first, so
 * the `\` that escapes the `|` is not itself escaped.
 */
const markdownCell = (text) => oneLine(text).replace(/(\\*)\|/g, (_all, run) => `${run}${run}\\|`);

/** One Markdown table row. */
const markdownRow = (cells) => `| ${cells.map(markdownCell).join(' | ')} |\n`;

/**
 * A record set through a `columns` view as a Markdown table (D-443): the
 * headers, an alignment row from `justify` and one row per record.
 * @param {{ columns: Column[] }} view
 * @param {unknown[]} records
 * @param {{ env: Environment }} options  the view environment of the command's op
 * @returns {string}
 */
export function markdownTable({ columns }, records, { env }) {
  return [
    markdownRow(columns.map((column) => column.header)),
    `| ${columns.map((column) => ALIGN[column.justify]).join(' | ')} |\n`,
    ...tableCells(columns, records, env).map(markdownRow),
  ].join('');
}
