/**
 * bash-scripts.js — run a directory of bash test scripts as node:test tests
 * (F-218 Design §2).
 *
 * `bashScripts(dir)` registers one test per `<dir>/*.sh`, named after the
 * script, and runs them all at the same time. A script passes when it exits 0.
 * A failing test prints the script's stdout and stderr. Each script's `bin/bl`
 * children inherit NODE_V8_COVERAGE, so the coverage of `node --test` counts
 * them, and the JUnit report names each script.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'fs';
import { basename, join } from 'path';
import { spawnToFiles } from './spawn-files.js';

/**
 * Register one test per `*.sh` file of `dir`, in a suite named after `dir`.
 * @param {string} dir
 */
export function bashScripts(dir) {
  const scripts = readdirSync(dir)
    .filter((name) => name.endsWith('.sh'))
    .sort();
  describe(basename(dir), { concurrency: true }, () => {
    for (const name of scripts) {
      test(name, async () => {
        const { status, signal, error, stdout, stderr } = await spawnToFiles('bash', [join(dir, name)]).closed;
        assert.ok(
          status === 0,
          `${name} ended with ${error?.message ?? (signal ? `signal ${signal}` : `exit ${status}`)}\n` +
            `── stdout\n${stdout}\n── stderr\n${stderr}`,
        );
      });
    }
  });
}
