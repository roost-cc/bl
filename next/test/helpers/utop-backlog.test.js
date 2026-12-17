/**
 * `blNextEnv`: a test's `bl-next` acts on the test's own backlog. A `bl` session that runs the
 * tests (the flow's `test` step, an agent's `npm test`) has `BL_BACKLOG_DIR`, `BL_ITEM`, `BL_BOX`
 * and `BL_HEADLESS` of its own item; none of them reaches the child unless the test sets it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blNextEnv } from './utop-backlog.js';

/** The variables of the session that runs the tests. */
const SESSION = { BL_BACKLOG_DIR: '/real/backlog', BL_ITEM: 'S-1', BL_BOX: 'implement', BL_HEADLESS: '1' };

test("blNextEnv leaves out the bl session's variables of the test process, and keeps the ones the test gives", (t) => {
  for (const [name, value] of Object.entries(SESSION)) {
    const before = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    });
  }
  const env = blNextEnv('/home/t');
  for (const name of Object.keys(SESSION)) assert.equal(Object.hasOwn(env, name), false, name);
  assert.equal(blNextEnv('/home/t', { BL_BACKLOG_DIR: '/home/t/backlog' }).BL_BACKLOG_DIR, '/home/t/backlog');
});
