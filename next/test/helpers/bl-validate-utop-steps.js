/**
 * bl-validate-utop-steps.js — `next/bin/bl-validate` with the fake steps of the uTop flow set
 * (`UTOP_STEPS`) in place of `STEPS`, as `bl-next-utop-steps.js` runs `main`, so that
 * `validate.test.js` checks a uTop backlog whose start passes (F-145).
 */

import { validate } from '../../commands/validate.js';
import { UTOP_STEPS } from './flow-fixture.js';

process.exitCode = validate(process.argv.slice(2), { steps: UTOP_STEPS });
