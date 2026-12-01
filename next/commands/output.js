/**
 * output.js — the one renderer of an op's records (F-138 D4).
 *
 * An op gives one record (a plain object) or a record set (an array or an
 * async iterable). With `--json`, `writeOutput` prints the structured form
 * (D-461) and reads no view: one record is one JSON document and a newline, a
 * record set is JSON Lines, each line written as the set gives it. Without
 * `--json`, a command with no entry in `views.yaml` prints the same structured
 * form (D-466); a command with a view renders it. A `template` view of an
 * async iterable prints each record as it arrives, with no pager (F-157 D6).
 * Before any of these, the op's search pattern keeps the records whose
 * printed line matches, in every form (`matching`, F-150 D6).
 */

import { once } from 'events';
import { page } from './pager.js';
import { colorScheme } from './style.js';
import { printedLine, renderTable } from './table.js';
import { markdownTable, renderTemplate } from './template.js';
import { viewEnvironment } from './view-cel.js';

/** @typedef {import('../config/load.js').Configuration} Configuration */
/** @typedef {import('./ops/index.js').Op} Op */

/** Whether an op's result is a stream: an async iterable that is not an array. */
const isStream = (result) => !Array.isArray(result) && typeof result?.[Symbol.asyncIterator] === 'function';

/** Whether an op's result is a record set: an array or an async iterable. */
const isRecordSet = (result) => Array.isArray(result) || isStream(result);

/**
 * The records of an op's result, one at a time: each record of a record set,
 * or the one record.
 * @param {unknown} result
 * @returns {AsyncGenerator<unknown>}
 */
export async function* recordsOf(result) {
  if (isRecordSet(result)) yield* /** @type {AsyncIterable<unknown>} */ (result);
  else yield result;
}

/** One record of the structured form: its JSON text and a newline. */
const jsonLine = (record) => `${JSON.stringify(record)}\n`;

/**
 * @typedef {(line: string) => Promise<string>} Bl  runs a `{{#bl}}` command
 *   line in this process and gives its Markdown form (`runInProcess`)
 */

/**
 * The search pattern of a run as a global RegExp, when the op names a
 * `pattern` argument and the run gave it a value (D-469), the empty string
 * too: it matches every line. `dispatch` calls it before the op runs, so an
 * invalid pattern is a usage error.
 * @param {Op} op
 * @param {Record<string, unknown>} args
 * @returns {RegExp|undefined}
 * @throws {SyntaxError} when the value is not a valid pattern
 */
export function matchOf(op, args) {
  const value = op.pattern === undefined ? undefined : args[op.pattern];
  return typeof value === 'string' ? new RegExp(value, 'g') : undefined;
}

/**
 * Render the records through the command's view (D6 to D8), and write the
 * text through the pager (`page`): a `columns` view as a table, shortened to
 * the terminal's width when stdout is a terminal, and styled by the color
 * scheme; a `template` or `records_template` view through `renderTemplate`
 * (D7).
 * @param {{ op: Op, args: Record<string, unknown>, view: Record<string, any>, result: unknown, config: Configuration, stdout: NodeJS.WritableStream, bl?: Bl }} options
 * @returns {Promise<number>}  the status of `page`
 */
async function renderView({ op, args, view, result, config, stdout, bl }) {
  const records = await Array.fromAsync(recordsOf(result));
  if (view.columns === undefined) return page(await renderTemplate(view, records, { config, bl }), stdout);
  const tty = /** @type {import('tty').WriteStream} */ (stdout);
  const width = tty.isTTY ? tty.columns : null;
  // The start check has found the scheme (D8).
  const styling = { scheme: colorScheme(config).scheme, stream: stdout, match: matchOf(op, args) };
  return page(renderTable(view, records, { env: viewEnvironment(op.schema), width, styling }), stdout);
}

/**
 * The entry of a command in `views.yaml`, with or without `--json`.
 * @param {string} command
 * @param {Configuration} config
 * @returns {Record<string, any>|undefined}
 */
export const commandView = (command, config) => config.file('views')?.[command];

/**
 * The view of a command, `undefined` with `--json` (which reads no view) or
 * when `views.yaml` has none.
 * @param {string} command
 * @param {Record<string, unknown>} args
 * @param {Configuration} config
 * @returns {Record<string, any>|undefined}
 */
const viewOf = (command, args, config) => (args.json ? undefined : commandView(command, config));

/**
 * The records of an op's result that the search pattern keeps (F-150 D6,
 * D-433): those whose printed line (`printedLine`) through the command's
 * `columns` view matches. With `--json` too, so every form of output keeps
 * the same records. With no pattern, the result as it is. `dispatch` has
 * checked that a run with a pattern has a `columns` view.
 * @param {OutputOptions} options
 * @returns {unknown}
 */
function matching({ command, op, args, result, config }) {
  const match = matchOf(op, args);
  if (match === undefined) return result;
  const view = /** @type {Record<string, any>} */ (commandView(command, config));
  const env = viewEnvironment(op.schema);
  return (async function* () {
    for await (const record of recordsOf(result)) {
      // `search` reads no `lastIndex`, so the global RegExp gives the same answer for each line.
      if (printedLine(view, record, env).search(match) >= 0) yield record;
    }
  })();
}

/**
 * @typedef {object} OutputOptions
 * @property {string} command  the command name, the key of its view
 * @property {Op} op
 * @property {Record<string, unknown>} args  the parsed arguments, with `json`
 * @property {unknown} result  what the op's `run` gave, awaited
 * @property {Configuration} config
 * @property {Bl} [bl]  runs the `{{#bl}}` lines of a template view
 */

/**
 * The Markdown form of an op's result, for a `{{#bl}}` lambda (D7, D-443): a
 * `columns` view as a Markdown table, a template view as `renderTemplate`
 * gives it, and with no view the structured form.
 * @param {OutputOptions} options
 * @returns {Promise<string>}
 */
export async function markdownForm(options) {
  const { command, op, args, config, bl } = options;
  const view = viewOf(command, args, config);
  const records = await Array.fromAsync(recordsOf(matching(options)));
  if (view === undefined) return records.map(jsonLine).join('');
  if (view.columns !== undefined) return markdownTable(view, records, { env: viewEnvironment(op.schema) });
  return renderTemplate(view, records, { config, bl });
}

/**
 * Print an op's result to `stdout`.
 * @param {OutputOptions & { stdout: NodeJS.WritableStream }} options
 * @returns {Promise<number>}  the command's exit status: 0, or that of a pager that failed
 */
export async function writeOutput(options) {
  const { command, op, args, config, stdout, bl } = options;
  const result = matching(options);
  const view = viewOf(command, args, config);
  if (view === undefined) return writeEach(recordsOf(result), stdout, async (record) => jsonLine(record));
  // A template view of a stream renders each record as it arrives, with no pager (F-157 D6).
  if (isStream(result) && view.template !== undefined) {
    return writeEach(result, stdout, async (record) => await renderTemplate(view, [record], { config, bl }));
  }
  return renderView({ op, args, view, result, config, stdout, bl });
}

/**
 * Write the text of each record to `stdout` as the records arrive.
 * @param {AsyncIterable<unknown>} records
 * @param {NodeJS.WritableStream} stdout
 * @param {(record: unknown) => Promise<string>} textOf
 * @returns {Promise<number>}  0
 */
async function writeEach(records, stdout, textOf) {
  for await (const record of records) {
    // Wait for a full stream to drain, so a long stream is not held in memory.
    if (!stdout.write(await textOf(record)) && (await drainOrClose(stdout)) === 'close') return 0;
  }
  return 0;
}

/**
 * Wait for `stream` to drain or close, and give the event that came first. A
 * closed stream never drains, so the output stops there. An `error` rejects.
 * @param {NodeJS.WritableStream} stream
 * @returns {Promise<'drain'|'close'>}
 */
async function drainOrClose(stream) {
  const stop = new AbortController();
  const wait = (event) => once(stream, event, { signal: stop.signal }).then(() => event);
  try {
    return await Promise.race([wait('drain'), wait('close')]);
  } finally {
    stop.abort();
  }
}
