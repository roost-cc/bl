/**
 * log.js — the `log.jsonl` of each migrated item (F-146 Decision A8, S-2094;
 * migration.md, "Where today's frontmatter goes"; history.md, "References in
 * the log").
 *
 * From today's `transitions`:
 *
 * 1. The first transition (`by: new`) is the `created` entry, with its `at`
 *    and `by`.
 * 2. Each later transition is a `flow_end` entry with its `at`, `ended:
 *    stop`, `status: <to>` (`fixing` is `changes_requested`) and `commits:
 *    []`. Its `note` keeps the transition's `by`, `via`, `outcome` and `note`.
 * 3. A transition to `in_refinement` or `escalated` is no entry: the note of
 *    the next entry names each dropped status and its time. When no later
 *    transition follows, a `flow_end` at the last dropped transition's `at`,
 *    to the status the item takes (`state.js`), names them.
 *
 * An item with only `status:` (today's oldest stories) has a `created` entry
 * at `added`, and, when the status is not its type's `initial`, one
 * `flow_end` to it at `completed`, else at `added`. An item with neither (an
 * epic, a component or a theme) has an empty log: no date says when it was
 * made.
 *
 * Today's records go on the entries they belong to:
 *
 * - `found_by`, a story's `parent` story (which no containment slot takes),
 *   and a parent that gets no containment edge (`items.js`), in the `items`
 *   of `created`;
 * - `superseded_by` in the `items` of the entry to `superseded`;
 * - `commit` in the `commits` of the entry to `done`: a map of repo to SHA
 *   as it is, one SHA with the item's single repo;
 * - a task's `note` (from `bl task done --note`) in the note of the entry to
 *   `done`.
 *
 * A record with no such entry, and `approved`, `completed` and a task's
 * `done` when no entry has that status, go in the note of the last
 * `flow_end`. A `superseded_by` that names no one item (`S-9, S-11`), a
 * commit that is not a SHA, and one SHA of an item with no single repo go in
 * the note of the entry to `superseded` or `done`, else of the last
 * `flow_end`. A log with no `flow_end` gets one for them, to the status the
 * item takes, at the time of its last entry. A log with no entry at all
 * stops the migration, so no record is lost.
 */

import { appendLine, checkLogEntry } from '../store/jsonl.js';
import { dayStart } from './old-items.js';
import { newStatus } from './state.js';

/**
 * @typedef {Record<string, any>} Entry  one log entry
 */

/** Today's statuses that no new type has: they get no entry (Decision A8, item 4). */
export const DROPPED = Object.freeze(['in_refinement', 'escalated']);

/** The fields of a transition that its entry's note keeps, in this order (Decision A8, item 2). */
const NOTED = Object.freeze(['by', 'via', 'outcome', 'note']);

/** A full or short git SHA. */
const SHA = /^[0-9a-f]{7,40}$/;

/**
 * Today's date fields that record a status, and that status.
 * `done` is a task's date of `bl task done`.
 */
const DATED = Object.freeze({ approved: 'approved', completed: 'done', done: 'done' });

/**
 * A `flow_end` entry that ended with a stop (Decision A8, item 2).
 * @param {string} at
 * @param {string} status
 * @param {string} note
 * @returns {Entry}
 */
const flowEnd = (at, status, note) => ({
  at,
  event: 'flow_end',
  ended: 'stop',
  status,
  commits: [],
  ...(note === '' ? {} : { note }),
});

/**
 * The commits of today's `commit`: each `{ repo, sha }` of a map of repo to
 * SHA, or one SHA with `repo`; `null` when that is not possible.
 * @param {unknown} commit
 * @param {string|null} repo  the item's single repo
 * @returns {Array<{ repo: string, sha: string }>|null}
 */
function commitsOf(commit, repo) {
  const pairs = typeof commit === 'string' ? (repo === null ? [] : [[repo, commit]]) : Object.entries(commit ?? {});
  if (pairs.length === 0 || pairs.some(([, sha]) => typeof sha !== 'string' || !SHA.test(sha))) return null;
  return pairs.map(([r, sha]) => ({ repo: r, sha }));
}

/**
 * The log of one of today's items. Throws, naming the item, when an entry
 * fails the log-entry schema, when a reference that `created` takes names no
 * item, and when a record has no entry to go on (an item with no `created`).
 * @param {import('./old-items.js').OldItem} item
 * @param {{ initial: string, status: string, find: (text: string) => string|null, repo: string|null,
 *   detached?: Record<string, string> }} opts
 *   `initial` the initial status of its new type, `status` its status in
 *   `state.json` (`state.js`), `find` the new id of a reference, or null
 *   (`ids.js`), `repo` the item's single repo, or null, `detached` each slot
 *   → the new id of a parent that gets no containment edge, for the `items`
 *   of `created`
 * @returns {{ entries: Entry[] }}
 */
export function logOf(item, { initial, status, find, repo, detached = {} }) {
  const fm = item.frontmatter;
  /** @type {Entry[]} */
  const entries = [];
  if (Array.isArray(fm.transitions)) {
    const [first, ...later] = fm.transitions;
    entries.push({ at: first.at, event: 'created', by: first.by });
    /** @type {string[]} */
    let dropped = [];
    for (const t of later) {
      if (DROPPED.includes(t.to)) {
        dropped.push(`${t.to} (${t.at})`);
        continue;
      }
      const note = [
        ...(dropped.length > 0 ? [`dropped ${dropped.join(', ')}`] : []),
        ...NOTED.filter((key) => t[key] !== undefined).map((key) => `${key}: ${t[key]}`),
      ];
      entries.push(flowEnd(t.at, newStatus(t.to), note.join('; ')));
      dropped = [];
    }
    // A trailing dropped status: the entry that names it ends at the status the item takes (Decision A3).
    if (dropped.length > 0) entries.push(flowEnd(later.at(-1).at, status, `dropped ${dropped.join(', ')}`));
  } else if (fm.added !== undefined) {
    entries.push({ at: dayStart(fm.added, `${item.path}: added`), event: 'created', by: 'new' });
    if (fm.status !== undefined && fm.status !== initial) {
      const at = fm.completed ?? fm.added;
      const field = fm.completed === undefined ? 'added' : 'completed';
      entries.push(flowEnd(dayStart(at, `${item.path}: ${field}`), fm.status, ''));
    }
  }

  const ends = entries.filter((e) => e.event === 'flow_end');
  const endTo = (/** @type {string} */ to) => ends.findLast((e) => e.status === to);
  /**
   * Add `text` to the note of the entry to `to`, else of the last `flow_end`.
   * A log with no `flow_end` gets one to the item's status, at its last entry.
   */
  const note = (/** @type {string|null} */ to, /** @type {string} */ text) => {
    const entry = (to === null ? undefined : endTo(to)) ?? ends.at(-1);
    if (entry !== undefined) {
      entry.note = entry.note === undefined ? text : `${entry.note}; ${text}`;
      return;
    }
    const last = entries.at(-1);
    if (last === undefined) throw new Error(`${item.path}: ${text}: the log has no entry to note it on`);
    const end = flowEnd(last.at, status, text);
    entries.push(end);
    ends.push(end);
  };

  const roles = [
    ...['found_by', 'parent'].filter((role) => fm[role] !== undefined).map((role) => [role, find(fm[role])]),
    ...Object.entries(detached),
  ];
  for (const [role, id] of roles) {
    const created = entries.find((e) => e.event === 'created');
    if (created === undefined || id === null) {
      throw new Error(`${item.path}: ${role} '${fm[role] ?? id}' names no item, or the log has no created entry`);
    }
    created.items = { ...created.items, [role]: id };
  }
  if (fm.superseded_by !== undefined) {
    const entry = endTo('superseded');
    const id = find(fm.superseded_by);
    if (entry !== undefined && id !== null) entry.items = { superseded_by: id };
    else note('superseded', `superseded_by: ${fm.superseded_by}`);
  }
  if (fm.commit !== undefined) {
    const entry = endTo('done');
    const commits = commitsOf(fm.commit, repo);
    if (entry !== undefined && commits !== null) entry.commits = commits;
    else {
      const text =
        typeof fm.commit === 'string'
          ? fm.commit
          : Object.entries(fm.commit)
              .map(([r, sha]) => `${r} ${sha}`)
              .join(', ');
      note('done', `commit: ${text}`);
    }
  }
  for (const [field, to] of Object.entries(DATED)) {
    if (fm[field] !== undefined && !entries.some((e) => e.status === to)) note(null, `${field}: ${fm[field]}`);
  }
  if (fm.note !== undefined) note('done', `note: ${fm.note}`);

  for (const entry of entries) {
    const [fault] = checkLogEntry(entry);
    if (fault !== undefined) throw new Error(`${item.path}: log entry at ${entry.at}: ${fault.path} ${fault.message}`);
  }
  return { entries };
}

/**
 * The text of a JSON Lines file with `entries`, one line each.
 * @param {Entry[]} entries
 */
export const jsonlText = (entries) => entries.reduce(appendLine, '');
