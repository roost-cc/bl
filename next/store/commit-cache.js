/**
 * commit-cache.js — the commit cache: a copy of what git says about each
 * item's commits, kept between runs so that the history reader (`history.js`)
 * reads only the commits that are new (F-229, Decisions 4 to 9, 12 and 13).
 *
 * Git is the source of truth. The cache holds nothing that git does not say,
 * so a cache that cannot be used is discarded and built again from git, and
 * nothing is lost.
 *
 * - It is the SQLite file `.bl/commits.sqlite` in the backlog, through
 *   `node:sqlite`. `.bl/` is ignored by git, so each clone has its own.
 * - `kept` holds one row: the commit that the cache holds every commit up to.
 *   An empty cache has no row.
 * - `commits` holds each commit that changes a file of an item, in the order
 *   of `git log --reverse`: `entry` is the commit as the history reader gives
 *   it, without a status, as JSON.
 * - `item_commits` holds one row for each pair of an item directory and a
 *   commit that changes a file under it, with the status in the item's
 *   `state.json` of that commit, as JSON, or NULL when the commit holds none.
 *   When that `state.json` is not JSON or has no valid status, `fault` holds
 *   the error that a read of the item gives, as JSON, and `status` is NULL.
 *
 * The schema has a version, in SQLite's `user_version`, and the file is marked
 * as the cache by SQLite's `application_id`. Each transaction checks both
 * before it uses a table (`schemaOf`). A cache of a lower version, also a new
 * file, reads as empty, and the write empties it and gives it this schema. A
 * file that the cache did not make is not the cache, for example another
 * database that a link names: nothing changes it, and the read goes to git.
 * So is a `.bl` or a file that is a link, and a file with a second name (a hard
 * link): `withCache` does not open it. A cache of a higher version is from a
 * newer bl: it is not changed, and the read fails with a message that says how
 * to update bl. A file that SQLite cannot read as a database is removed and
 * built again.
 *
 * No call waits for the file (Decision 7): SQLite's wait for a locked
 * database is off. When another process holds the lock, a read gives `null`
 * and a write does nothing; the caller then reads git. Any other error of
 * SQLite, such as a read-only file or a full disk, and an error of the file
 * system, such as a `.bl` that this user cannot write, does the same: the
 * cache is optional, and a read-only command does not fail because of it.
 */

import { lstatSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { checkValue } from '../config/check.js';
// `history.js` imports this module too: its definitions are read only inside the functions here.
import { COMMIT_ENTRY, COMMIT_ID, COMMITTED_STATE } from './history.js';

/**
 * @typedef {import('./items.js').StoreContext} StoreContext
 * @typedef {import('./history.js').Commit} Commit
 * @typedef {{ commit: Commit, owners: Array<{ path: string, status?: string, fault?: string }> }} Fresh
 *   a commit without a status, and each item directory that it changes with
 *   the status in that item's `state.json`, or the fault of that file
 */

/** The cache's file, from the backlog's root. */
export const CACHE_FILE = join('.bl', 'commits.sqlite');

/**
 * The version of everything that the cache holds: `SCHEMA`, the fields of a
 * commit entry (`COMMIT_ENTRY` and `TRAILERS` in `history.js`), how git prints
 * them (`LOG_OPTIONS` and `LOG_SETTINGS` there) and how a status is
 * read (`COMMITTED_STATE` there). A change of any of them MUST raise it
 * (F-229, Decision 13): the rows that an older bl wrote are then discarded.
 */
export const VERSION = 5;

/**
 * SQLite's `application_id` of the cache (https://sqlite.org/pragma.html#pragma_application_id),
 * the text `blc1`: the mark of a file that the cache made. Versions 1 to `UNMARKED` had none.
 */
export const APPLICATION_ID = 0x626c6331;
const UNMARKED = 3;

/** `status` and `fault` hold JSON text, as `entry` does, so that a string that is not valid UTF-16 stays as it is. */
const SCHEMA = `
  CREATE TABLE kept (sha TEXT NOT NULL);
  CREATE TABLE commits (seq INTEGER PRIMARY KEY, entry TEXT NOT NULL);
  CREATE TABLE item_commits (
    path TEXT NOT NULL,
    seq INTEGER NOT NULL REFERENCES commits,
    status TEXT,
    fault TEXT,
    PRIMARY KEY (path, seq)
  ) WITHOUT ROWID;
`;

/**
 * Every table that a version of the cache has made, each before a table that it references, so
 * that `resetSchema` can drop them in this order. A later version keeps the name of each table
 * that it no longer makes here.
 */
const TABLES = Object.freeze(['item_commits', 'commits', 'kept']);

/** SQLite's primary result codes that the cache acts on (https://sqlite.org/rescode.html). */
const CORRUPT = 11;
const NOTADB = 26;

/** The primary result code of an error of `node:sqlite`, or `null` for any other error. */
const codeOf = (/** @type {any} */ error) => (error?.code === 'ERR_SQLITE_ERROR' ? error.errcode & 0xff : null);

/**
 * Run `body` in a transaction that `begin` starts, and commit it. An error,
 * also one of the commit, rolls it back and is thrown. When the rollback
 * fails too, the first error is thrown, and the close of `db` rolls back.
 * @template T
 * @param {DatabaseSync} db
 * @param {string} begin
 * @param {() => T} body
 * @returns {T}
 */
function transaction(db, begin, body) {
  db.exec(begin);
  try {
    const value = body();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    // SQLite has already rolled back after some errors (https://sqlite.org/lang_transaction.html).
    afterError(() => db.isTransaction && db.exec('ROLLBACK'));
    throw error;
  }
}

/**
 * Run `cleanup` after an error that the caller throws next: an error of `cleanup` is dropped, so
 * that it does not take the place of the first one, such as the error of a higher schema version
 * (Decision 9), which `withCache` would take for a cache that cannot be used.
 * @param {() => unknown} cleanup
 */
function afterError(cleanup) {
  try {
    cleanup();
  } catch {
    // The first error stands.
  }
}

/** The value of SQLite's pragma `name` in `db`, a number. */
const pragmaOf = (/** @type {DatabaseSync} */ db, /** @type {string} */ name) =>
  /** @type {Record<string, number>} */ (db.prepare(`PRAGMA ${name}`).get())[name];

/**
 * Open the cache of `ctx`, as it is: `schemaOf` checks it inside each transaction. `null` when
 * `.bl` or the file is a link, or the file has another name: such a file may be another's, and
 * neither a write nor the removal of a file that is not a database may change it.
 * @param {StoreContext} ctx
 * @returns {DatabaseSync | null}
 */
function openCache(ctx) {
  const file = join(ctx.backlogDir, CACHE_FILE);
  mkdirSync(dirname(file), { recursive: true });
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!lstatSync(dirname(file)).isDirectory() || (stat !== undefined && (!stat.isFile() || stat.nlink > 1))) {
    return null;
  }
  return new DatabaseSync(file);
}

/**
 * The state of the schema of `db`, read inside the transaction that uses it,
 * so that no other process changes it between the check and the use:
 * `current` for this version; `lower` for a lower version; `foreign` for a
 * file that the cache did not make, such as another database that a link
 * names: it is not the cache, and nothing changes it. The cache made a file
 * that has its `APPLICATION_ID`; a new file, with no table and no version;
 * and a file of a version up to `UNMARKED`, before the mark, that holds no
 * table but the cache's own (`TABLES`). A higher version is an error, and the
 * file stays as it is (Decision 9).
 * @param {DatabaseSync} db
 * @returns {'current' | 'lower' | 'foreign'}
 */
function schemaOf(db) {
  const version = pragmaOf(db, 'user_version');
  // SQLite's own tables, such as `sqlite_sequence`, start with `sqlite_` (https://sqlite.org/fileformat2.html).
  const names = db
    .prepare("SELECT tbl_name FROM sqlite_master WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\'")
    .all()
    .map(({ tbl_name }) => /** @type {string} */ (tbl_name));
  const ours =
    pragmaOf(db, 'application_id') === APPLICATION_ID ||
    (version === 0 && names.length === 0) ||
    (version >= 1 && version <= UNMARKED && names.every((name) => TABLES.includes(name)));
  if (!ours) return 'foreign';
  if (version > VERSION) {
    throw new Error(
      `${CACHE_FILE} has schema version ${version}, and this bl reads version ${VERSION}.\n` +
        'A newer bl wrote it. Update bl: run `npm run reinstall` in the bl checkout.',
    );
  }
  return version === VERSION ? 'current' : 'lower';
}

/**
 * Give the cache `db` of a lower version this schema, empty: drop each table of `TABLES`, make
 * `SCHEMA`, and set the version and the mark. Inside a write transaction.
 * @param {DatabaseSync} db
 */
function resetSchema(db) {
  for (const name of TABLES) db.exec(`DROP TABLE IF EXISTS ${name}`);
  db.exec(SCHEMA);
  db.exec(`PRAGMA user_version = ${VERSION}; PRAGMA application_id = ${APPLICATION_ID};`);
}

/**
 * Run `use` on the open cache of `ctx`, and close it. It gives `null` when
 * another process holds the file's lock, and for any other error of SQLite,
 * such as a file that is read-only, a full disk or a file that this user
 * cannot open, and for an error of the file system, such as a backlog where
 * this user cannot make `.bl`. It gives `null` for a file that `openCache` does
 * not open, which may be another's. A file that is not a database is removed, with
 * its journal, and `use` runs on a new one (Decisions 8 and 12). A cache of a higher
 * schema version is the one error that it throws (Decision 9).
 * @template T
 * @param {StoreContext} ctx
 * @param {(db: DatabaseSync) => T} use
 * @returns {T | null}
 */
function withCache(ctx, use) {
  const once = () => {
    const db = openCache(ctx);
    if (db === null) return null;
    let value;
    try {
      value = use(db);
    } catch (error) {
      afterError(() => db.close());
      throw error;
    }
    db.close();
    return value;
  };
  try {
    try {
      return once();
    } catch (error) {
      if (codeOf(error) !== NOTADB && codeOf(error) !== CORRUPT) throw error;
      const file = join(ctx.backlogDir, CACHE_FILE);
      rmSync(file, { force: true });
      rmSync(`${file}-journal`, { force: true });
      return once();
    }
  } catch (error) {
    // The cache is optional: a locked, read-only, full or unopenable file leaves the read to git, and
    // so does an error of the file system (a Node system error has `syscall`) in making `.bl` or in
    // removing a file that is not a database.
    if (codeOf(error) !== null || /** @type {any} */ (error)?.syscall !== undefined) return null;
    throw error;
  }
}

/** `text` as JSON, or `null` for none. */
const jsonOrNull = (/** @type {string | undefined} */ text) => (text === undefined ? null : JSON.stringify(text));

/**
 * The commit of the `kept` row, or `null` for an empty cache. A damaged `kept`, one with another
 * number of rows than one or with a text that is not a commit's id (`COMMIT_ID`), such as `HEAD`,
 * holds no commit either: it never reaches git, and the next write builds the cache again.
 */
const keptOf = (/** @type {DatabaseSync} */ db) => {
  const rows = db.prepare('SELECT sha FROM kept').all();
  const sha = rows.length === 1 ? rows[0].sha : null;
  return typeof sha === 'string' && COMMIT_ID.test(sha) ? sha : null;
};

/**
 * What the cache holds, as of one state of it: `kept`, the commit that it
 * holds every commit up to, or `null` when it is empty, and for each
 * directory of `paths` its commits, oldest first, each with its status when
 * the commit holds one, or with `fault`, the error of its `state.json`.
 * `commits` is `null` when a row of `paths` is damaged (`commitOf`): the
 * caller then reads every commit from git and builds the cache again. `null`
 * when the cache cannot be read (`withCache`) or the file is not the cache
 * (`schemaOf`).
 * @param {StoreContext} ctx
 * @param {string[]} paths  item directories, from the backlog's root
 * @returns {{ kept: string | null, commits: Map<string, Commit[]> | null } | null}
 */
export function readCache(ctx, paths) {
  return withCache(ctx, (db) =>
    transaction(db, 'BEGIN', () => {
      const schema = schemaOf(db);
      if (schema === 'foreign') return null;
      // A cache of a lower version is empty: the write gives it this schema.
      if (schema === 'lower') return { kept: null, commits: new Map(paths.map((path) => [path, []])) };
      // A row of `item_commits` with no row of `commits` gives an `entry` of NULL: a damaged row.
      const rows = db.prepare(
        'SELECT entry, status, fault FROM item_commits LEFT JOIN commits USING (seq) WHERE path = ? ORDER BY seq',
      );
      /** @type {Map<string, Commit[]>} */
      const commits = new Map();
      for (const path of paths) {
        const read = rows.all(path).map(({ entry, status, fault }) => commitOf(entry, status, fault));
        if (read.includes(null)) return { kept: keptOf(db), commits: null };
        commits.set(path, /** @type {Commit[]} */ (read));
      }
      return { kept: keptOf(db), commits };
    }),
  );
}

/**
 * The commit of a row of `item_commits` and its entry, or `null` for a damaged row. The history
 * reader defines each part (`history.js`), and each column is checked on its own: `entry` by
 * `COMMIT_ENTRY`, `status` by `COMMITTED_STATE`, and `fault`, the text of an error. A row has a
 * status or a fault, or neither, never both, and an entry.
 * @param {unknown} entry
 * @param {unknown} status
 * @param {unknown} fault
 * @returns {Commit | null}
 */
function commitOf(entry, status, fault) {
  /** Each column as JSON, or `undefined` when it does not parse. */
  const parsed = [entry, status, fault].map((text) => {
    try {
      return text === null ? null : JSON.parse(/** @type {string} */ (text));
    } catch {
      return undefined;
    }
  });
  const [commit, state, error] = parsed;
  if (parsed.includes(undefined) || (state !== null && error !== null)) return null;
  if (checkValue(COMMIT_ENTRY, commit).length > 0) return null;
  if (state !== null && checkValue(COMMITTED_STATE, { status: state }).length > 0) return null;
  if (error !== null && typeof error !== 'string') return null;
  return {
    ...commit,
    ...(state !== null && { status: state }),
    ...(error !== null && { fault: error }),
  };
}

/**
 * Put the commits `fresh` in the cache, after the ones it holds, and set
 * `kept` to `head`. `base` is the commit that `fresh` starts after: `null`
 * when `fresh` is every commit up to `head`, and the cache is then emptied
 * first. `was` is the `kept` that the caller read (`readCache`): when the
 * cache holds another one now, another process wrote it, and this write does
 * nothing and changes no schema. A cache of a lower version holds none for
 * this check, as `readCache` gives it. It does nothing either when the cache cannot be written (`withCache`)
 * or the file is not the cache (`schemaOf`).
 * @param {StoreContext} ctx
 * @param {string | null} was
 * @param {string | null} base
 * @param {string} head
 * @param {Fresh[]} fresh  oldest first
 */
export function writeCache(ctx, was, base, head, fresh) {
  withCache(ctx, (db) =>
    transaction(db, 'BEGIN IMMEDIATE', () => {
      const schema = schemaOf(db);
      if (schema === 'foreign') return;
      // `readCache` gives a cache of a lower version as empty: a `was` of another cache is stale.
      if ((schema === 'lower' ? null : keptOf(db)) !== was) return;
      if (schema === 'lower') resetSchema(db);
      if (base === null) db.exec('DELETE FROM item_commits; DELETE FROM commits;');
      db.exec('DELETE FROM kept');
      const commit = db.prepare('INSERT INTO commits (entry) VALUES (?)');
      const owner = db.prepare('INSERT INTO item_commits (path, seq, status, fault) VALUES (?, ?, ?, ?)');
      for (const { commit: entry, owners } of fresh) {
        const { lastInsertRowid: seq } = commit.run(JSON.stringify(entry));
        for (const { path, status, fault } of owners) owner.run(path, seq, jsonOrNull(status), jsonOrNull(fault));
      }
      db.prepare('INSERT INTO kept (sha) VALUES (?)').run(head);
    }),
  );
}
