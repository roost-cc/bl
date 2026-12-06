/**
 * utop-process-steps.js — the step catalogue of the test programs that run the uTop flow set as a
 * process: `bl-next-utop-steps.js` (F-152 D6) and `bl-child-utop-steps.js` (F-184 D1, D6).
 *
 * It is `UTOP_STEPS`, the fake code steps, with two changes. The `agent` step stages one usage
 * entry for its box, as the real step does for each session. The `wait` step is the real one, so
 * a flow suspends at a wait box and `bl-next resume` opens its session (F-156 D5).
 * `BL_CHILD_STEPS` puts in the real steps of a child's path that `bl-child-utop-steps.js` needs.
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
 * The catalogue of `bl-child-utop-steps.js`: `UTOP_PROCESS_STEPS` with the real steps of a story's
 * `run` entry in a feature (F-184 D6): `prepare`, `agent` (on `replay`), `test`, `assert`,
 * `increment`, `join`, `fast_forward` and `cleanup`. The other steps, for example `open_pr` and
 * `notify`, stay fakes.
 */
export const BL_CHILD_STEPS = Object.freeze({
  ...UTOP_PROCESS_STEPS,
  ...Object.fromEntries(
    ['prepare', 'agent', 'test', 'assert', 'increment', 'join', 'fast_forward', 'cleanup'].map((name) => [
      name,
      STEPS[/** @type {keyof typeof STEPS} */ (name)],
    ]),
  ),
});
