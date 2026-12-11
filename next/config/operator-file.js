/**
 * operator-file.js — a write to an operator file of a configuration kind
 * (F-157 D4): `bl allow` adds patterns to the operator's `permissions.yaml`.
 *
 * The edit goes through the `yaml` package's document API, so the file keeps
 * its other entries, its comments and its layout. The result is checked
 * before the write, and a file with a fault is not written. The read and the
 * write happen under a lock (`withFileLock`), so two `bl allow` processes
 * never change the file at the same time and both additions stay. The write
 * replaces the file in one step (`atomicWriteFile`), so a failed write keeps
 * the file as it was, and a file that another program (an editor) changed
 * after the read is read again, so its change stays. `bl-migrate` makes the
 * operator's `permissions.yaml` from today's `allowed-tools.local.json` with
 * `createOperatorFile` (F-146 D4).
 */

import { existsSync, mkdirSync, readFileSync } from 'fs';
import { basename, join } from 'path';
import { Document, isMap, parse, parseDocument } from 'yaml';
import { atomicWriteFile } from '../lib/atomic-write.js';
import { LOCK_DIR } from '../lib/lock.js';
import { withFileLock } from '../lib/lock-wait.js';
import { checkValue, lineOf } from './check.js';
import { readYaml } from './files.js';
import { KINDS } from './kinds.js';
import { applyLayers } from './layers.js';

/** How many times `addOperatorEntries` reads the file again when another caller changed it. */
const WRITE_ATTEMPTS = 5;

/**
 * Add each of `names` with `true` under `key` of the operator file of the
 * kind `kind` (`<operatorDir>/<kind.operator>`), and write the file. A
 * missing file is made. The file as written must hold to the kind's schema
 * as a layer of its own, so a `null` that removes a shop entry stays valid.
 *
 * The call holds the lock `<operatorDir>/.bl/lock/<file>.lock` from the read
 * to the write (`withFileLock`), so another bl process waits for it and then
 * reads the file with this call's names. The write stages the text under
 * `<operatorDir>/.bl/tmp/` and renames it over the file (`atomicWriteFile`,
 * which keeps a symlink a symlink). When a program that takes no lock changed
 * or made the file after this call read it, the call reads the file again
 * and adds its names to that, up to `WRITE_ATTEMPTS` times.
 * @param {string} operatorDir
 * @param {string} kind  the name of a kind with an operator file, for example `permissions`
 * @param {string} key  the top-level key, for example `allow`
 * @param {readonly string[]} names
 * @returns {Promise<string>} the path of the file
 * @throws {Error} one line per fault of the file as it is or as it would be, or the error of a
 *   failed write; the file keeps what it was
 */
export async function addOperatorEntries(operatorDir, kind, key, names) {
  const { file, path, faultsOf, check } = operatorFile(operatorDir, kind);
  const lock = join(operatorDir, LOCK_DIR, `${basename(path)}.lock`);
  return await withFileLock(lock, `the operator's ${file}`, () => {
    for (let attempt = 1; ; attempt += 1) {
      const before = existsSync(path) ? readFileSync(path, 'utf8') : null;
      if (before !== null) {
        const read = readYaml(path);
        if ('faults' in read) throw faultsOf(read.faults);
      }
      const doc = before !== null ? parseDocument(before) : new Document({});
      // `key:` with no entries is `null`, which removes the shop's set; adding to it would bring the set back.
      if (doc.has(key) && !isMap(doc.get(key, true))) {
        throw faultsOf([{ file: path, path: `/${key}`, rule: 'type', message: 'must be a mapping to add entries to' }]);
      }
      for (const name of names) doc.setIn([key, name], true);
      check(doc.toJS());
      try {
        // A missing file is made only if nobody made it meanwhile (`exclusive`); an existing one is
        // replaced only if it still holds `before` (`unchanged`).
        const guard = before === null ? { exclusive: true } : { unchanged: before };
        atomicWriteFile(operatorDir, path, doc.toString(), { preserve: true, ...guard });
        return path;
      } catch (e) {
        const code = /** @type {NodeJS.ErrnoException} */ (e).code;
        if ((code !== 'ECHANGED' && code !== 'EEXIST') || attempt === WRITE_ATTEMPTS) throw e;
      }
    }
  });
}

/**
 * Make the operator file of the kind `kind` with `text`, which must hold to
 * the kind's schema as a layer of its own. The file must not exist: a file
 * that exists, also one made meanwhile, stays as it is, and the call fails
 * with EEXIST (`atomicWriteFile`'s `exclusive`). It makes `operatorDir` when
 * it is missing.
 * @param {string} operatorDir
 * @param {string} kind  the name of a kind with an operator file, for example `permissions`
 * @param {string} text  YAML
 * @returns {string} the path of the file
 * @throws {Error} one line per fault of `text`, or the error of a failed write
 */
export function createOperatorFile(operatorDir, kind, text) {
  const { path, check } = operatorFile(operatorDir, kind);
  check(parse(text));
  mkdirSync(operatorDir, { recursive: true });
  atomicWriteFile(operatorDir, path, text, { exclusive: true });
  return path;
}

/**
 * The operator file of the kind `kind` in `operatorDir`: its name, its path, the error
 * of a list of faults, and `check`, which throws that error when a value does
 * not hold to the kind's schema as a layer of its own.
 * @param {string} operatorDir
 * @param {string} kind
 */
export function operatorFile(operatorDir, kind) {
  const found = KINDS.find((k) => k.name === kind && k.operator !== undefined && !k.operator.endsWith('/'));
  if (found === undefined) throw new Error(`no configuration kind with an operator file: ${kind}`);
  const path = join(operatorDir, /** @type {string} */ (found.operator));
  const faultsOf = (/** @type {import('./files.js').Fault[]} */ faults) =>
    new Error(faults.map((fault) => lineOf({ ...fault, file: path })).join('\n'));
  const check = (/** @type {unknown} */ value) => {
    const faults = checkValue(found.schema, applyLayers([{ file: path, pointer: '', patch: value }]));
    if (faults.length > 0) throw faultsOf(faults);
  };
  return { file: /** @type {string} */ (found.operator), path, faultsOf, check };
}
