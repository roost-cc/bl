/**
 * fail-session-removal.js — make the removal of a session directory fail, for the tests of a
 * removal that fails after the sessions ran (F-156): `fs.rmSync` throws for each recursive removal
 * of an `agent-` directory under `.bl/tmp/` (`prepareSession`), and does every other removal.
 */

import fs from 'fs';
import { syncBuiltinESMExports } from 'module';

/** The message of the error that the failing removal throws. */
export const REMOVAL_FAILURE = 'injected removal failure';

/**
 * Make each removal of a session directory throw, until the function that this gives runs.
 * @returns {() => void}  puts `fs.rmSync` back
 */
export function failSessionRemoval() {
  const rm = fs.rmSync;
  fs.rmSync = (path, options) => {
    if (options?.recursive && /\/\.bl\/tmp\/agent-[^/]+$/.test(String(path))) throw new Error(REMOVAL_FAILURE);
    return rm(path, options);
  };
  syncBuiltinESMExports();
  return () => {
    fs.rmSync = rm;
    syncBuiltinESMExports();
  };
}
