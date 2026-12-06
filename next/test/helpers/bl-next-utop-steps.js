/**
 * bl-next-utop-steps.js — `next/bin/bl-next` with the fake code steps of the
 * uTop flow set (`UTOP_PROCESS_STEPS`) in place of `STEPS`, so that `main.test.js`
 * runs an entry command end to end (F-152 D6).
 */

import { main } from '../../commands/main.js';
import { UTOP_PROCESS_STEPS } from './utop-process-steps.js';

process.exitCode = await main(process.argv.slice(2), { steps: UTOP_PROCESS_STEPS });
