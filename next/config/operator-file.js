/**
 * operator-file.js — a write to an operator file of a configuration kind
 * (F-157 D4): `bl allow` adds patterns to the operator's `permissions.yaml`.
 *
 * The edit goes through the `yaml` package's document API, so the file keeps
 * its other entries, its comments and its layout. The result is checked
 * before the write, and a file with a fault is not written.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { Document, isMap, parseDocument } from 'yaml';
import { checkValue, lineOf } from './check.js';
import { readYaml } from './files.js';
import { KINDS } from './kinds.js';
import { applyLayers } from './layers.js';

/**
 * Add each of `names` with `true` under `key` of the operator file of the
 * kind `kind` (`<operatorDir>/<kind.operator>`), and write the file. A
 * missing file is made. The file as written must hold to the kind's schema
 * as a layer of its own, so a `null` that removes a shop entry stays valid.
 * @param {string} operatorDir
 * @param {string} kind  the name of a kind with an operator file, for example `permissions`
 * @param {string} key  the top-level key, for example `allow`
 * @param {readonly string[]} names
 * @returns {string} the path of the file
 * @throws {Error} one line per fault of the file as it is or as it would be; nothing is written
 */
export function addOperatorEntries(operatorDir, kind, key, names) {
  const found = KINDS.find((k) => k.name === kind && k.operator !== undefined && !k.operator.endsWith('/'));
  if (found === undefined) throw new Error(`no configuration kind with an operator file: ${kind}`);
  const path = join(operatorDir, /** @type {string} */ (found.operator));
  const faultsOf = (/** @type {import('./files.js').Fault[]} */ faults) =>
    new Error(faults.map((fault) => lineOf({ ...fault, file: path })).join('\n'));
  const exists = existsSync(path);
  if (exists) {
    const read = readYaml(path);
    if ('faults' in read) throw faultsOf(read.faults);
  }
  const doc = exists ? parseDocument(readFileSync(path, 'utf8')) : new Document({});
  // `key:` with no entries is `null`, which removes the shop's set; adding to it would bring the set back.
  if (doc.has(key) && !isMap(doc.get(key, true))) {
    throw faultsOf([{ file: path, path: `/${key}`, rule: 'type', message: 'must be a mapping to add entries to' }]);
  }
  for (const name of names) doc.setIn([key, name], true);
  const faults = checkValue(found.schema, applyLayers([{ file: path, pointer: '', patch: doc.toJS() }]));
  if (faults.length > 0) throw faultsOf(faults);
  mkdirSync(operatorDir, { recursive: true });
  writeFileSync(path, doc.toString());
  return path;
}
