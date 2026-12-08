/**
 * terminal.js — run a program on the operator's terminal (F-206 D2).
 *
 * `bl edit` runs the editor, and `bl shell` runs the shop's command line. Both
 * go through `runInTerminal`:
 *
 * 1. It runs `bash -c <line> <name> ...args` as a long child (`runLongChild`),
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
 * the shell and the program. The signal is meant for the program, so `bl`
 * ignores SIGINT, SIGQUIT and SIGTERM until the program exits
 * (`ignoreSignals`, as `bl view` does). The shell decides whether the line
 * goes on:
 *
 * - On SIGINT, `bash` waits for the program. If the program ended on the
 *   signal, `bash` ends on it too, so no later command runs and a loop stops.
 *   If the program handled the signal, the line goes on. `bash` also ends at
 *   once when the signal comes during a builtin, such as `read`. `dash`, the
 *   `/bin/sh` of Debian and Ubuntu, ends at once even when the program handles
 *   the signal, and a trap keeps it alive but makes it go on after the program
 *   ended on the signal.
 * - `bash` ignores SIGQUIT itself, so the line runs `QUIT_TRAP` first: when a
 *   command ended on SIGQUIT (exit 131), the line exits 131. A Ctrl+\ during a
 *   builtin ends no command, so the line goes on.
 *
 * A trap that runs a command, unlike an ignored signal, goes back to the
 * default action in the program, so the program still gets Ctrl+\.
 *
 * The run is not in the command history (`record: false`): the program is an
 * interactive program on the operator's terminal, as an agent session is
 * (`history.md`, "What is recorded"). A `bl` command that the program runs
 * records its own children.
 */

import { reportExit, runLongChild } from '../lib/child.js';
import { ignoreSignals } from '../lib/signal-exit.js';
import { reassertTabTitle } from './tab-title.js';

/** The shell that runs the line: `bash`, for its Ctrl+C rule (the file header). */
export const SHELL = '/bin/bash';

/** End the line when a command of it ended on SIGQUIT (exit 131); else go on. */
const QUIT_TRAP = `trap 'case $? in 131) exit;; esac' QUIT`;

/**
 * Run the command line `line` through `bash -c` on the operator's terminal, and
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
    result = await runLongChild(SHELL, ['-c', `${QUIT_TRAP}; ${line}`, name, ...args], {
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
