/**
 * bash-scripts.js — run a directory of bash test scripts as node:test tests
 * (F-218 Design §2).
 *
 * `bashScripts(dir)` registers one test per `<dir>/*.sh`, named after the
 * script, and runs them all at the same time. A script passes when it exits 0.
 * A failing test prints the script's stdout and stderr. Each script's `bin/bl`
 * children inherit NODE_V8_COVERAGE, so the coverage of `node --test` counts
 * them, and the JUnit report names each script.
 *
 * A script does not inherit NODE_TEST_CONTEXT, so a `node --test` inside it
 * runs its files and fails when they fail.
 *
 * A stop does what run-parallel.sh did for the old runner. Each script runs in
 * a process group of its own. `node --test` sends SIGTERM to this file for
 * SIGTERM and SIGINT, and a terminal sends this file SIGINT. On SIGTERM, SIGINT
 * or SIGHUP, this file sends SIGTERM to every script's group, sends SIGKILL to
 * what is left after GRACE_MS, and ends by the signal. `node --test` dies on
 * SIGHUP without passing it on: this file then has a new parent, and it stops
 * as for SIGHUP.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'fs';
import { constants } from 'os';
import { basename, join } from 'path';
import { setTimeout as delay } from 'timers/promises';
import { spawnToFiles } from './spawn-files.js';

const GRACE_MS = 3000;
const SIGNALS = /** @type {const} */ (['SIGTERM', 'SIGINT', 'SIGHUP']);

/** @type {Set<number>} the process groups of the scripts that still run */
const running = new Set();
let stopping = false;

/** @param {number} pid @param {NodeJS.Signals} signal */
function signalGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch {
    // The group has ended.
  }
}

/** @param {NodeJS.Signals} signal */
async function stop(signal) {
  if (stopping) return;
  stopping = true;
  for (const pid of running) signalGroup(pid, 'SIGTERM');
  for (let waited = 0; running.size && waited < GRACE_MS; waited += 100) await delay(100);
  for (const pid of running) signalGroup(pid, 'SIGKILL');
  process.exit(128 + constants.signals[signal]);
}

let watching = false;
function watchForStop() {
  if (watching) return;
  watching = true;
  for (const signal of SIGNALS) process.on(signal, () => stop(signal));
  const parent = process.ppid;
  setInterval(() => process.ppid !== parent && stop('SIGHUP'), 200).unref();
}

/**
 * Register one test per `*.sh` file of `dir`, in a suite named after `dir`.
 * @param {string} dir
 */
export function bashScripts(dir) {
  const scripts = readdirSync(dir)
    .filter((name) => name.endsWith('.sh'))
    .sort();
  watchForStop();
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  describe(basename(dir), { concurrency: true }, () => {
    for (const name of scripts) {
      test(name, async () => {
        const run = spawnToFiles('bash', [join(dir, name)], { env, detached: true });
        if (run.child.pid !== undefined) running.add(run.child.pid);
        const { status, signal, error, stdout, stderr } = await run.closed;
        running.delete(run.child.pid);
        assert.ok(
          status === 0,
          `${name} ended with ${error?.message ?? (signal ? `signal ${signal}` : `exit ${status}`)}\n` +
            `── stdout\n${stdout}\n── stderr\n${stderr}`,
        );
      });
    }
  });
}
