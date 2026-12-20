/**
 * bl-complete.js — the path of the program `next/bin/bl-complete`, for the tests that run it
 * (`commands/complete.test.js`, `test/completions.test.js`).
 */

import { fileURLToPath } from 'url';

export const BL_COMPLETE = fileURLToPath(new URL('../../bin/bl-complete', import.meta.url));
