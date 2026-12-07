// A child process that runs `openSession` on an item of a backlog of `engineBacklog`, for a test
// that runs it under a pseudo-terminal (F-156 D3): the session at a wait box is interactive, so it
// needs the process's terminal, which the test process may not have.
//
//   node session-child.js <backlog dir> <item id> <result file> [<overrides as JSON>]
//
// It loads the backlog's configuration with `$HOME` the backlog's parent, as `engineBacklog` does,
// builds the flow set with the real step catalogue, runs the session with the overrides (none by
// default, `applyOverrides`), and writes its result, or
// `{ error: <message> }`, as JSON to the result file: its stdout is the terminal. Its `{{#bl}}`
// runner gives `[<line>]`, as the tests' runner does. With `BL_TEST_FAIL_SESSION_REMOVAL=1` in its
// environment, the removal of the session directory fails (`failSessionRemoval`).
import { writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { buildFlowSet, taskListSections } from '../../engine/flow-set.js';
import { openSession } from '../../engine/wait-session.js';
import { STEPS } from '../../steps/index.js';
import { existingItem } from '../../store/items.js';
import { load } from './config-fixture.js';
import { failSessionRemoval } from './fail-session-removal.js';
import { UTOP_STEPS } from './flow-fixture.js';

if (process.env.BL_TEST_FAIL_SESSION_REMOVAL === '1') failSessionRemoval();
const [backlogDir, id, resultFile, overrides = '[]'] = process.argv.slice(2);
const home = dirname(backlogDir);
const config = load({ home, backlogDir, operatorDir: join(home, '.config', 'bl') });
const catalogue = { ...UTOP_STEPS, ...STEPS };
const flowSet = buildFlowSet(config, catalogue, backlogDir);
const ctx = {
  backlogDir,
  config,
  flowSet,
  taskLists: taskListSections(flowSet),
  bl: async (/** @type {string} */ line) => `[${line}]`,
};
const options = { catalogue, overrides: JSON.parse(overrides) };
const result = await openSession(ctx, existingItem(ctx, id), options).catch((error) => ({
  error: error.message,
}));
writeFileSync(resultFile, JSON.stringify(result));
