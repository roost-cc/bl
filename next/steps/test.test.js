/**
 * The `test` step of `next/steps/test.js` (F-143 D6), on worktrees that the
 * real `prepare` step cuts.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { record } from '../store/record.js';
import { prepareBacklog } from '../test/helpers/prepare-backlog.js';
import { STEPS } from './index.js';
import { prepare } from './prepare.js';
import { test as testStep } from './test.js';
import { repoContext } from './worktrees.js';

/**
 * A backlog whose story's worktrees are cut, in each repo of `repos`, and
 * whose `bl.test` has these scopes: `unit` appends `<repo> <cwd>` to the log
 * `<root>/tests` and then fails with exit 3 and an `Error:` line while the
 * worktree holds the file `fail`; `int` is `none`; `gone` runs a tool that
 * does not exist.
 * @param {string[]} [repos]
 */
async function testBacklog(repos = ['web']) {
  const b = await prepareBacklog({
    repos,
    stages: [
      `bl.test: { test: { unit: 'echo {{repo}} "$PWD" >> ../../../tests; seq 1 120; test ! -e fail || { echo "Error: {{repo}} broke" >&2; exit 3; }', int: none, gone: no-such-tool-for-bl-test } }`,
    ],
  });
  const step = /** @type {any} */ ({ ...b.ctx, id: b.id, type: 'story', box: 'prepare', record: record(b.ctx, b.id) });
  await prepare.run({ ...step, stage: () => {}, commit: b.commit }, null);
  return b;
}

/**
 * Run the `test` step with `scope` on the story of `b`, and give its result and the blocks that it
 * staged for `change.md`, each with its unit.
 * @param {Awaited<ReturnType<typeof prepareBacklog>>} b
 * @param {string} scope
 * @param {string[]} [repos]  the repos of the step's repo contexts, all of `b` by default
 */
async function runTest(b, scope, repos = Object.keys(b.origins)) {
  /** @type {Array<(w: any) => void>} */
  const staged = [];
  const step = /** @type {any} */ ({
    ...b.ctx,
    id: b.id,
    type: 'story',
    box: 'deliver/test_unit',
    record: record(b.ctx, b.id),
    repos: [...repos].sort().map((repo) => repoContext(b.ctx, repo, b.branch, 'main')),
    stage: (/** @type {(w: any) => void} */ fn) => staged.push(fn),
  });
  const result = await testStep.run(step, { scope });
  /** @type {Array<{ unit: string, block: string }>} */
  const blocks = [];
  for (const fn of staged)
    fn({ change: (/** @type {string} */ unit, /** @type {string} */ block) => blocks.push({ unit, block }) });
  return { result, blocks };
}

/** The lines of the test log of `b`, or `[]` before a test ran. */
const testLog = (/** @type {{ root: string }} */ { root }) => {
  const path = join(root, 'tests');
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : [];
};

test('the test step is in STEPS, gives success or failure, and needs a scope', () => {
  assert.equal(STEPS.test, testStep);
  assert.deepEqual(testStep.outcomes, ['success', 'failure']);
  assert.deepEqual(testStep.with?.required, ['scope']);
});

test("test runs each repo's command for the scope in its worktree; none runs nothing", async () => {
  const b = await testBacklog(['web', 'api']);
  assert.deepEqual(await runTest(b, 'unit'), { result: 'success', blocks: [] });
  assert.deepEqual(testLog(b), [`api ${b.worktree('api')}`, `web ${b.worktree('web')}`]);
  assert.deepEqual(await runTest(b, 'int'), { result: 'success', blocks: [] });
  assert.equal(testLog(b).length, 2);
});

test('a failing command gives failure, a note with the repo, and one change.md block', async () => {
  const b = await testBacklog(['web', 'api']);
  writeFileSync(join(b.worktree('api'), 'fail'), '');
  const { result, blocks } = await runTest(b, 'unit');
  assert.deepEqual(result, { outcome: 'failure', note: 'api: the unit tests exited 3' });
  // The first failure stops the step: web's command does not run.
  assert.deepEqual(testLog(b), [`api ${b.worktree('api')}`]);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].unit, record(b.ctx, b.id).unit);
  const { block } = blocks[0];
  assert.match(block, /^## deliver\/test_unit: api\n\nThe command `echo .*` exited 3\.\n\n/);
  assert.match(block, /Failure excerpt:\n\n```text\n119\n120\nError: api broke\n```/);
  const last = block.slice(block.indexOf('Last 80 lines:'));
  assert.match(last, /^Last 80 lines:\n\n```text\n42\n43\n/);
  assert.match(last, /\n120\nError: api broke\n```$/);
  assert.equal(last.split('\n').length, 80 + 4);
});

test('a scope with no command is a crash that names the repo and the scope; a missing tool is a crash', async () => {
  const b = await testBacklog();
  await assert.rejects(runTest(b, 'e2e'), { message: "repo 'web' has no bl.test command for the scope 'e2e'" });
  await assert.rejects(runTest(b, 'gone'), /^Error: plugin `no-such-tool-for-bl-test` exited 127 \(exit 127\)/);
});

test('test on an item with no repo contexts gives success and runs nothing', async () => {
  const b = await prepareBacklog({ story: [] });
  assert.deepEqual(await runTest(b, 'unit', []), { result: 'success', blocks: [] });
});
