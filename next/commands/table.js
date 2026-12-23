/**
 * table.js — a record set through a `columns` view (F-138 D6; views.md
 * D-463, D-466 to D-468 and D-476; commands.md D-445).
 *
 * One header line, then one line per record, the columns joined by two
 * spaces. `justify` aligns the header and the cells. On a terminal narrower
 * than the table, the `truncate: true` columns are shortened, the widest
 * first, one character at a time, each shortened value ending with `…`. The
 * view's `footer` is one line after the table, for any number of records
 * but one.
 * Widths are terminal columns, from `string-width`. With a color scheme, each
 * body cell gets its column's and its row's style, and the matches of the
 * op's search pattern the `match` style, after truncation (D8).
 */

import stringWidth from 'string-width';
import { highlight, styleCell, styleFormats } from './style.js';
import { evaluate, recordsVars, recordVars } from './view-cel.js';

/** @typedef {import('@marcbachmann/cel-js').Environment} Environment */
/** @typedef {import('./style.js').ColorScheme} ColorScheme */

/**
 * @typedef {object} Column
 * @property {string} field  CEL over the record: the cell's value
 * @property {string} header
 * @property {'left'|'right'|'center'} justify
 * @property {boolean} truncate
 * @property {string} [indent]  CEL over the record: the cell's indent level
 * @property {string} [style]  CEL over the record: the cell's style name
 */

/** The columns between two cells. */
const GAP = '  ';
/** The end of a shortened value. */
const ELLIPSIS = '…';
/** The spaces of one indent level. */
const INDENT = '  ';

const isScalar = (v) => ['string', 'number', 'bigint', 'boolean'].includes(typeof v);

/** JSON text, with a CEL integer (`BigInt`) as its digits and a CEL map (`Map`) as an object. */
const json = (value) =>
  JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? Number(v) : v instanceof Map ? Object.fromEntries(v) : v));

/**
 * A value as a view prints it (views.md): a string as it is, a number or a
 * boolean as its JSON text, `null` (and a failed evaluation) as an empty
 * cell, a list of scalars as its items joined by `, `, and any other list or
 * object as compact JSON.
 * @param {unknown} value
 * @returns {string}
 */
export function formatValue(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (isScalar(value)) return json(value);
  if (Array.isArray(value) && value.every(isScalar)) return value.map(formatValue).join(', ');
  return json(value);
}

/** A line break that a terminal shows as a new line. The pager counts lines by it. */
export const LINE_BREAK = /\r\n|[\n\v\f\r\x85\p{Zl}\p{Zp}]/gu;

/**
 * `text` on one physical line: each line break as a space. Every header,
 * cell and footer of a table and of its Markdown form goes through it.
 * @param {string} text
 * @returns {string}
 */
export const oneLine = (text) => text.replace(LINE_BREAK, ' ');

/** The indent of a cell: two spaces per level; a level that is not a whole number ≥ 0 is none. */
function indentOf(level) {
  const n = typeof level === 'bigint' ? Number(level) : level;
  return Number.isInteger(n) && n > 0 ? INDENT.repeat(n) : '';
}

/** `text` cut to `width` columns, its last column `…`, when it is wider. */
function shorten(text, width) {
  if (stringWidth(text) <= width) return text;
  let out = '';
  for (const { segment } of new Intl.Segmenter().segment(text)) {
    if (stringWidth(out + segment) > width - 1) break;
    out += segment;
  }
  return out + ELLIPSIS;
}

/** `text` padded to `width` columns by `justify`. */
function pad(text, width, justify) {
  const extra = width - stringWidth(text);
  if (justify === 'right') return ' '.repeat(extra) + text;
  if (justify === 'center') return ' '.repeat(Math.floor(extra / 2)) + text + ' '.repeat(Math.ceil(extra / 2));
  return text + ' '.repeat(extra);
}

/**
 * The column widths, the `truncate: true` columns shortened until the table
 * fits in `width` or none of them is wider than one column (D-467).
 * @param {Column[]} columns
 * @param {string[][]} rows  the header row first
 * @param {number|null} width  the terminal's columns, or `null` off a terminal
 */
function columnWidths(columns, rows, width) {
  const widths = columns.map((_c, i) => Math.max(...rows.map((row) => stringWidth(row[i]))));
  if (width === null) return widths;
  const total = () => widths.reduce((a, b) => a + b, 0) + GAP.length * (widths.length - 1);
  while (total() > width) {
    let widest = -1;
    columns.forEach((column, i) => {
      if (column.truncate && widths[i] > 1 && (widest < 0 || widths[i] > widths[widest])) widest = i;
    });
    if (widest < 0) break;
    widths[widest] -= 1;
  }
  return widths;
}

/**
 * The cells of a record set through `columns`, one row per record: each cell
 * its indent and its value as text. The table and the Markdown form
 * (`template.js`) both lay them out.
 * @param {Column[]} columns
 * @param {unknown[]} records
 * @param {Environment} env  the view environment of the command's op
 * @returns {string[][]}
 */
export function tableCells(columns, records, env) {
  return records.map((record) => rowCells(columns, record, env));
}

/** The cells of one record through `columns`, as `tableCells` gives them. */
function rowCells(columns, record, env) {
  const vars = recordVars(record);
  return columns.map((column) => {
    const indent = column.indent === undefined ? '' : indentOf(evaluate(env, column.indent, vars));
    return oneLine(indent + formatValue(evaluate(env, column.field, vars)));
  });
}

/**
 * The printed line of a record through a `columns` view (F-150 D6): its row
 * as `renderTable` builds it, before truncation and padding and with no
 * style, the cells joined with the table's gap. The search pattern filters
 * the records over it (D-433).
 * @param {{ columns: Column[] }} view
 * @param {unknown} record
 * @param {Environment} env  the view environment of the command's op
 * @returns {string}
 */
export const printedLine = (view, record, env) => lineOf(rowCells(view.columns, record, env));

/** The printed line of a row's cells: joined with the table's gap, with no spaces at its end. */
function lineOf(cells) {
  return cells.join(GAP).trimEnd();
}

/**
 * The parts of each cell that the matches of `match` over the row's printed
 * line cover (F-150 D6), so the highlight marks what the filter matched. Each
 * part is `[start, end)` in the cell's text; a match across a gap gives a part
 * in each cell it reaches, and an empty match none.
 * @param {string[]} cells  one row's cells, as `rowCells` gives them
 * @param {RegExp} match  the op's search pattern, a global RegExp
 * @returns {Array<Array<[number, number]>>}
 */
function matchSpans(cells, match) {
  const matches = [...lineOf(cells).matchAll(match)].map((m) => [m.index, m.index + m[0].length]);
  let at = 0;
  return cells.map((cell) => {
    const start = at;
    at += cell.length + GAP.length;
    return matches.flatMap(([from, to]) => {
      const span = /** @type {[number, number]} */ ([
        Math.max(from, start) - start,
        Math.min(to, start + cell.length) - start,
      ]);
      return span[0] < span[1] ? [span] : [];
    });
  });
}

/**
 * The styles of a record set's cells (D8): for each record, each column's
 * formats from its `style`, and the row's from the view's `style`.
 * @param {{ columns: Column[], style?: string }} view
 * @param {unknown[]} records
 * @param {Environment} env
 * @param {ColorScheme} scheme
 * @returns {{ cells: (readonly string[])[], row: readonly string[] }[]}
 */
function recordStyles(view, records, env, scheme) {
  const formatsOf = (expr, vars) => (expr === undefined ? [] : styleFormats(scheme, evaluate(env, expr, vars)));
  return records.map((record) => {
    const vars = recordVars(record);
    return { cells: view.columns.map((column) => formatsOf(column.style, vars)), row: formatsOf(view.style, vars) };
  });
}

/**
 * @typedef {object} Styling  how the cells are styled (D8)
 * @property {ColorScheme} scheme  the active color scheme
 * @property {NodeJS.WritableStream} stream  the stream the table goes to
 * @property {RegExp} [match]  the op's search pattern, a global RegExp
 */

/**
 * The text of a record set through a `columns` view, each line ending with a
 * newline.
 * @param {{ columns: Column[], style?: string, footer?: string }} view
 * @param {unknown[]} records
 * @param {{ env: Environment, width: number|null, styling?: Styling }} options
 *   `env` is the view environment of the command's op; `width` the terminal's
 *   columns, or `null` off a terminal; with no `styling`, no cell is styled
 * @returns {string}
 */
export function renderTable(view, records, { env, width, styling }) {
  const { columns } = view;
  const rows = [columns.map((column) => oneLine(column.header)), ...tableCells(columns, records, env)];
  const widths = columnWidths(columns, rows, width);
  const styles = styling === undefined ? [] : recordStyles(view, records, env, styling.scheme);
  const match = styling?.match;
  const spans = match === undefined ? [] : rows.slice(1).map((cells) => matchSpans(cells, match));
  /** A body cell, shortened, then its matches highlighted, then styled; the header is plain. */
  const styled = (cell, r, i) => {
    const text = shorten(cell, widths[i]);
    const style = styles[r - 1];
    if (style === undefined) return text;
    const { scheme, stream } = /** @type {Styling} */ (styling);
    // A shortened cell keeps the start of its text, then `…`: a match is marked only in the kept start.
    const kept = text === cell ? text.length : text.length - ELLIPSIS.length;
    const marked = highlight(
      text,
      (spans[r - 1]?.[i] ?? []).flatMap(([from, to]) => (from < kept ? [[from, Math.min(to, kept)]] : [])),
      scheme,
      stream,
    );
    return styleCell(marked, style.cells[i], style.row, stream);
  };
  const lines = rows.map((row, r) =>
    row
      .map((cell, i) => pad(styled(cell, r, i), widths[i], columns[i].justify))
      .join(GAP)
      .trimEnd(),
  );
  if (view.footer !== undefined && records.length !== 1) {
    const footer = evaluate(env, view.footer, recordsVars(records));
    if (footer !== undefined) lines.push(oneLine(formatValue(footer)));
  }
  return lines.map((line) => `${line}\n`).join('');
}
