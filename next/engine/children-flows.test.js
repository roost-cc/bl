// A feature's stories end to end (F-184 D6, Decisions A1, A2 and A5): the runner runs the fixture
// flow set's `run` entry of a feature with three stories. Its `deliver_stories` box runs the real
// `run_children`, which starts each story in a `bl-child` process (`bl-child-utop-steps.js`). Each
// story runs its `run` entry with the real prepare, agent (on `replay`), test, join, fast_forward
// and cleanup, on repos with a bare `origin` (`prepareBacklog`). The feature's own `deliver` then
// runs its review boxes on `replay` and the fake `open_pr`. It is in engine/ because only engine/
// may import the runner (the layer rule, F-135 D3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'path';
import { LOG, readJsonl } from '../store/jsonl.js';
import { existingItem } from '../store/items.js';
import { record } from '../store/record.js';
import { storeWrite } from '../store/write.js';
import { setGraph } from '../test/helpers/engine-backlog.js';
import { withEnv } from '../test/helpers/env.js';
import { git } from '../test/helpers/git.js';
import { assertCleaned, boxes, prepareBacklog } from '../test/helpers/prepare-backlog.js';
import { replayEnv, scriptOf } from '../test/helpers/replay.js';
import { BL_CHILD_STEPS } from '../test/helpers/utop-process-steps.js';
import { blNextEnv, commitAgentFiles, startFiles } from '../test/helpers/utop-backlog.js';
import { STEPS } from './flow-set.js';
import { runFlow } from './runner.js';

/** The child program: bl-child with the catalogue `BL_CHILD_STEPS`. */
const CHILD = join(import.meta.dirname, '..', 'test', 'helpers', 'bl-child-utop-steps.js');

/** The feature's catalogue: the children's, with the real run_children. */
const CATALOGUE = Object.freeze({ ...BL_CHILD_STEPS, run_children: STEPS.run_children });

/** The stages of the repo `web`: unit tests that pass, and no regenerate or cleanup command. */
const STAGES = [
  "repo.pre-agent: 'true'",
  "repo.test: { test: { unit: 'true', merge: none } }",
  'repo.regenerate: none',
  'repo.cleanup: none',
];

/** The story's sections that its implement box reads: the step gate's and the post-condition's. */
const SECTIONS = ['{ name: Escalation, initial: None. }', '{ name: Acceptance Criteria, initial: None. }'];

/**
 * The replay entries of one self-review or peer review of `id`: no findings, and nothing to verify.
 * @param {string} id
 * @returns {Array<[string, string[]]>}
 */
const review = (id) => [
  [`^Review the correctness of ${id}:`, ['result: { outcome: success, findings: [] }']],
  [`^Review the failure paths of ${id}:`, ['result: { outcome: success, findings: [] }']],
  [`^Verify the open findings of ${id}:`, ['result: { outcome: success, answers: [] }']],
];

/**
 * The replay entries of the story `id`: its implement session writes and commits the file `<id>`,
 * after it checks that each file of `before` is in its worktree; then its self-review.
 * @param {string} id
 * @param {string[]} [before]
 * @returns {Array<[string, string[]]>}
 */
const story = (id, before = []) => [
  [
    `^Implement ${id}:`,
    [
      ...before.map((file) => `run: [test, -e, ${file}]`),
      `write: { path: ${id}, content: "${id}\\n" }`,
      `run: [git, add, ${id}]`,
      `run: [git, commit, -q, -m, 'feat: ${id}']`,
      'result: { outcome: success, summary: implemented }',
    ],
  ],
  ...review(id),
];

/** The commit of the story `id` on the branch `branch` of the main checkout `main`. */
const commitOf = (/** @type {string} */ main, /** @type {string} */ branch, /** @type {string} */ id) =>
  git(main, 'log', '--format=%H', '--fixed-strings', `--grep=feat: ${id}`, branch);

test(
  'a feature with three stories, parallel: 2 and pick: critical_path, runs deliver_stories to success: each story joins the feature branch and is cleaned up',
  { timeout: 180_000 },
  async () => {
    const b = await prepareBacklog({
      feature: ['web'],
      stories: 3,
      stages: STAGES,
      sections: SECTIONS,
      catalogue: CATALOGUE,
      files: startFiles(),
    });
    commitAgentFiles(b.ctx);
    const F = /** @type {string} */ (b.feature);
    const [first, second, third] = /** @type {string[]} */ (b.ids);
    // The third story takes in_progress, the status of its prepare box, once the first is implemented.
    await setGraph(b.ctx, 'dependency', { [third]: { in_progress: [{ [first]: 'status == "implemented"' }] } });
    await storeWrite(b.ctx, { message: 'chore: ready' }, (w) => {
      w.state(F, { status: 'approved', run: 'idle' });
      for (const id of b.ids) w.state(id, { status: 'refined', run: 'idle' });
      return [];
    });
    // The third story's branch is cut from the feature's branch after the first story joined it.
    const script = scriptOf([...story(first), ...story(second), ...story(third, [first]), ...review(F), ...review(F)]);

    const result = await withEnv(blNextEnv(dirname(b.ctx.backlogDir), replayEnv(script)), () =>
      runFlow(b.ctx, { id: F, by: 'operator', entry: 'run', catalogue: CATALOGUE, childProgram: CHILD, tty: null }),
    );
    assert.deepEqual(result, { ended: 'stop', status: 'ready_for_merge', outcome: 'success' });
    assert.deepEqual(boxes(b.ctx, F).slice(0, 2), ['prepare success', 'deliver_stories success']);

    const main = b.origins.web.path;
    const branch = b.itemOf(F).branch;
    for (const id of b.ids) {
      const starts = readJsonl(b.ctx, existingItem(b.ctx, id), LOG).filter(({ event }) => event === 'flow_start');
      assert.deepEqual(
        starts.map(({ entry, by }) => ({ entry, by })),
        [{ entry: 'run', by: F }],
        id,
      );
      // After join_child the story sets implemented and runs cleanup (Decision A5).
      assert.deepEqual(boxes(b.ctx, id).slice(-2), [
        'deliver_child/join_child/fast_forward success',
        'deliver_child/cleanup success',
      ]);
      assert.equal(record(b.ctx, id).status, 'implemented', id);
      assert.equal(record(b.ctx, id).run, 'idle', id);
      // The feature's branch holds the story's commit, and the feature's worktree its file.
      assert.notEqual(commitOf(main, branch, id), '', id);
      assert.equal(git(b.itemOf(F).worktree('web'), 'show', `HEAD:${id}`), id);
      assertCleaned(b, id);
    }
    // The first story's commit is an ancestor of the third story's own commit: it was on the
    // feature's branch when the third story's branch was cut, not only merged in by its join.
    // `git` throws when the command exits non-zero.
    git(main, 'merge-base', '--is-ancestor', commitOf(main, branch, first), commitOf(main, branch, third));
  },
);
