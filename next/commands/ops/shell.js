/**
 * shell.js — `bl shell`: run the command line of a `commands.yaml` line with
 * `bl`'s stdio, and exit with its status (F-206 D4; commands.md, "shell",
 * D-456).
 *
 * The line gives the command line in its `args`, as `line`; every word the
 * caller types after the command name goes to the program as `"$@"`, options
 * too (`argparse`'s `REMAINDER`), and the command name is its `$0`. The
 * program runs through `bash -c` in the backlog's root, on the operator's
 * terminal (`runInTerminal`, D2). The op is a pass-through op: it gives the
 * program's exit status and no records, so `bl` prints nothing and the
 * command has no `--json`.
 */

import { runInTerminal } from '../terminal.js';

/** @type {import('./index.js').Op} */
export const shell = {
  passthrough: true,
  args: {
    line: { help: 'the command line, which the commands.yaml line gives in its args' },
    words: { nargs: '...', help: "the program's arguments" },
  },
  run: async ({ line, words }, ctx) =>
    await runInTerminal(
      /** @type {string} */ (line),
      /** @type {string} */ (ctx.command),
      /** @type {string[]} */ (words),
      ctx.backlogDir,
    ),
};
