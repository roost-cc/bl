/**
 * fake-agent.js — a fake agent CLI on the `PATH`, for the adapter tests of
 * `next/` (F-154 D1). No test starts a real `claude`, `codex` or `local`.
 *
 * The fake is a node script named like the CLI. Each call appends one JSON
 * line to `calls.jsonl` in its directory: its arguments, environment, working
 * directory and stdin. Then it writes the result file and the stdout that the
 * test gives, and exits with the test's code.
 */

import { existsSync, readFileSync, writeFileSync } from 'fs';
import { delimiter, join } from 'path';
import { mkTempDir } from './tempdir.js';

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
 * @param {{ stdout?: string, exit?: number, writeResult?: { path: string, value: unknown } }} [behaviour]
 *   `writeResult` makes each call write the JSON of `value` to `path`
 * @returns {{ dir: string, program: string, calls: () => FakeCall[] }}
 */
export function fakeAgent(name, { stdout = '', exit = 0, writeResult } = {}) {
  const dir = mkTempDir(`bl-fake-${name}-`);
  const program = join(dir, name);
  const record = join(dir, 'calls.jsonl');
  const config = { record, stdout, exit, writeResult };
  writeFileSync(
    program,
    [
      `#!${process.execPath}`,
      "const fs = require('fs');",
      `const c = ${JSON.stringify(config)};`,
      "const stdin = process.stdin.isTTY ? '' : fs.readFileSync(0, 'utf8');",
      'const call = { argv: process.argv.slice(2), env: process.env, cwd: process.cwd(), stdin, tty: !!process.stdout.isTTY };',
      "fs.appendFileSync(c.record, JSON.stringify(call) + '\\n');",
      'if (c.writeResult) fs.writeFileSync(c.writeResult.path, JSON.stringify(c.writeResult.value));',
      'process.stdout.write(c.stdout);',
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
