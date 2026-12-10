/**
 * F-218 review round 1: a bash suite under `node --test`
 * (`test/helpers/bash-scripts.js`) behaves as it did when run-parallel.sh ran
 * it. SIGTERM, SIGINT or SIGHUP to the suite's wrapper stops its scripts, and a
 * `node --test` inside a script runs its files, so a failing inner test fails
 * the script.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import { spawnSyncFiles } from '../../src/child-stdio.js';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { setTimeout as delay } from 'timers/promises';
import { mkTempDir } from '../helpers/tempdir.js';

const HELPERS = new URL('../helpers/', import.meta.url);
const WRAPPER = new URL('without-repo-env.sh', HELPERS).pathname;
const BASH_SCRIPTS = pathToFileURL(new URL('bash-scripts.js', HELPERS).pathname).href;

// The test's own NODE_TEST_CONTEXT would make the inner `node --test` a child runner.
const ENV = { ...process.env };
delete ENV.NODE_TEST_CONTEXT;

/** A suite directory with the given scripts and a scripts.test.mjs. */
function suite(t, scripts) {
  const dir = mkTempDir('bl-bash-scripts-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(scripts)) writeFileSync(join(dir, name), body);
  writeFileSync(
    join(dir, 'scripts.test.mjs'),
    `import { bashScripts } from '${BASH_SCRIPTS}';\nbashScripts(import.meta.dirname);\n`,
  );
  return dir;
}

/** @param {number} pid */
function alive(pid) {
  try {
    return readFileSync(`/proc/${pid}/stat`, 'utf8').split(')').pop().trim().split(' ')[0] !== 'Z';
  } catch {
    return false;
  }
}

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  test(`signal to the runner stops its scripts: ${signal}`, async (t) => {
    const dir = suite(t, { 'slow.sh': 'echo $$ > "$0.pid"\nsleep 30\n' });
    const pidFile = join(dir, 'slow.sh.pid');
    const runner = spawn('bash', [WRAPPER, 'node', '--test', join(dir, 'scripts.test.mjs')], {
      env: ENV,
      stdio: 'ignore',
      detached: true,
    });
    const closed = new Promise((resolve) => runner.on('close', resolve));
    while (!existsSync(pidFile) || !readFileSync(pidFile, 'utf8').trim()) await delay(50);
    const script = Number(readFileSync(pidFile, 'utf8'));
    await delay(300);
    process.kill(runner.pid, signal);
    await closed;
    for (let waited = 0; alive(script) && waited < 5000; waited += 100) await delay(100);
    const survived = alive(script);
    if (survived) process.kill(script, 'SIGKILL');
    assert.equal(survived, false, `the script still runs after ${signal} to the runner`);
  });
}

test('nested node --test failure fails the script', (t) => {
  const dir = suite(t, {
    'inner.mjs': "import { test } from 'node:test';\ntest('fails', () => { throw new Error('boom'); });\n",
    'nested.sh': 'node --test "$(dirname "$0")/inner.mjs"\n',
  });
  const result = spawnSyncFiles('node', ['--test', join(dir, 'scripts.test.mjs')], {
    env: ENV,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.notEqual(result.status, 0, `the outer run passed:\n${result.stdout}`);
  assert.match(result.stdout, /nested\.sh/);
});
