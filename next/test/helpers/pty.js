/**
 * pty.js — a node script run under a pseudo-terminal, for the tests of an interactive session
 * (F-156 D3, D5): the session needs the process's terminal, which the test process may not have.
 */

import pty from 'node-pty';

/**
 * Run `node <args>` under a pseudo-terminal 200 columns wide, with the environment `env` and the
 * directory `cwd`. `until(text)` resolves once the terminal shows `text`, and rejects with the exit
 * code and the terminal's output when the child exits before that; `ended()` gives the exit code
 * and the terminal's output.
 * @param {string[]} args
 * @param {{ env: Record<string, string|undefined>, cwd?: string }} options
 */
export function underPty(args, { env, cwd }) {
  const term = pty.spawn(process.execPath, args, { env, cwd, cols: 200 });
  let output = '';
  /** @type {number|undefined} the exit code, once the child exited */
  let code;
  /** @type {Array<() => void>} */
  const checks = [];
  const checkAll = () => {
    for (const check of checks) check();
  };
  term.onData((data) => {
    output += data;
    checkAll();
  });
  // node-pty emits the exit after the terminal's last data.
  const exited = new Promise((resolve) =>
    term.onExit(({ exitCode }) => {
      code = exitCode;
      checkAll();
      resolve(exitCode);
    }),
  );
  return {
    term,
    until: (/** @type {string} */ text) =>
      new Promise((resolve, reject) => {
        const check = () => {
          if (output.includes(text)) resolve(undefined);
          else if (code !== undefined) {
            reject(new Error(`the child exited ${code} before it printed ${JSON.stringify(text)}:\n${output}`));
          }
        };
        checks.push(check);
        check();
      }),
    ended: async () => ({ code: /** @type {number} */ (await exited), output }),
  };
}
