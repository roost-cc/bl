/**
 * push.js — the main of `bl-push`, the detached push of the backlog.
 *
 * After a backlog commit, `bl` starts it as
 *
 *   <node> bl-push <backlog> [<keep_days>]
 *
 * (`startPush`, `store/sync.js`) and does not wait for it. It pushes `main`
 * when `main` is ahead of `origin/main` (`pushIfAhead`): under the push lock,
 * so one push carries every commit made meanwhile, and with the rebase and
 * second push of `pushBacklog` when origin moved. It loads no configuration,
 * as `bl-merge-driver` does, so a configuration fault cannot stop a push. It
 * is not an op and has no `commands.yaml` line: `bl` starts it, not the
 * operator.
 *
 * With `<keep_days>`, which its parent gives when the parent records, it
 * records its git commands in the command history (`withRecorder`), with
 * `bl: ["bl-push", …]` and no items: one push can carry the commits of
 * several items. Without it, nothing is recorded. It ends on SIGINT and
 * SIGTERM (`exitOnSignal`). Its stdio is ignored, so its warnings reach
 * nobody: the command that made the commit does not wait for the push. It
 * exits 0 when `main` is on `origin` or has nothing to push, 1 when the push
 * failed, and 2 on a usage error.
 */

import { withRecorder, keepDaysFault } from '../lib/command-history.js';
import { exitOnSignal } from '../lib/signal-exit.js';
import { historyLineFaults } from '../store/history.js';
import { pushIfAhead } from '../store/sync.js';

/** The program's name, the first entry of `bl` in its history lines. */
const PROG = 'bl-push';

/** The usage line of a call with the wrong arguments. */
export const USAGE = `usage: ${PROG} <backlog> [<keep_days>]`;

/**
 * Push the backlog, and give the exit code: 0 when nothing is left to push,
 * 1 when the push failed, 2 for a usage error.
 * @param {readonly string[]} argv  `<backlog> [<keep_days>]`
 * @returns {Promise<number>}
 */
export async function backlogPush(argv) {
  const [backlogDir, keep] = argv;
  const keepDays = keep === undefined ? undefined : Number(keep);
  if (argv.length < 1 || argv.length > 2 || !backlogDir || (keep !== undefined && keepDaysFault(keepDays))) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  exitOnSignal();
  const pushed = async () => await pushIfAhead(backlogDir);
  const res =
    keepDays === undefined
      ? await pushed()
      : await withRecorder({ backlogDir, keepDays, bl: [PROG, ...argv], check: historyLineFaults }, pushed);
  return res === null || res.pushed || res.skipped ? 0 : 1;
}
