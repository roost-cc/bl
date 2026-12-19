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
 *   A1), and its log from the same backlog state. The commit cache
 *   (`commit-cache.js`) keeps the commits between runs, so `git log` lists
 *   only the commits that the cache does not hold, with no path (S-2110), and
 *   one `git cat-file --batch` reads the `state.json` of each listed commit
 *   and each item's log. A legacy commit (one from before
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

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { checkValue } from '../config/check.js';
import { historyFiles } from '../lib/command-history.js';
import { git } from '../lib/child.js';
import { headOf, TRAILER } from './commit.js';
import { readCache, writeCache } from './commit-cache.js';
import { catFile, gitOutput } from './commit-view.js';
import { itemDirsOf } from './items.js';
import { faultsText, jsonFile, STATE, throwFaults } from './item-json.js';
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
 *   step?: string, status?: string, fault?: string }} Commit
 *   `at` in UTC ISO 8601, as the log's `at`; `items` the `Bl-Item` values;
 *   `flow` and `step` the `Bl-Flow` and `Bl-Step` values; `status` the status
 *   in the commit's `state.json` of the item; `fault`, inside `itemHistory`
 *   only, the error of that `state.json` when it is not JSON or has no valid status
 * @typedef {{ at: string, status: string }} TimelineEntry
 */

/**
 * The schema of a `state.json` in a commit: an object with a `status` as the
 * state schema defines it. Its other fields are not checked: an older commit
 * may hold them in an older shape. The commit cache keeps what this gives, so
 * a change here MUST raise `VERSION` in `commit-cache.js` (F-229, Decision 13).
 */
export const COMMITTED_STATE = Object.freeze({
  type: 'object',
  required: ['status'],
  properties: { status: { $ref: 'state.schema.json#/properties/status' } },
});

/**
 * Each trailer field of a commit entry, its trailer key (history.md, "Commit trailers"), and
 * `list` for a field that holds each value of the trailer. The commit cache keeps what this gives,
 * so a change here MUST raise `VERSION` in `commit-cache.js` (F-229, Decision 13).
 */
const TRAILERS = Object.freeze([
  { field: 'items', key: TRAILER.item, list: true },
  { field: 'flow', key: TRAILER.flow, list: false },
  { field: 'step', key: TRAILER.step, list: false },
]);

/** A commit's id as `%H` gives it: SHA-1 or SHA-256, in full, in lower case. */
export const COMMIT_ID = /^([0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * The schema of a commit entry as `logCommits` makes it: a `Commit` without its `status` and
 * `fault`. The commit cache checks each entry that it gives back against it (`commit-cache.js`).
 */
export const COMMIT_ENTRY = Object.freeze({
  type: 'object',
  required: ['sha', 'at', 'subject'],
  additionalProperties: false,
  properties: {
    sha: { type: 'string', pattern: COMMIT_ID.source },
    // `atOf`: UTC, to the second.
    at: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z$' },
    subject: { type: 'string' },
    ...Object.fromEntries(
      TRAILERS.map(({ field, list }) => [
        field,
        list ? { type: 'array', items: { type: 'string' } } : { type: 'string' },
      ]),
    ),
  },
});

/**
 * `git log -z`'s format. A NUL separates every field, and no field holds one:
 * git refuses a NUL in a commit message, and `-z` gives each path as it is,
 * not quoted, each ended by a NUL. Each commit starts with an empty field,
 * then its hash, its parents' hashes (separated by a space), committer time,
 * subject and trailer values; `-z` ends the
 * format with a NUL, and `--name-only` adds a newline and the paths. A path is
 * never empty, so the empty field marks the next commit. A trailer's values
 * are joined by a newline, which `unfold` keeps out of each value; without
 * `separator`, `valueonly` ends each value with a newline.
 */
const FIELDS = [
  '%H',
  '%P',
  '%cI',
  '%s',
  ...TRAILERS.map(({ key }) => `%(trailers:key=${key},valueonly,unfold,separator=%x0a)`),
];
const FORMAT = `--format=%x00${FIELDS.join('%x00')}`;

/**
 * The options of every `git log` of the history reader that fix how it prints a commit, whatever
 * the settings of the person who runs it (F-229 Decision 16): the subject in UTF-8, whatever
 * `i18n.logOutputEncoding` says; no signature (`log.showSignature`) or color (`color.ui`) in the
 * output; the files of a root commit (`log.showRoot`); and every path from the backlog's root
 * (`diff.relative`).
 */
const LOG_OPTIONS = ['--encoding=UTF-8', '--no-show-signature', '--no-color', '--root', '--no-relative'];

/**
 * The settings of every `git log` of the history reader that fix how it reads a trailer, each set
 * to git's own default (F-229 Decision 16), so that the same commit gives the same trailers with
 * every setting: `trailer.separators`; the comment character, whose lines are no trailers
 * (`core.commentChar`, which git reads after `core.commentString`); and the key of each trailer
 * that the reader reads, which `trailer.<key>.key` would rename. They go in the child's
 * environment (`GIT_CONFIG_COUNT`), after the settings that it holds, which git reads after
 * every configuration file. A setting of another trailer whose name or key begins with the key
 * of one of these trailers can still rename it: git has no way to unset it.
 */
const LOG_SETTINGS = Object.freeze([
  ['trailer.separators', ':'],
  ['core.commentChar', '#'],
  ...TRAILERS.map(({ key }) => [`trailer.${key}.key`, key]),
]);

/** The environment of a `git log` of the history reader: this process's, with `LOG_SETTINGS` after its own settings. */
function logEnv() {
  const first = Number(process.env.GIT_CONFIG_COUNT ?? 0);
  /** @type {NodeJS.ProcessEnv} */
  const env = { ...process.env, GIT_CONFIG_COUNT: String(first + LOG_SETTINGS.length) };
  LOG_SETTINGS.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${first + i}`] = key;
    env[`GIT_CONFIG_VALUE_${first + i}`] = value;
  });
  return env;
}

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
 * Each item's commits, oldest first, and its log, both from one backlog
 * state: the commit of a commit view (`commitView`), else the commit that
 * `HEAD` names now (F-151 D1). A commit that changes several of the items is
 * listed for each, with the status in each item's own `state.json`.
 *
 * The commits come from the commit cache (`commit-cache.js`) and from git:
 *
 * 1. The cache gives the commits that it holds, and `kept`, the commit that
 *    it holds every commit up to. In a shallow clone, or with a replace ref
 *    or a grafts file (`historyMayChange`), git can show other commits of a
 *    history with no new `HEAD`: the read then takes nothing from the cache
 *    and writes nothing to it.
 * 2. When `kept` is the commit that is read, no `git log` runs. When `kept`
 *    is in that commit's history (`git merge-base --is-ancestor`), one
 *    `git log` lists only the commits after it. When those commits hold a
 *    merge commit, a second `git log` lists every commit, and the cache is
 *    built again (F-229 Decision 14): after a merge, git's order of an item's
 *    commits can differ from the kept ones and the new ones put together, also
 *    within one second, where `statusTimeline` keeps that order. Else (an empty cache, a
 *    rewritten history, a cache that cannot be read or holds a damaged row of
 *    `items`, a cache that is ahead)
 *    one `git log` lists every commit, and the cache is emptied before it is
 *    filled.
 * 3. The listed commits go in the cache, each with the status of each item
 *    that it changes, or the fault of that item's `state.json`, for every
 *    item directory by its name and not only for `items`, so the cache holds
 *    every commit of every item up to `kept` whatever a run selects, also of
 *    an item that `kept` does not hold. When the commit that is read is in the
 *    history of `kept` (a second `git merge-base --is-ancestor`), the cache is
 *    ahead: another process kept a newer commit after this run took its
 *    commit view. The cache then stays as it is. It stays as it is too when
 *    git lacks an object of an item directory whose `state.json` it did not
 *    give (`lacksObjects`): that file may be there, and a later read reads it.
 *
 * `git log` gets no path (S-2110): it lists each commit with the files that
 * it changes, and `logCommits` keeps the commits of each item. git checks each
 * changed tree entry against each path that it is given, so with the items'
 * directories as paths its time grew with the square of their number.
 * `--no-renames` lists a file that a commit moves under both its names, as
 * the log with paths did for a file that left an item's directory.
 *
 * A `state.json` of a commit that is not JSON or has no valid status fails
 * the read only when it is the file of an item of `items`, from git or from
 * the cache alike: the fault of another item does not fail it.
 *
 * The cached commits of an item come first, in the order that they were put
 * in, then the listed ones: every `git log` lists its commits oldest first.
 *
 * The log is the item's `log.jsonl` in the commit that is read, checked as
 * `readJsonl` checks it, so a later write changes neither. So a merge that
 * brings in log entries from both sides gives all of them. An item that this
 * commit does not hold has no log. One `git cat-file --batch` reads the logs
 * and the `state.json` of each listed commit. A git child's failure is an
 * error that names it.
 * @param {StoreContext} ctx
 * @param {Item[]} items
 * @returns {Map<string, { log: Entry[], commits: Commit[] }>}  item id → its log and its commits
 */
export function itemHistory(ctx, items) {
  /** @type {Map<string, { log: Entry[], commits: Commit[] }>} */
  const history = new Map(items.map((item) => [item.id, { log: [], commits: [] }]));
  // The read of the cache checks its schema version also for no item: a higher one fails it (Decision 9).
  const cached = readCache(
    ctx,
    items.map(({ path }) => path),
  );
  // No item has no commit to find: no git child runs.
  if (items.length === 0) return history;
  const head = ctx.commit ?? headOf(ctx.backlogDir);
  // A history that can change with no new HEAD takes nothing from the cache and writes nothing to
  // it (Decision 15).
  const cache = cached !== null && !historyMayChange(ctx) ? cached : null;
  const was = cache?.kept ?? null;
  // A damaged row gives no commits: the cache is built again.
  const held = cache?.commits ?? null;
  const kept = held !== null && was !== null && (was === head || isAncestor(ctx, was, head)) ? was : null;
  const logged = kept === head ? null : logCommits(ctx, kept === null ? head : `${kept}..${head}`);
  // After a merge commit, git's order of an item's commits can differ from the order of the kept
  // commits and the listed ones, also within one second: the run reads every commit (Decision 14).
  const base = logged?.merged ? null : kept;
  const fresh = logged === null ? [] : base === kept ? logged.fresh : logCommits(ctx, head).fresh;
  const pairs = fresh.flatMap(({ commit, owners: found }) => found.map((owner) => ({ commit, owner })));
  const logs = items.map((item) => objectName({ sha: head }, item, LOG));
  const texts = catFile(ctx, [...pairs.map(({ commit, owner }) => objectName(commit, owner, STATE)), ...logs]);
  pairs.forEach(({ commit, owner }, i) => {
    if (texts[i] === null) return;
    const { faults, value } = jsonFile(texts[i], (state) => checkValue(COMMITTED_STATE, state));
    if (faults.length > 0) owner.fault = faultsText(objectName(commit, owner, STATE), faults);
    else owner.status = /** @type {{ status: string }} */ (value).status;
  });
  // Also when a damaged row gave no commits: an older read does not replace a newer cache.
  const ahead = kept === null && was !== null && was !== head && isAncestor(ctx, head, was);
  // A `state.json` that git did not give may be an object that the repository lacks now: the cache
  // does not keep it as no file, so a later read, with the object back, reads it again.
  const unread = pairs.filter((_, i) => texts[i] === null).map(({ commit, owner }) => `${commit.sha}:${owner.path}`);
  if (cache !== null && kept !== head && !ahead && !(unread.length > 0 && lacksObjects(ctx, [...new Set(unread)]))) {
    writeCache(ctx, was, base, head, fresh);
  }
  /** @type {Map<string, Commit[]>}  item directory → its listed commits */
  const listed = new Map(items.map(({ path }) => [path, []]));
  for (const { commit, owner } of pairs) {
    listed.get(owner.path)?.push({
      ...commit,
      ...(owner.status !== undefined && { status: owner.status }),
      ...(owner.fault !== undefined && { fault: owner.fault }),
    });
  }
  items.forEach((item, i) => {
    const entry = /** @type {{ log: Entry[], commits: Commit[] }} */ (history.get(item.id));
    const before = base === null ? [] : (held?.get(item.path) ?? []);
    entry.commits = [...before, .../** @type {Commit[]} */ (listed.get(item.path))];
    const bad = entry.commits.find((commit) => commit.fault !== undefined);
    if (bad !== undefined) throw new Error(bad.fault);
    const text = texts[pairs.length + i];
    if (text !== null) entry.log = jsonlEntries(logs[i], LOG, text);
  });
  return history;
}

/**
 * Whether git may later show another history of a commit with the same id, so that the commit
 * cache cannot stand for it (Decision 15), by one `git rev-parse`: a shallow clone, which
 * `git fetch --unshallow` deepens; a replace ref (`git replace`) or a grafts file
 * (`info/grafts`), which give a commit other parents while it exists, and its own when it goes.
 * @param {StoreContext} ctx
 */
function historyMayChange(ctx) {
  const replaced = `--glob=${process.env.GIT_REPLACE_REF_BASE ?? 'refs/replace/'}*`;
  const [shallow, grafts, ...replacements] = String(
    gitOutput(ctx, ['rev-parse', '--is-shallow-repository', '--git-path', 'info/grafts', replaced]),
  )
    .split('\n')
    .filter((line) => line !== '');
  return shallow === 'true' || replacements.length > 0 || existsSync(resolve(ctx.backlogDir, grafts));
}

/**
 * Whether the repository lacks an object of a tree of `trees` (`<commit>:<item directory>`), by
 * one `git rev-list --objects --missing=print`, which prints `?` and the id of each object that it
 * lacks. A tree that the commit does not hold is left out (`--ignore-missing`). `git log` read
 * each such tree to list the commit's files, so an object that it lacks is a file of it. A name
 * goes on stdin, a line each, or on the command line when it holds a line break.
 * @param {StoreContext} ctx
 * @param {string[]} trees
 */
function lacksObjects(ctx, trees) {
  const broken = trees.filter((name) => /[\n\r]/.test(name));
  const lines = trees.filter((name) => !broken.includes(name)).map((name) => `${name}\n`);
  const args = ['rev-list', '--objects', '--no-walk', '--no-object-names', '--ignore-missing', '--missing=print'];
  return String(gitOutput(ctx, [...args, ...broken, '--stdin'], lines.join('')))
    .split('\n')
    .some((line) => line.startsWith('?'));
}

/** Whether the commit `ancestor` is in the history of the commit `head`. A commit that git no longer has is not. */
const isAncestor = (/** @type {StoreContext} */ ctx, /** @type {string} */ ancestor, /** @type {string} */ head) =>
  git(ctx.backlogDir, ['merge-base', '--is-ancestor', ancestor, head]).status === 0;

/**
 * The commits of `range` that change a file of an item directory of `ctx`,
 * oldest first: one `git log` with no path. An item directory is one by its
 * name (`itemDirsOf`), so a directory that the end of `range` no longer holds,
 * such as one that a later commit deletes and a revert restores, keeps its
 * commits, as `git log` with its path gives them. Two directories for one id
 * are two item directories here, as `git log` with their paths read both. A
 * file under two item directories, such as a task's inside a story's, is a
 * change of each.
 * Each has the commit without a status, and `owners`, the directory of each
 * item that it changes. `merged` says whether `range` holds a merge commit, one
 * with two parents or more, whether or not it changes an item.
 * @param {StoreContext} ctx
 * @param {string} range  a commit, for its whole history, or `<commit>..<commit>`
 * @returns {{ fresh: import('./commit-cache.js').Fresh[], merged: boolean }}
 */
function logCommits(ctx, range) {
  const itemDirs = itemDirsOf(ctx);
  const fields = String(
    gitOutput(
      ctx,
      ['log', ...LOG_OPTIONS, '--reverse', '-z', '--name-only', '--no-renames', FORMAT, range, '--'],
      undefined,
      logEnv(),
    ),
  ).split('\0');
  /** @type {import('./commit-cache.js').Fresh[]} */
  const fresh = [];
  let merged = false;
  // `fields[i]` is the empty field that starts a commit (FORMAT).
  for (let i = 0; i + FIELDS.length < fields.length;) {
    const [sha, parents, time, subject, ...values] = fields.slice(i + 1, i + 1 + FIELDS.length);
    if (parents.includes(' ')) merged = true;
    i += 1 + FIELDS.length;
    // The first path comes after the newline that `--name-only` adds.
    const names = [];
    for (; i < fields.length && fields[i] !== ''; i += 1) {
      names.push(names.length === 0 ? fields[i].slice(1) : fields[i]);
    }
    /** @type {Commit} */
    const commit = { sha, at: atOf(new Date(time)), subject };
    TRAILERS.forEach(({ field, list }, k) => {
      if (values[k] !== '') commit[field] = list ? values[k].split('\n') : values[k];
    });
    const dirs = new Set(names.flatMap(itemDirs));
    if (dirs.size > 0) fresh.push({ commit, owners: [...dirs].map((path) => ({ path })) });
  }
  return { fresh, merged };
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

/** The object name of the item's file `file` in the commit: `<sha>:<path>/<file>`. */
const objectName = (
  /** @type {{ sha: string }} */ commit,
  /** @type {{ path: string }} */ item,
  /** @type {string} */ file,
) => `${commit.sha}:${item.path}/${file}`;
