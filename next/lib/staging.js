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

import { mkdirSync, mkdtempSync } from 'fs';
import { join } from 'path';

/** Staging directory under the backlog root. */
export const STAGING_DIR = join('.bl', 'tmp');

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
