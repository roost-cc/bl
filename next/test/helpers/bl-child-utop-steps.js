/**
 * bl-child-utop-steps.js — `next/bin/bl-child` with the fake code steps of the uTop flow set
 * (`UTOP_PROCESS_STEPS`) in place of `STEPS`, as `bl-next-utop-steps.js` runs `main` (F-184 D1).
 * Real parts are merged in (`BL_CHILD_STEPS`): the `assert` and `increment` steps, so a box that
 * asserts `has_terminal()`, `has(parents.unit)` or a counter reads the real value, and the `agent` step's
 * `interactive`, so a box of `mode: interactive` does not start in a `bl-child` process, which
 * has no terminal (D-29).
 */

import { childFlow } from '../../commands/child-flow.js';
import { BL_CHILD_STEPS } from './utop-process-steps.js';

process.exitCode = await childFlow(process.argv.slice(2), { steps: BL_CHILD_STEPS });
