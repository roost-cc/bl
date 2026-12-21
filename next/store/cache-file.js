/**
 * cache-file.js — a cache of a backlog as one SQLite file in `.bl/`, through `node:sqlite`: what
 * the commit cache (`commit-cache.js`) and the parse cache (`parse-cache.js`) share (F-229,
 * Decisions 5 to 9 and 12).
 *
 * A cache holds nothing that its source does not say, so a cache that cannot be used is discarded
 * and built again. `.bl/` is ignored by git, so each clone has its own.
 *
 * The schema has a version, in SQLite's `user_version`, and the file is marked as its cache by
 * SQLite's `application_id`. Each transaction checks both before it uses a table (`schemaOf`). A
 * cache of a lower version, also a new file, reads as empty, and the write empties it and gives it
 * this schema (`resetSchema`). So does a cache of this version whose tables are not its schema. A
 * file that the cache did not make is not the cache, for example another database that a link
 * names: nothing changes it. So is a `.bl` or a file that is a link,
 * and a file with a second name (a hard link): `withCache` does not open it. A cache of a higher
 * version is from a newer bl: it is not changed. What the command then does is the cache's `newer`:
 * `fail`, the command fails with a message that says how to update bl (Decision 9); `leave`, the
 * command does not use the file and reads its source (S-2172, Decision 5). A file that SQLite
 * cannot read as a database is removed and built again.
 *
 * No call waits for the file (Decision 7): SQLite's wait for a locked database is off. When
 * another process holds the lock, `withCache` gives `null`; the caller then reads its source. Any
 * other error of SQLite, such as a read-only file or a full disk, and an error of the file system,
 * such as a `.bl` that this user cannot write, does the same: a cache is optional, and a read-only
 * command does not fail because of it.
 */

import { lstatSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * @typedef {import('./items.js').StoreContext} StoreContext
 * @typedef {object} CacheFile  one cache: its file and its schema
 * @property {string} file  the cache's file, from the backlog's root
 * @property {number} version  the version of everything that the cache holds
 * @property {number} applicationId  SQLite's `application_id` of the cache
 *   (https://sqlite.org/pragma.html#pragma_application_id): the mark of a file that the cache made
 * @property {number} unmarked  the highest version that had no mark; 0 when every version has it
 * @property {readonly string[]} tables  every table that a version of the cache has made, each
 *   before a table that it references, so that `resetSchema` can drop them in this order
 * @property {string} schema  the SQL that makes the tables of this version
 * @property {'fail' | 'leave'} newer  what a command does with a file of a higher version, which
 *   it never changes: `fail`, it fails with a message that says how to update bl; `leave`, it does
 *   not use the file
 */

/** SQLite's primary result codes that a cache acts on (https://sqlite.org/rescode.html). */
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
export function transaction(db, begin, body) {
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
 * when the cache's `newer` is `fail` (Decision 9), which `withCache` would take for a cache that
 * cannot be used.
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
 * Open the file of `cache` in the backlog of `ctx`, as it is: `schemaOf` checks it inside each
 * transaction. `null` when `.bl` or the file is a link, or the file has another name: such a file
 * may be another's, and neither a write nor the removal of a file that is not a database may
 * change it.
 * @param {CacheFile} cache
 * @param {StoreContext} ctx
 * @returns {DatabaseSync | null}
 */
function openCache(cache, ctx) {
  const file = join(ctx.backlogDir, cache.file);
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
 * `current` for this version; `lower` for a lower version, and for this version when the cache's
 * tables are not those of its `schema` (`tablesOf`), a damaged cache; `foreign` for a
 * file that is not this bl's cache, which nothing uses and nothing changes: a
 * file that the cache did not make, such as another database that a link
 * names, and a file of a higher version when the cache's `newer` is `leave`. The cache made a file
 * that has its `applicationId`. Of the files with no mark, it made a new file, with no table and
 * no version, and a file of a version up to `unmarked`, before the mark, that holds no table but
 * the cache's own (`tables`). A file with another mark is another application's. A higher version
 * is an error when the cache's `newer` is `fail`, and the file stays as it is (Decision 9).
 * @param {CacheFile} cache
 * @param {DatabaseSync} db
 * @returns {'current' | 'lower' | 'foreign'}
 */
export function schemaOf(cache, db) {
  const version = pragmaOf(db, 'user_version');
  // The table names come from the schema, which the SQLite of a newer bl may write in a form that
  // this SQLite cannot read. So they are read only when the mark and the version leave the owner
  // open; the pragmas read the file's header.
  const names = () =>
    db
      // SQLite's own tables, such as `sqlite_sequence`, start with `sqlite_` (https://sqlite.org/fileformat2.html).
      .prepare("SELECT tbl_name FROM sqlite_master WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\'")
      .all()
      .map(({ tbl_name }) => /** @type {string} */ (tbl_name));
  const mark = pragmaOf(db, 'application_id');
  // A file with the mark of another application is that application's, whatever its tables.
  const ours =
    mark === cache.applicationId ||
    (mark === 0 &&
      ((version === 0 && names().length === 0) ||
        (version >= 1 && version <= cache.unmarked && names().every((name) => cache.tables.includes(name)))));
  if (!ours) return 'foreign';
  if (version > cache.version) {
    if (cache.newer === 'leave') return 'foreign';
    throw new Error(
      `${cache.file} has schema version ${version}, and this bl reads version ${cache.version}.\n` +
        'A newer bl wrote it. Update bl: run `npm run reinstall` in the bl checkout.',
    );
  }
  return version === cache.version && tablesOf(cache, db) === schemaTables(cache) ? 'current' : 'lower';
}

/**
 * The entries of SQLite's schema (`sqlite_master`) of the tables of `cache` in `db`, their
 * indexes included, as one text: a damaged cache of this version, such as one with a table
 * dropped or a column renamed, gives another text than `schema`.
 * @param {CacheFile} cache
 * @param {DatabaseSync} db
 */
const tablesOf = (cache, db) =>
  JSON.stringify(
    db
      .prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name')
      .all()
      .filter(({ tbl_name }) => cache.tables.includes(/** @type {string} */ (tbl_name))),
  );

/** Each cache → `tablesOf` a new database that holds its `schema`. */
const SCHEMA_TABLES = new WeakMap();

/** `tablesOf` a new database that holds the `schema` of `cache`. */
function schemaTables(/** @type {CacheFile} */ cache) {
  if (!SCHEMA_TABLES.has(cache)) {
    const db = new DatabaseSync(':memory:');
    db.exec(cache.schema);
    SCHEMA_TABLES.set(cache, tablesOf(cache, db));
    db.close();
  }
  return SCHEMA_TABLES.get(cache);
}

/**
 * Give the cache `db` of a lower version this schema, empty: drop each table of `tables`, make
 * `schema`, and set the version and the mark. Inside a write transaction.
 * @param {CacheFile} cache
 * @param {DatabaseSync} db
 */
export function resetSchema(cache, db) {
  for (const name of cache.tables) db.exec(`DROP TABLE IF EXISTS ${name}`);
  db.exec(cache.schema);
  db.exec(`PRAGMA user_version = ${cache.version}; PRAGMA application_id = ${cache.applicationId};`);
}

/**
 * Run `use` on the open file of `cache` in the backlog of `ctx`, and close it. It gives `null` when
 * another process holds the file's lock, and for any other error of SQLite,
 * such as a file that is read-only, a full disk or a file that this user
 * cannot open, and for an error of the file system, such as a backlog where
 * this user cannot make `.bl`. It gives `null` for a file that `openCache` does
 * not open, which may be another's. A file that is not a database is removed, with
 * its journal, and `use` runs on a new one (Decisions 8 and 12). A cache of a higher
 * schema version whose `newer` is `fail` is the one error that it throws (Decision 9).
 * @template T
 * @param {CacheFile} cache
 * @param {StoreContext} ctx
 * @param {(db: DatabaseSync) => T} use
 * @returns {T | null}
 */
export function withCache(cache, ctx, use) {
  const once = () => {
    const db = openCache(cache, ctx);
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
      const file = join(ctx.backlogDir, cache.file);
      rmSync(file, { force: true });
      rmSync(`${file}-journal`, { force: true });
      return once();
    }
  } catch (error) {
    // The cache is optional: a locked, read-only, full or unopenable file leaves the read to the
    // source, and so does an error of the file system (a Node system error has `syscall`) in making
    // `.bl` or in removing a file that is not a database.
    if (codeOf(error) !== null || /** @type {any} */ (error)?.syscall !== undefined) return null;
    throw error;
  }
}
