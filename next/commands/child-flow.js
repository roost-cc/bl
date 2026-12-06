/**
 * child-flow.js — the process of `bl-child` (F-184 Decision A1, D1).
 *
 * `run_children` starts each child of a parent as `bl-child <parent> <entry>
 * <child>`, one process per item flow (architecture.md, "Processes"), so `bl
 * stop` and `bl resume` reach the child alone. `childFlow` starts as `main`
 * does, through `startProcess` (`start.js`), and runs the entry `entry` on the
 * item `child` with `by: <parent>`:
 *
 *   - It suspends at a gate or a wait box with `waitForWake` and holds the
 *     child's item lock, as an entry command does (F-152 D3, F-184 A2).
 *   - It has no terminal (`tty: null`): `has_terminal()` is false and no
 *     interactive step starts (D-29). The children share the operator's
 *     terminal, so none of them may take it.
 *
 * It refuses a parent or a child that is not in the backlog, and a child that
 * is not a child of the parent in the containment graph, before the flow
 * starts. It exits 0 when the invocation ends, held or not, and 1 on a usage
 * error, a refused parent, a refused entry or a crash, with one line
 * `bl-child: <message>` on stderr. It writes nothing to stdout: the parent
 * reads the child's progress from the backlog.
 */

import { STEPS } from '../engine/flow-set.js';
import { runFlow } from '../engine/runner.js';
import { waitForWake } from '../engine/wake.js';
import { childrenOf, graphValues } from '../store/graphs.js';
import { existingItem } from '../store/items.js';
import { blIn } from './dispatch.js';
import { OPS } from './ops/index.js';
import { startProcess } from './start.js';

/** The program's name, which starts each line it prints. */
const PROG = 'bl-child';

/**
 * Run `bl-child`.
 * @param {string[]} argv  the arguments after the program name: the parent, the entry and the child
 * @param {{ steps?: Readonly<Record<string, import('../engine/flow-set.js').Step>> }} [options]
 *   `steps` is the step catalogue, `STEPS`, to which the shop's steps are added; a test passes
 *   fixture steps
 * @returns {Promise<number>} the exit code: 0 when the invocation ended, else 1
 */
export async function childFlow(argv, { steps = STEPS } = {}) {
  if (argv.length !== 3 || argv.some((arg) => arg === '')) {
    process.stderr.write(`${PROG}: usage: ${PROG} <parent> <entry> <child>\n`);
    return 1;
  }
  const [parent, entry, child] = argv;
  return startProcess({ prog: PROG, bl: [PROG, ...argv], steps }, async (started) => {
    // A step's prompt runs its {{#bl}} lines in this process, as in `main` (F-141 D5).
    const ctx = { ...started, ops: OPS, bl: undefined };
    ctx.bl = blIn(ctx);
    try {
      // Before the flow starts: `by` names the parent, so a parent that does not contain the child is refused.
      const [of, id] = [parent, child].map((text) => existingItem(ctx, text).id);
      if (!childrenOf(graphValues(ctx), of).includes(id)) {
        throw new Error(`${id} is not a child of ${of} in the containment graph`);
      }
      await runFlow(ctx, { id, by: of, entry, catalogue: ctx.catalogue, wake: waitForWake, tty: null });
      return 0;
    } catch (error) {
      process.stderr.write(`${PROG}: ${/** @type {Error} */ (error).message}\n`);
      return 1;
    }
  });
}
