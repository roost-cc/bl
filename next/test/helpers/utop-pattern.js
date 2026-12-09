/**
 * utop-pattern.js — the seed pattern `utop` for the in-process tests (F-194, Design, "The fixture
 * switch"): the one reader of the pattern for them. On first use, the real `next/bin/bl-init utop`
 * copies the pattern into a temp directory, once per test process; the tests read its files there,
 * never `next/seed/utop/` itself, so they cannot drift from the pattern.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSyncFiles } from '../../lib/child-stdio.js';
import { mkTempDir } from './tempdir.js';

const BL_INIT = fileURLToPath(new URL('../../bin/bl-init', import.meta.url));

/** @type {string|undefined} */
let dir;

/**
 * The directory that `bl-init utop` copied the pattern into, made on the first call.
 * @returns {string}
 */
export function utopDir() {
  if (dir === undefined) {
    const into = join(mkTempDir('bl-utop-'), 'backlog');
    // Captured output keeps bl-init's records and its warning about git out of the test output.
    const { status, stderr } = spawnSyncFiles(process.execPath, [BL_INIT, 'utop', into], {
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
    });
    if (status !== 0) throw new Error(`bl-init utop exited ${status}: ${stderr}`);
    dir = into;
  }
  return dir;
}

/**
 * The text of the file `path` of the pattern, relative to the backlog, for example
 * `config/flows/defined-steps.yaml`.
 * @param {string} path
 */
export const utopText = (path) => readFileSync(join(utopDir(), path), 'utf8');
