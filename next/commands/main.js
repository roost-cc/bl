/**
 * main.js — the process start of `bl-next` (F-136 D8, F-138 D3).
 *
 * It finds the backlog and loads the configuration once, before any work,
 * then runs the start checks and builds the flow set (F-139 D5 step 6), all
 * through `start` (`start.js`, F-171 D4). A
 * configuration fault, or a fault of the flow set, stops it with one line per
 * fault and a line that names `bl-validate` (D-423). It then parses the
 * arguments and runs the command through `dispatch.js`, and prints the op's
 * records through `output.js`. An error of the op or of its records, such as
 * an entry that its checks refuse (F-152 D6), ends it with one line,
 * `bl-next: <message>`, and exit 1.
 *
 * The command and the output of its op run inside the command history
 * recorder (`withRecorder`, F-175 D4), with `history.keep_days` from the
 * top-level scope: every child they start that changes state is recorded in
 * `<backlog>/.bl/history/`. The load starts no recorded child. Without
 * `history.keep_days`, the first recorded child stops the command with
 * `backlog.yaml: history.keep_days is not set` and exit 1.
 *
 * Before the load, it names the terminal tab (F-138 D9): the status is the
 * command name, or `help` when the arguments are empty or hold `-h` or
 * `--help`. The exit sets the end state (`endTabTitle` in `tab-title.js`).
 */

import { withRecorder } from '../lib/command-history.js';
import { exitOnSignal } from '../lib/signal-exit.js';
import { ConfigurationFaults } from '../config/check.js';
import { STEPS } from '../engine/flow-set.js';
import { blIn, CommandFailed, dispatch, PROG } from './dispatch.js';
import { OPS } from './ops/index.js';
import { writeOutput } from './output.js';
import { start } from './start.js';
import { captureTmuxWindowId, updateTabTitle } from './tab-title.js';

/** The last line of a configuration fault report (D-423). */
const DOES_NOT_LOAD = `${PROG}: the configuration does not load; bl-validate checks it`;

/**
 * The start status of the tab title: `help` when `argv` is empty or holds
 * `-h` or `--help`, else its first argument, the command name.
 * @param {string[]} argv
 */
function startStatus(argv) {
  return argv.length === 0 || argv.includes('-h') || argv.includes('--help') ? 'help' : argv[0];
}

/**
 * Run `bl-next`.
 * @param {string[]} argv  the arguments after the program name
 * @param {{ ops?: Readonly<Record<string, import('./ops/index.js').Op>>, steps?: Readonly<Record<string, import('../engine/flow-set.js').Step>> }} [options]
 *   `ops` is the op registry, `OPS`, and `steps` the step catalogue, `STEPS`,
 *   to which the shop's steps are added; a test passes fixture ops and steps
 * @returns {Promise<number>} the exit code: 1 on a configuration fault or an error of the op, 2 on a
 *   usage error, the status of a pager that started and failed, else the op's `status` of its
 *   records, or 0
 */
export async function main(argv, { ops = OPS, steps = STEPS } = {}) {
  // The window id first, before any async work, so every title targets the
  // window bl-next started in even if the operator has switched since.
  captureTmuxWindowId();
  updateTabTitle({ status: startStatus(argv) });
  // Ctrl+C and SIGTERM end bl-next with 130 and 143 through `process.exit`,
  // so its `exit` listeners run (signal-exit.js).
  exitOnSignal();
  let started;
  try {
    started = start({ ops, steps });
  } catch (error) {
    process.stderr.write(
      error instanceof ConfigurationFaults ? `${error.message}\n${DOES_NOT_LOAD}\n` : `${PROG}: ${error.message}\n`,
    );
    return 1;
  }
  const { backlogDir, config } = started;
  const context = { ...started, ops, bl: undefined };
  // A step's prompt runs its {{#bl}} lines in this process, as a view does (F-141 D5). The
  // command that runs is in the chain, so an op that renders a line (`report`) cannot run itself.
  const [first] = argv;
  context.bl = blIn(context, first === undefined || first.startsWith('-') ? [] : [first]);
  const exit = ({ status, stdout, stderr }) => {
    process.stdout.write(stdout);
    process.stderr.write(stderr);
    return status;
  };
  // The command and its output run with the command history recorder on (F-175 D4).
  const recorder = { backlogDir, keepDays: config.scope(null).history?.keep_days, bl: ['bl', ...argv] };
  return withRecorder(recorder, async () => {
    try {
      const outcome = await dispatch(argv, context);
      if ('status' in outcome) return exit(outcome);
      const { name, op, args, result } = outcome;
      // A pager that started and failed fails the command with its status. Else an op with a
      // status of its own gives the exit code from its records, after they are printed (F-153 D5).
      const status = await writeOutput({
        command: name,
        op,
        args,
        result,
        config,
        stdout: process.stdout,
        bl: blIn(context, [name]),
      });
      return status === 0 && op.status !== undefined ? op.status(/** @type {any[]} */ (result)) : status;
    } catch (error) {
      // A `{{#bl}}` command that failed fails this one, with its message (D7).
      if (error instanceof CommandFailed) return exit(error.exit);
      // An op that refused (an entry's checks, D-48) or a flow that crashed: one line that says why.
      process.stderr.write(`${PROG}: ${/** @type {Error} */ (error).message}\n`);
      return 1;
    }
  });
}
