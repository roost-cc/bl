/**
 * fake-agent.js — a fake agent CLI on the `PATH`, for the adapter tests of
 * `next/`. No test starts a real `claude`, `codex` or `local`.
 *
 * The fake is a node script named like the CLI. Each call appends one JSON
 * line to `calls.jsonl` in its directory: its arguments, environment, working
 * directory and stdin. Then it writes the stdout that the test gives; with
 * `waitFor`, it waits until that file exists and writes more stdout. Last, it
 * writes the result file, and exits with the test's code.
 */

import { existsSync, readFileSync, writeFileSync } from 'fs';
import { delimiter, join } from 'path';
import { fileURLToPath } from 'url';
import { mkTempDir } from './tempdir.js';

/** The module whose `waitForFileSync` the fake holds a `waitFor` with. */
const WAIT_FOR_FILE = fileURLToPath(new URL('./wait-for-file.js', import.meta.url));

/**
 * @typedef {object} FakeCall  one call of a fake agent
 * @property {string[]} argv  the arguments
 * @property {Record<string, string>} env
 * @property {string} cwd
 * @property {string} stdin  `''` when stdin is a terminal
 * @property {boolean} tty  whether stdout is a terminal
 */

/**
 * A temp dir with an executable `name` that records each call.
 * @param {string} name  the program's name, for example `claude`
 * @param {{ stdout?: string, exit?: number, writeResult?: { path: string, value: unknown },
 *   waitFor?: { path: string, stdout: string } }} [behaviour]  `writeResult` makes each call
 *   write the JSON of `value` to `path`; `waitFor` makes it wait for the file `path` after its
 *   first stdout (`waitForFileSync`, with its time limit), and then write `waitFor.stdout`
 * @returns {{ dir: string, program: string, calls: () => FakeCall[] }}
 */
export function fakeAgent(name, { stdout = '', exit = 0, writeResult, waitFor } = {}) {
  const dir = mkTempDir(`bl-fake-${name}-`);
  const program = join(dir, name);
  const record = join(dir, 'calls.jsonl');
  const config = { record, stdout, exit, writeResult, waitFor };
  writeFileSync(
    program,
    [
      `#!${process.execPath}`,
      "const fs = require('fs');",
      `const c = ${JSON.stringify(config)};`,
      "const stdin = process.stdin.isTTY ? '' : fs.readFileSync(0, 'utf8');",
      'const call = { argv: process.argv.slice(2), env: process.env, cwd: process.cwd(), stdin, tty: !!process.stdout.isTTY };',
      "fs.appendFileSync(c.record, JSON.stringify(call) + '\\n');",
      'fs.writeSync(1, c.stdout);',
      'if (c.waitFor) {',
      `  require(${JSON.stringify(WAIT_FOR_FILE)}).waitForFileSync(c.waitFor.path, 20);`,
      '  fs.writeSync(1, c.waitFor.stdout);',
      '}',
      'if (c.writeResult) fs.writeFileSync(c.writeResult.path, JSON.stringify(c.writeResult.value));',
      'process.exitCode = c.exit;',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  return {
    dir,
    program,
    calls: () =>
      existsSync(record)
        ? readFileSync(record, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [],
  };
}

/**
 * A `PATH` with a fake agent of each name first, then the test's own `PATH`.
 * @param {...string} names
 * @returns {string}
 */
export function fakeAgentPath(...names) {
  return [...names.map((name) => fakeAgent(name).dir), process.env.PATH ?? ''].join(delimiter);
}
