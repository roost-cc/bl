/**
 * history.js — the history reader (F-151 D1, D2; history.md, "One history
 * reader", "Per-status timing").
 *
 * - `itemLogs(ctx, items)` gives each item's log, through `readJsonl`.
 * - `itemCommands(ctx, items)` gives each item's command end lines of the
 *   command history (F-175 D6), through `commandLines` and `readHistory`,
 *   which skips a line that is not JSON (D-806) and checks each other line.
 *   The records with a `kind` (F-225 D9) are left out, so
 *   `bl history --commands` gives what it gave before they existed.
 * - `itemHistory(ctx, items)` gives each item's commits, oldest first, with
 *   their trailers and the status in each commit's `state.json` (Decision
 *   A1), and its log from the same backlog state. It starts two git children
 *   for any number of items: one `git log` over the items' directories, and
 *   one `git cat-file --batch` for every pair of a commit and an item it
 *   changed and for each item's log. A legacy commit (one from before
 *   the trailers, D-618) has no trailer fields, and a commit whose tree holds
 *   no `state.json` for the item has no `status`. A `state.json` that a
 *   commit holds must have a `status` by the state schema (`COMMITTED_STATE`).
 * - `statusTimeline(log, commits)` merges the statuses of the log's state
 *   entries and of the commits in time order. The log holds no status change
 *   inside a flow (D-616); the commits do, so such a status is in it.
 *
 * The store never renames an item directory, so an item's commits are the
 * commits that change a file under its one directory (`Item.path`).
 */

import { checkValue } from '../config/check.js';
import { describeExit, git } from '../lib/child.js';
import { historyFiles } from '../lib/command-history.js';
import { TRAILER } from './commit.js';
import { jsonFile, STATE, throwFaults } from './item-json.js';
import { jsonlEntries, LOG, parseJsonl, readJsonl, STATE_EVENTS } from './jsonl.js';
import HISTORY_LINE_SCHEMA from './schemas/history-line.schema.json' with { type: 'json' };
import { atOf } from './write.js';

/**
 * @typedef {import('./items.js').StoreContext} StoreContext
 * @typedef {import('./items.js').Item} Item
 * @typedef {import('./jsonl.js').Entry} Entry
 * @typedef {import('../lib/command-history.js').HistoryLine} HistoryLine
 * @typedef {import('../lib/command-history.js').HistoryRecord} HistoryRecord
 * @typedef {{ sha: string, at: string, subject: string, items?: string[], flow?: string,
 *   step?: string, status?: string }} Commit
 *   `at` in UTC ISO 8601, as the log's `at`; `items` the `Bl-Item` values;
 *   `flow` and `step` the `Bl-Flow` and `Bl-Step` values; `status` the status
 *   in the commit's `state.json` of the item
 * @typedef {{ at: string, status: string }} TimelineEntry
 */

/**
 * The schema of a `state.json` in a commit: an object with a `status` as the
 * state schema defines it. Its other fields are not checked: an older commit
 * may hold them in an older shape.
 */
const COMMITTED_STATE = Object.freeze({
  type: 'object',
  required: ['status'],
  properties: { status: { $ref: 'state.schema.json#/properties/status' } },
});

/** Each trailer field of a commit entry and its trailer key (history.md, "Commit trailers"). */
const TRAILERS = Object.freeze([
  ['items', TRAILER.item],
  ['flow', TRAILER.flow],
  ['step', TRAILER.step],
]);

/**
 * `git log -z`'s format. A NUL separates every field, and no field holds one:
 * git refuses a NUL in a commit message, and `-z` gives each path as it is,
 * not quoted, each ended by a NUL. Each commit starts with an empty field,
 * then its hash, committer time, subject and trailer values; `-z` ends the
 * format with a NUL, and `--name-only` adds a newline and the paths. A path is
 * never empty, so the empty field marks the next commit. A trailer's values
 * are joined by a newline, which `unfold` keeps out of each value; without
 * `separator`, `valueonly` ends each value with a newline.
 */
const FIELDS = [
  '%H',
  '%cI',
  '%s',
  ...TRAILERS.map(([, key]) => `%(trailers:key=${key},valueonly,unfold,separator=%x0a)`),
];
const FORMAT = `--format=%x00${FIELDS.join('%x00')}`;

/**
 * Each item's log entries, in file order (`readJsonl`).
 * @param {StoreContext} ctx
 * @param {Item[]} items
 * @returns {Map<string, Entry[]>}  item id → its entries
 */
export const itemLogs = (ctx, items) => new Map(items.map((item) => [item.id, readJsonl(ctx, item, LOG)]));

/**
 * Every line of the command history of `backlogDir`: the day files in date
 * order (`historyFiles`), each file's lines in file order. A line that is
 * not JSON, such as a torn append and the line that joined it, is left out
 * (D-806): for each day file with such lines, one line on stderr names the
 * file and the count. Each other line is checked against
 * `schemas/history-line.schema.json`: by its `kind`, or as a command's end
 * line when it has none. A line that fails the check is an error that names
 * the file, the line and each fault. No history gives `[]`.
 * @param {string} backlogDir
 * @returns {Array<HistoryLine | HistoryRecord>}
 */
export function readHistory(backlogDir) {
  return historyFiles(backlogDir).flatMap(({ path, text }) => {
    const lines = parseJsonl(text);
    const parsed = lines.filter((line) => 'value' in line);
    warnSkipped(path, lines.length - parsed.length);
    throwFaults(
      path,
      parsed.flatMap(({ line, value }) => historyLineFaults(value).map((fault) => ({ ...fault, line }))),
    );
    return parsed.map(({ value }) => /** @type {HistoryLine | HistoryRecord} */ (value));
  });
}

/**
 * Say on stderr that a reader of the command history left out `skipped` lines
 * of the day file `path` because they are `why`: by default not JSON (D-806).
 * Zero says nothing. `readHistory` and `bl watch` say it the same way, and
 * `bl watch` also says it for lines that fail the schema (`historyLineFaults`).
 * @param {string} path
 * @param {number} skipped
 * @param {string} [why]
 */
export function warnSkipped(path, skipped, why = 'not JSON') {
  if (skipped === 0) return;
  const what = skipped === 1 ? 'line that is' : 'lines that are';
  process.stderr.write(`bl: ${path}: skipped ${skipped} ${what} ${why}\n`);
}

/**
 * The faults of one parsed line of the command history, by
 * `schemas/history-line.schema.json`: the check of `readHistory`. The
 * recorder makes the same check before it appends a line (`withRecorder`'s
 * `check`), so it writes no line that the reader rejects.
 * @param {unknown} value
 * @returns {import('../config/files.js').Fault[]}
 */
export const historyLineFaults = (value) => checkValue(HISTORY_LINE_SCHEMA, value);

/**
 * The command end lines of the history of `backlogDir`: the lines of
 * `readHistory` with no `kind`, in its order.
 * @param {string} backlogDir
 * @returns {HistoryLine[]}
 */
export const commandLines = (backlogDir) =>
  /** @type {HistoryLine[]} */ (readHistory(backlogDir).filter((line) => !('kind' in line)));

/**
 * Each item's lines of the command history (F-175 D6): the end lines of
 * `commandLines` whose `items` holds the item's id, sorted by `id` (start
 * order). Every item is a key, also one with no line.
 * @param {StoreContext} ctx
 * @param {Item[]} items
 * @returns {Map<string, HistoryLine[]>}  item id → its lines
 */
export function itemCommands(ctx, items) {
  const lines = commandLines(ctx.backlogDir).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return new Map(items.map(({ id }) => [id, lines.filter((line) => line.items?.includes(id))]));
}

/**
 * Each item's commits, oldest first, and its log, both from the one backlog
 * state that `git log` saw: one `git log` and one `git cat-file --batch` for
 * all the items (F-151 D1). A commit that changes several of the items is
 * listed for each, with the status in each item's own `state.json`. The log
 * is the item's `log.jsonl` in the newest commit that `git log` lists,
 * checked as `readJsonl` checks it, so a write after `git log` changes
 * neither. That commit may change only another item, or be a merge that
 * lists no path, but on the items' directories its tree is the tree that
 * `git log` started from: each commit that `git log` passes over before it
 * has the same tree there as its one followed parent. So a merge that brings
 * in log entries from both sides gives all of them. An item that this commit
 * does not hold has no log. Either child's failure is an error that names it.
 * @param {StoreContext} ctx
 * @param {Item[]} items
 * @returns {Map<string, { log: Entry[], commits: Commit[] }>}  item id → its log and its commits
 */
export function itemHistory(ctx, items) {
  /** @type {Map<string, { log: Entry[], commits: Commit[] }>} */
  const history = new Map(items.map((item) => [item.id, { log: [], commits: [] }]));
  // With no path, `git log` would list every commit of the backlog.
  if (items.length === 0) return history;
  const byPath = new Map(items.map((item) => [item.path, item]));
  const fields = String(
    gitOutput(ctx, ['log', '--reverse', '-z', '--name-only', FORMAT, '--', ...byPath.keys()]),
  ).split('\0');
  /** @type {Array<{ commit: Commit, item: Item }>} */
  const pairs = [];
  /** @type {{ sha: string } | null}  the newest commit that `git log` lists, a merge with no path too */
  let tip = null;
  // `fields[i]` is the empty field that starts a commit (FORMAT).
  for (let i = 0; i + FIELDS.length < fields.length;) {
    const [sha, time, subject, ...values] = fields.slice(i + 1, i + 1 + FIELDS.length);
    i += 1 + FIELDS.length;
    tip = { sha };
    // The first path comes after the newline that `--name-only` adds.
    const names = [];
    for (; i < fields.length && fields[i] !== ''; i += 1) {
      names.push(names.length === 0 ? fields[i].slice(1) : fields[i]);
    }
    /** @type {Commit} */
    const commit = { sha, at: atOf(new Date(time)), subject };
    TRAILERS.forEach(([field], k) => {
      if (values[k] !== '') commit[field] = field === 'items' ? values[k].split('\n') : values[k];
    });
    for (const item of owners(byPath, names)) {
      const own = { ...commit };
      history.get(item.id)?.commits.push(own);
      pairs.push({ commit: own, item });
    }
  }
  const newest = tip;
  const logs = newest === null ? [] : items.map((item) => ({ item, name: objectName(newest, item, LOG) }));
  const texts = catFile(ctx, [
    ...pairs.map(({ commit, item }) => objectName(commit, item, STATE)),
    ...logs.map(({ name }) => name),
  ]);
  pairs.forEach(({ commit, item }, i) => {
    if (texts[i] === null) return;
    const { faults, value } = jsonFile(texts[i], (state) => checkValue(COMMITTED_STATE, state));
    throwFaults(objectName(commit, item, STATE), faults);
    commit.status = /** @type {{ status: string }} */ (value).status;
  });
  logs.forEach(({ item, name }, i) => {
    const text = texts[pairs.length + i];
    const entry = /** @type {{ log: Entry[] }} */ (history.get(item.id));
    if (text !== null) entry.log = jsonlEntries(name, LOG, text);
  });
  return history;
}

/**
 * The text of each object of `names` (`<rev>:<path>`), in their order, or
 * `null` for one that is not there: one `git cat-file --batch -Z`. A NUL ends
 * each request and each reply line, because a path may hold a newline and
 * never holds a NUL.
 * @param {StoreContext} ctx
 * @param {string[]} names
 * @returns {Array<string | null>}
 */
function catFile(ctx, names) {
  const out = /** @type {Buffer} */ (
    gitOutput(ctx, ['cat-file', '--batch', '-Z'], names.map((name) => `${name}\0`).join(''))
  );
  // Each reply is `<oid> <type> <size>`, a NUL, `size` bytes and a NUL, or
  // `<object> missing` and a NUL (`git help cat-file`, `-Z`).
  let at = 0;
  return names.map(() => {
    const end = out.indexOf(0x00, at);
    const header = out.toString('utf8', at, end);
    at = end + 1;
    if (header.endsWith(' missing')) return null;
    const size = Number(header.split(' ')[2]);
    const text = out.toString('utf8', at, at + size);
    at += size + 1;
    return text;
  });
}

/**
 * An item's status timeline (F-151 D2): the state entries of its log that
 * have a `status`, and its commits that have one, in time order, each as
 * `{ at, status }`. An entry whose status is the same as the one before it is
 * dropped; every other status stays, also within one second.
 *
 * In a second with a commit that has a status, every such commit of that
 * second stays, in git's order, and the log entries of that second stay out.
 * In a second with no such commit, every log entry stays, in file order. A
 * commit's time is in whole seconds, and every store write commits its log
 * entry with the state it sets, at or after the entry's `at`. So the commits
 * of a second hold each state of that second in write order, and a log entry
 * in that second could put an older state after a newer one.
 * @param {Entry[]} log  the item's log entries, in file order
 * @param {Commit[]} commits  the item's commits, oldest first
 * @returns {TimelineEntry[]}
 */
export function statusTimeline(log, commits) {
  const secondOf = (/** @type {string} */ at) => Math.floor(Date.parse(at) / 1000);
  const states = commits.filter((commit) => commit.status !== undefined);
  const committed = new Set(states.map(({ at }) => secondOf(at)));
  // A stable sort by second keeps each second's commits in git's order and its log entries in file order.
  const entries = [
    ...log.filter(
      (entry) => STATE_EVENTS.includes(entry.event) && entry.status !== undefined && !committed.has(secondOf(entry.at)),
    ),
    ...states,
  ]
    .map(({ at, status }) => ({ at, status, second: secondOf(at) }))
    .sort((a, b) => a.second - b.second);
  return entries
    .filter((entry, i) => i === 0 || entry.status !== entries[i - 1].status)
    .map(({ at, status }) => ({ at, status }));
}

/**
 * The items of `byPath` whose directory holds one of the paths `names`.
 * @param {Map<string, Item>} byPath  item directory → item
 * @param {string[]} names  paths relative to the backlog's root
 * @returns {Set<Item>}
 */
function owners(byPath, names) {
  /** @type {Set<Item>} */
  const found = new Set();
  for (const name of names) {
    for (let slash = name.indexOf('/'); slash > 0; slash = name.indexOf('/', slash + 1)) {
      const item = byPath.get(name.slice(0, slash));
      if (item !== undefined) found.add(item);
    }
  }
  return found;
}

/** The object name of the item's file `file` in the commit: `<sha>:<path>/<file>`. */
const objectName = (/** @type {{ sha: string }} */ commit, /** @type {Item} */ item, /** @type {string} */ file) =>
  `${commit.sha}:${item.path}/${file}`;

/**
 * The stdout of `git …args` in the backlog, as text, or as a `Buffer` when
 * `input` is given as its stdin (a reply's size is in bytes). A child that
 * fails is an error that names `git <subcommand>`.
 * @param {StoreContext} ctx
 * @param {string[]} args
 * @param {string} [input]
 * @returns {string | Buffer}
 */
function gitOutput(ctx, args, input) {
  const what = `git ${args[0]}`;
  const opts = input === undefined ? {} : { input, stdio: ['pipe', 'pipe', 'pipe'], encoding: 'buffer' };
  const r = git(ctx.backlogDir, args, /** @type {import('../lib/child.js').ChildOptions} */ (opts));
  if (r.error || r.status !== 0) throw new Error(`${what}: ${describeExit(r, what)}`);
  return r.stdout;
}
