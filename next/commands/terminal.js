/**
 * terminal.js — run a program on the operator's terminal (F-206 D2).
 *
 * `bl edit` runs the editor, and `bl shell` runs the shop's command line. Both
 * go through `runInTerminal`:
 *
 * 1. It runs `sh -c <line> <name> ...args` as a long child (`runLongChild`),
 *    with `bl`'s stdin, stdout and stderr. `name` is the line's `$0`, and
 *    `args` are its `"$@"`. A long child waits without blocking the event loop,
 *    so `bl`'s signal handlers run while the program is open.
 * 2. It sends `bl`'s tab title again (`reassertTabTitle`), because the program
 *    may have set a title of its own.
 * 3. It gives the program's exit status through `reportExit`, which says on
 *    stderr why a program that could not start, or that a signal killed,
 *    failed.
 *
 * A Ctrl+C or Ctrl+\ at the terminal reaches the whole process group: `bl`,
 * the `sh` and the program. The signal is meant for the program, so `bl`
 * ignores SIGINT, SIGQUIT and SIGTERM until the program exits
 * (`ignoreSignals`, as `bl view` does), and the `sh` runs `trap : INT QUIT`
 * first. A trap that runs a command, unlike an ignored signal, goes back to the
 * default action in the program, so the program still gets Ctrl+C.
 *
 * The run is not in the command history (`record: false`): the program is an
 * interactive program on the operator's terminal, as an agent session is
 * (`history.md`, "What is recorded"). A `bl` command that the program runs
 * records its own children.
 */

import { reportExit, runLongChild } from '../lib/child.js';
import { ignoreSignals } from '../lib/signal-exit.js';
import { reassertTabTitle } from './tab-title.js';

/**
 * Run the command line `line` through `sh -c` on the operator's terminal, and
 * give its exit status.
 * @param {string} line  the command line
 * @param {string} name  the line's `$0`, which names the program in a message
 * @param {readonly string[]} args  the line's `"$@"`
 * @param {string} cwd  the directory the program runs in
 * @returns {Promise<number>} the exit status, as `exitStatus` gives it
 */
export async function runInTerminal(line, name, args, cwd) {
  const release = ignoreSignals(['SIGINT', 'SIGQUIT', 'SIGTERM']);
  let result;
  try {
    result = await runLongChild('/bin/sh', ['-c', `trap : INT QUIT; ${line}`, name, ...args], {
      cwd,
      stdio: 'inherit',
      record: false,
    });
  } finally {
    release();
  }
  reassertTabTitle();
  return reportExit(name, result);
}
