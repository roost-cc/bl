/**
 * pty.js — a node script run under a pseudo-terminal, for the tests of an interactive session
 * (F-156 D3, D5): the session needs the process's terminal, which the test process may not have.
 */

import pty from 'node-pty';

/**
 * Run `node <args>` under a pseudo-terminal 200 columns wide, with the environment `env` and the
 * directory `cwd`. `until(text)` resolves once the terminal shows `text`; `ended()` gives the exit
 * code and the terminal's output.
 * @param {string[]} args
 * @param {{ env: Record<string, string|undefined>, cwd?: string }} options
 */
export function underPty(args, { env, cwd }) {
  const term = pty.spawn(process.execPath, args, { env, cwd, cols: 200 });
  let output = '';
  /** @type {Array<() => void>} */
  const checks = [];
  term.onData((data) => {
    output += data;
    for (const check of checks) check();
  });
  const exited = new Promise((resolve) => term.onExit(({ exitCode }) => resolve(exitCode)));
  return {
    term,
    until: (/** @type {string} */ text) =>
      new Promise((resolve) => {
        const check = () => output.includes(text) && resolve(undefined);
        checks.push(check);
        check();
      }),
    ended: async () => ({ code: /** @type {number} */ (await exited), output }),
  };
}
