/**
 * bl-child-utop-steps.js — `next/bin/bl-child` with the test catalogue `BL_CHILD_STEPS` in place
 * of `STEPS`, as `bl-next-utop-steps.js` runs `main` (F-184 D1, D6). `BL_CHILD_STEPS` is the uTop
 * fake steps with the real steps of a child's path: a story's `run` entry in a feature runs its
 * real `prepare`, `agent`, `test`, `join`, `fast_forward` and `cleanup`, and an `assert` box reads
 * the real value. The real `agent` step does not start an interactive box in a `bl-child`
 * process, which has no terminal (D-29).
 */

import { childFlow } from '../../commands/child-flow.js';
import { BL_CHILD_STEPS } from './utop-process-steps.js';

process.exitCode = await childFlow(process.argv.slice(2), { steps: BL_CHILD_STEPS });
