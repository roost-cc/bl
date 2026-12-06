/**
 * utop-process-steps.js — the step catalogue of the test programs that run the uTop flow set as a
 * process: `bl-next-utop-steps.js` (F-152 D6) and `bl-child-utop-steps.js` (F-184 D1).
 *
 * It is `UTOP_STEPS`, the fake code steps, with two changes. The `agent` step stages one usage
 * entry for its box, as the real step does for each session. The `wait` step is the real one, so
 * a flow suspends at a wait box and `bl-next resume` opens its session (F-156 D5).
 * `BL_CHILD_STEPS` adds the real parts that `bl-child-utop-steps.js` needs.
 */

import { STEPS } from '../../steps/index.js';
import { now } from '../../store/write.js';
import { UTOP_STEPS } from './flow-fixture.js';

const agent = {
  ...UTOP_STEPS.agent,
  run: async (/** @type {any} */ step) => {
    const tokens = { input: 1, output: 2, cache_creation: 0, cache_read: 0 };
    step.stage((/** @type {any} */ w) => w.usage(step.id, { at: now(), step: step.box, agent: 'replay', ...tokens }));
    return 'success';
  },
};

export const UTOP_PROCESS_STEPS = Object.freeze({ ...UTOP_STEPS, agent, wait: STEPS.wait });

/**
 * The catalogue of `bl-child-utop-steps.js`: `UTOP_PROCESS_STEPS` with the real `assert` step and
 * the real `increment` step, whose counters the `assert` boxes read, and an `agent` step that is
 * interactive in `mode: interactive`, as the real one is (F-184 D1).
 */
export const BL_CHILD_STEPS = Object.freeze({
  ...UTOP_PROCESS_STEPS,
  assert: STEPS.assert,
  increment: STEPS.increment,
  agent: { ...agent, interactive: STEPS.agent.interactive },
});
