/**
 * staging.js — the backlog's ignored scratch directory, `.bl/tmp/`.
 *
 * `atomic-write.js` stages each file there before its rename, the agent step
 * makes each session's prompt, schema and result directory there (F-141 D5),
 * and `ssh-signature.js` its signature files (F-155 D4). `.bl/` is in every
 * backlog's `.gitignore`, so nothing in it shows in `git status`. This module
 * holds only the path and `makeStagingDir`, so a module that needs the
 * directory does not import the atomic write, which only the store and the
 * merge driver may import.
 */

import { mkdirSync, mkdtempSync, readdirSync } from 'fs';
import { join } from 'path';

/** Staging directory under the backlog root. */
export const STAGING_DIR = join('.bl', 'tmp');

/**
 * The kinds of `.bl/tmp/` entry named after an item (F-206 D5): the agent
 * step's session directories and the codex events file (`agent`), and the
 * pre-push check's directories (`pre-push`).
 */
export const ITEM_STAGING_KINDS = /** @type {const} */ (['agent', 'pre-push']);

/**
 * The name an item's `.bl/tmp/` entries of one kind start with: `<kind>-<id>`.
 * A directory adds `-XXXXXX`, the codex events file `.events.jsonl`.
 * @param {typeof ITEM_STAGING_KINDS[number]} kind
 * @param {string} id  the item id, for example `S-1`
 * @returns {string}
 */
export const itemStagingName = (kind, id) => `${kind}-${id}`;

/**
 * The names of an item's entries in `<backlogDir>/.bl/tmp/`: those that start
 * with `itemStagingName(kind, id)` of a kind in `ITEM_STAGING_KINDS`, then `-`
 * or `.`. The separator keeps `S-1`'s entries apart from `S-12`'s. A missing
 * `.bl/tmp/` gives none.
 * @param {string} backlogDir
 * @param {string} id
 * @returns {string[]}
 */
export function itemStagingEntries(backlogDir, id) {
  let names;
  try {
    names = readdirSync(join(backlogDir, STAGING_DIR));
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') return [];
    throw err;
  }
  const stems = ITEM_STAGING_KINDS.map((kind) => itemStagingName(kind, id));
  return names.filter((name) => stems.some((stem) => name.startsWith(`${stem}-`) || name.startsWith(`${stem}.`)));
}

/**
 * Make a new directory `<backlogDir>/.bl/tmp/<prefix>XXXXXX`, and `.bl/tmp/`
 * first when it is not there. The caller removes the directory when it is
 * done with it.
 * @param {string} backlogDir
 * @param {string} prefix  the `mkdtemp` prefix, for example `agent-`
 * @returns {string} the new directory
 */
export function makeStagingDir(backlogDir, prefix) {
  const staging = join(backlogDir, STAGING_DIR);
  mkdirSync(staging, { recursive: true });
  return mkdtempSync(join(staging, prefix));
}
