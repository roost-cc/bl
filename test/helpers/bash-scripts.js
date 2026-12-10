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
 * every group that still has a process after GRACE_MS, and ends by the signal.
 * A group counts until its last process ends, not until its script ends, so a
 * child that ignores SIGTERM gets the SIGKILL. `node --test` dies on SIGHUP
 * without passing it on: this file then has a new parent, and it stops as for
 * SIGHUP. During a stop a test does not end, and if this file ends early (a
 * report write to the dead parent fails), it sends SIGKILL to every group first.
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

/** @type {Set<number>} the process groups of the scripts, until each group is empty */
const groups = new Set();
let stopping = false;

/**
 * Send `signal` to the group; signal 0 only checks it.
 * @param {number | undefined} pid @param {NodeJS.Signals | 0} signal
 * @returns {boolean} false when the group has no process
 */
function signalGroup(pid, signal) {
  try {
    process.kill(-Number(pid), signal);
    return true;
  } catch {
    return false;
  }
}

function killGroups() {
  for (const pid of groups) signalGroup(pid, 'SIGKILL');
}

/** @param {NodeJS.Signals} signal */
async function stop(signal) {
  if (stopping) return;
  stopping = true;
  for (const pid of groups) signalGroup(pid, 'SIGTERM');
  const live = () => [...groups].some((pid) => signalGroup(pid, 0));
  for (let waited = 0; live() && waited < GRACE_MS; waited += 100) await delay(100);
  killGroups();
  process.exit(128 + constants.signals[signal]);
}

let watching = false;
function watchForStop() {
  if (watching) return;
  watching = true;
  for (const signal of SIGNALS) process.on(signal, () => stop(signal));
  process.on('exit', () => stopping && killGroups());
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
        if (run.child.pid !== undefined) groups.add(run.child.pid);
        const { status, signal, error, stdout, stderr } = await run.closed;
        if (!signalGroup(run.child.pid, 0)) groups.delete(run.child.pid);
        // stop() ends this file; a test that ended now would report to a parent that may be gone.
        if (stopping) await new Promise(() => {});
        assert.ok(
          status === 0,
          `${name} ended with ${error?.message ?? (signal ? `signal ${signal}` : `exit ${status}`)}\n` +
            `── stdout\n${stdout}\n── stderr\n${stderr}`,
        );
      });
    }
  });
}
