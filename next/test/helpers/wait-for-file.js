/**
 * wait-for-file.js — hold a child process of a test until the test writes a file.
 *
 * The child blocks, so it waits also inside a synchronous call that the test paused. It waits at
 * most `WAIT_FOR_FILE_MS`: a test that fails before it writes the file then leaves no child behind.
 */

import { existsSync } from 'fs';
import { fileURLToPath } from 'url';

/** This module's path, for a child program that `require`s it. */
export const WAIT_FOR_FILE = fileURLToPath(import.meta.url);

/** How long a child waits for its file at most, in ms. */
export const WAIT_FOR_FILE_MS = 10_000;

/**
 * Block until `path` exists, checking every `pollMs`. Throw, with the path in the message, when
 * `WAIT_FOR_FILE_MS` passes first.
 * @param {string} path
 * @param {number} [pollMs]
 */
export function waitForFileSync(path, pollMs = 5) {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  for (let waited = 0; !existsSync(path); waited += pollMs) {
    if (waited >= WAIT_FOR_FILE_MS) throw new Error(`no ${path} after ${WAIT_FOR_FILE_MS} ms`);
    Atomics.wait(cell, 0, 0, pollMs);
  }
}
