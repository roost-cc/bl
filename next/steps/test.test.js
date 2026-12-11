/**
 * The `test` step of `next/steps/test.js` (F-143 D6), on worktrees that the
 * real `prepare` step cuts.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { ConfigurationFaults } from '../config/check.js';
import { record } from '../store/record.js';
import { fixture, load } from '../test/helpers/config-fixture.js';
import { prepareBacklog } from '../test/helpers/prepare-backlog.js';
import { STEPS } from './index.js';
import { prepare } from './prepare.js';
import { test as testStep, testScopeFaults } from './test.js';
import { repoContext } from './worktrees.js';

/**
 * A backlog whose story's worktrees are cut, in each repo of `repos`, and
 * whose `repo.test` has these scopes: `unit` appends `<repo> <cwd>` to the log
 * `<root>/tests` and then fails with exit 3 and an `Error:` line while the
 * worktree holds the file `fail`; `int` is `none`; `gone` runs a tool that
 * does not exist.
 * @param {string[]} [repos]
 */
async function testBacklog(repos = ['web']) {
  const b = await prepareBacklog({
    repos,
    stages: [
      `repo.test: { test: { unit: 'echo {{repo}} "$PWD" >> ../../../tests; seq 1 120; test ! -e fail || { echo "Error: {{repo}} broke" >&2; exit 3; }', int: none, gone: no-such-tool-for-bl-test } }`,
    ],
  });
  await prepare.run(b.stepOf(b.id, 'prepare'), null);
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
  const step = b.stepOf(b.id, 'deliver/test_unit', {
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
  await assert.rejects(runTest(b, 'e2e'), {
    message: "repo 'web' stage 'repo.test' has no command for the scope 'e2e' in 'repo.test'",
  });
  await assert.rejects(runTest(b, 'gone'), /^Error: plugin `no-such-tool-for-bl-test` exited 127 \(exit 127\)/);
});

// S-2090 review round 1: the run path over a shared list (namedStageDefinitions) and over repo.test: none.
test('test_run_resolves_shared_definitions_and_none', async () => {
  const log = (/** @type {string} */ name) => `'echo ${name} {{repo}} >> ../../../tests'`;
  const b = await prepareBacklog({
    repos: ['web', 'api'],
    stages: [
      'repo.test: [first, second, third]',
      `first: { test: { unit: ${log('first')}, int: none } }`,
      'second: { test: { unit: none } }',
      `third: { test: { unit: ${log('third')}, int: ${log('third')} } }`,
    ],
    repoStages: { api: ['repo.test: none'] },
  });
  await prepare.run(b.stepOf(b.id, 'prepare'), null);
  // The definitions run in list order; second's none runs nothing; api's repo.test: none runs nothing.
  assert.deepEqual(await runTest(b, 'unit'), { result: 'success', blocks: [] });
  assert.deepEqual(testLog(b), ['first web', 'third web']);
  // A later definition that misses the scope is a crash that names it, before third runs.
  await assert.rejects(runTest(b, 'int'), {
    message: "repo 'web' stage 'repo.test' has no command for the scope 'int' in 'second'",
  });
  assert.deepEqual(testLog(b), ['first web', 'third web']);
});

test('test on an item with no repo contexts gives success and runs nothing', async () => {
  const b = await prepareBacklog({ story: [] });
  assert.deepEqual(await runTest(b, 'unit', []), { result: 'success', blocks: [] });
});

/** A flow set whose story flow has a `test` box for each of `scopes`, and a box of another step. */
const flowSetOf = (/** @type {string[]} */ scopes) => ({
  flows: {
    story: {
      nodes: Object.fromEntries([
        ...scopes.map((scope) => [`test_${scope}`, { step: 'test', with: { scope } }]),
        ['other', { step: 'assert', with: ['true'] }],
      ]),
    },
  },
});

/** The fault lines of `testScopeFaults` on a backlog with this `backlog.yaml` tail and these scopes. */
function scopeFaultLines(/** @type {string} */ tail, /** @type {string[]} */ scopes) {
  const dirs = fixture({ 'backlog/backlog.yaml': `color_scheme: mocha\nlanguage: en\n${tail}` });
  const faults = testScopeFaults(load(dirs), /** @type {any} */ (flowSetOf(scopes)));
  return faults.length === 0 ? [] : new ConfigurationFaults(faults, dirs.backlogDir).message.split('\n');
}

test('testScopeFaults names each repo.test definition and each scope of a test box that it does not declare', () => {
  const list = [
    'repos: { r: { plugin_registry: { stages: { repo.test: [go-tests, js-tests] } } }, s: { plugin_registry: { stages: { repo.test: [go-tests] } } } }',
    'plugin_registry:',
    '  stages:',
    '    go-tests: { test: { unit: go test ./... } }',
    '    js-tests: { test: { int: npm run test:int } }',
    '',
  ].join('\n');
  // A shared definition is reported once, though two repos run it.
  assert.deepEqual(scopeFaultLines(list, ['unit', 'int']), [
    "backlog.yaml: /plugin_registry/stages/go-tests/test/int: test: stage 'repo.test' has no command for the scope 'int' in 'go-tests'",
    "backlog.yaml: /plugin_registry/stages/js-tests/test/unit: test: stage 'repo.test' has no command for the scope 'unit' in 'js-tests'",
  ]);
  // An inline definition in a repo entry is reported at the entry.
  assert.deepEqual(
    scopeFaultLines('repos: { r: { plugin_registry: { stages: { repo.test: { test: { unit: npm test } } } } } }\n', [
      'unit',
      'merge',
    ]),
    [
      "backlog.yaml: /repos/r/plugin_registry/stages/repo.test/test/merge: test: stage 'repo.test' has no command for the scope 'merge' in 'repo.test'",
    ],
  );
  // A top-level inline definition that two repos inherit is reported once, at the top level.
  const inherited = [
    'repos: { r: {}, s: {} }',
    'plugin_registry:',
    '  stages:',
    '    repo.test: { test: { unit: npm test } }',
    '',
  ].join('\n');
  assert.deepEqual(scopeFaultLines(inherited, ['merge']), [
    "backlog.yaml: /plugin_registry/stages/repo.test/test/merge: test: stage 'repo.test' has no command for the scope 'merge' in 'repo.test'",
  ]);
});

test('testScopeFaults gives none when each definition declares every scope of a test box, with none where it runs nothing', () => {
  const tail = [
    'repos: { r: { plugin_registry: { stages: { repo.test: [go-tests, js-tests] } } }, q: { plugin_registry: { stages: { repo.test: none } } } }',
    'plugin_registry:',
    '  stages:',
    '    go-tests: { test: { unit: go test ./..., int: none } }',
    '    js-tests: { test: { unit: none, int: npm run test:int, e2e: npm run e2e } }',
    '',
  ].join('\n');
  assert.deepEqual(scopeFaultLines(tail, ['unit', 'int']), []);
  // A scope that no test box uses is not needed.
  assert.deepEqual(scopeFaultLines(tail, []), []);
});
