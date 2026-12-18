/**
 * `blNextEnv`: a test's `bl-next` acts on the test's own backlog. A `bl` session that runs the
 * tests (the flow's `test` step, an agent's `npm test`) has the variables that `agentEnv` gives,
 * for its own item; none of them reaches the child unless the test sets it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blNextEnv, SESSION_VARIABLES } from './utop-backlog.js';

/** The variables of the session that runs the tests: each one that `agentEnv` gives, set. */
const SESSION = Object.fromEntries(SESSION_VARIABLES.map((name) => [name, 'session']));

test("blNextEnv leaves out the bl session's variables of the test process, and keeps the ones the test gives", (t) => {
  for (const [name, value] of Object.entries(SESSION)) {
    const before = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    });
  }
  for (const name of ['BL_BACKLOG_DIR', 'BL_ITEM', 'BL_BOX', 'BL_HEADLESS', 'BL_TAB_TITLE']) {
    assert.ok(SESSION_VARIABLES.includes(name), name);
  }
  const env = blNextEnv('/home/t');
  for (const name of Object.keys(SESSION)) assert.equal(Object.hasOwn(env, name), false, name);
  assert.equal(blNextEnv('/home/t', { BL_BACKLOG_DIR: '/home/t/backlog' }).BL_BACKLOG_DIR, '/home/t/backlog');
});
