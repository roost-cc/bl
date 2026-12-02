/**
 * history.js — the history reader (F-151 D1, D2; history.md, "One history
 * reader", "Per-status timing").
 *
 * - `itemLogs(ctx, items)` gives each item's log, through `readJsonl`.
 * - `itemCommits(ctx, items)` gives each item's commits, oldest first, with
 *   their trailers and the status in each commit's `state.json` (Decision
 *   A1). It starts two git children for any number of items: one `git log`
 *   over the items' directories, and one `git cat-file --batch` for every
 *   pair of a commit and an item it changed. A legacy commit (one from before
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
import { jsonFile, STATE, throwFaults } from './item-json.js';
import { LOG, readJsonl, STATE_EVENTS } from './jsonl.js';
import { atOf } from './write.js';

/**
 * @typedef {import('./items.js').StoreContext} StoreContext
 * @typedef {import('./items.js').Item} Item
 * @typedef {import('./jsonl.js').Entry} Entry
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
  ['items', 'Bl-Item'],
  ['flow', 'Bl-Flow'],
  ['step', 'Bl-Step'],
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
 * Each item's commits, oldest first: one `git log` and one
 * `git cat-file --batch` for all the items (F-151 D1). A commit that changes
 * several of the items is listed for each, with the status in each item's
 * own `state.json`. Either child's failure is an error that names it.
 * @param {StoreContext} ctx
 * @param {Item[]} items
 * @returns {Map<string, Commit[]>}  item id → its commits
 */
export function itemCommits(ctx, items) {
  /** @type {Map<string, Commit[]>} */
  const commits = new Map(items.map((item) => [item.id, []]));
  // With no path, `git log` would list every commit of the backlog.
  if (items.length === 0) return commits;
  const byPath = new Map(items.map((item) => [item.path, item]));
  const fields = String(
    gitOutput(ctx, ['log', '--reverse', '-z', '--name-only', FORMAT, '--', ...byPath.keys()]),
  ).split('\0');
  /** @type {Array<{ commit: Commit, item: Item }>} */
  const pairs = [];
  // `fields[i]` is the empty field that starts a commit (FORMAT).
  for (let i = 0; i + FIELDS.length < fields.length;) {
    const [sha, time, subject, ...values] = fields.slice(i + 1, i + 1 + FIELDS.length);
    i += 1 + FIELDS.length;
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
      commits.get(item.id)?.push(own);
      pairs.push({ commit: own, item });
    }
  }
  const input = pairs.map(({ commit, item }) => `${objectName(commit, item)}\n`).join('');
  const out = /** @type {Buffer} */ (gitOutput(ctx, ['cat-file', '--batch'], input));
  // Each reply is `<oid> <type> <size>`, a newline, `size` bytes and a
  // newline, or `<object> missing` and a newline (`git help cat-file`).
  let at = 0;
  for (const { commit, item } of pairs) {
    const end = out.indexOf(0x0a, at);
    const header = out.toString('utf8', at, end);
    at = end + 1;
    if (header.endsWith(' missing')) continue;
    const size = Number(header.split(' ')[2]);
    const { faults, value } = jsonFile(out.toString('utf8', at, at + size), (state) =>
      checkValue(COMMITTED_STATE, state),
    );
    throwFaults(objectName(commit, item), faults);
    at += size + 1;
    commit.status = /** @type {{ status: string }} */ (value).status;
  }
  return commits;
}

/**
 * An item's status timeline (F-151 D2): the state entries of its log that
 * have a `status`, and its commits that have one, in time order, each as
 * `{ at, status }`. Each second keeps one entry, the status of its latest
 * write, and an entry whose status is the same as the one before it is
 * dropped.
 *
 * The latest write of a second is its last commit, in git's order, or, in a
 * second with no commit, its last log entry, in file order. A commit's time
 * is in whole seconds, and every store write commits its log entry with the
 * state it sets, at or after the entry's `at`. So a second's last commit
 * holds the newest state of that second, and a log entry written after it
 * is committed, with its status, in a later second.
 * @param {Entry[]} log  the item's log entries, in file order
 * @param {Commit[]} commits  the item's commits, oldest first
 * @returns {TimelineEntry[]}
 */
export function statusTimeline(log, commits) {
  // A stable sort by second keeps the log entries of a second before its commits.
  const entries = [
    ...log.filter((entry) => STATE_EVENTS.includes(entry.event) && entry.status !== undefined),
    ...commits.filter((commit) => commit.status !== undefined),
  ]
    .map(({ at, status }) => ({ at, status, second: Math.floor(Date.parse(at) / 1000) }))
    .sort((a, b) => a.second - b.second);
  const latest = entries.filter((entry, i) => entry.second !== entries[i + 1]?.second);
  return latest
    .filter((entry, i) => i === 0 || entry.status !== latest[i - 1].status)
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

/** The object name of the item's `state.json` in the commit: `<sha>:<path>/state.json`. */
const objectName = (/** @type {Commit} */ commit, /** @type {Item} */ item) => `${commit.sha}:${item.path}/${STATE}`;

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
