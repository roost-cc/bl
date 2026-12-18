// The uTop merge_unit subflow end to end (F-183, "The flow test", Decision A1): the runner runs the
// fixture flow set's `merge` entry with the real steps (join, conflict_free(), test, agent, merge,
// release, cleanup), the `replay` agent and repos with a bare `origin` (`prepareBacklog`). The fakes of
// `UTOP_STEPS` are left only for steps that `next/` does not have yet (run_children). It is in
// engine/ because only engine/ may import the runner (the layer rule, F-135 D3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { STEPS } from '../steps/index.js';
import { repoContexts } from '../steps/worktrees.js';
import { readState } from '../store/item-json.js';
import { existingItem } from '../store/items.js';
import { storeWrite } from '../store/write.js';
import { itemStatusLines } from '../test/helpers/config-fixture.js';
import { setGraph } from '../test/helpers/engine-backlog.js';
import { withEnv } from '../test/helpers/env.js';
import { UTOP_STEPS } from '../test/helpers/flow-fixture.js';
import { commitFile, git } from '../test/helpers/git.js';
import { assertCleaned, boxes, onOrigin, prepareBacklog, stateOf } from '../test/helpers/prepare-backlog.js';
import { recording } from '../test/helpers/recording.js';
import { replayEnv, scriptOf } from '../test/helpers/replay.js';
import { runFlow } from './runner.js';

const CATALOGUE = { ...UTOP_STEPS, ...STEPS };

/** A terminal that does not exist: `has_terminal()` is false, and no interactive step starts. */
const NO_TERMINAL = '/nonexistent/tty';

/** The stages of the repo `web`: tests whose `merge` scope runs `merge`, and no regenerate or cleanup command. */
const stages = (/** @type {string} */ merge = 'true') => [
  "repo.pre-agent: 'true'",
  `repo.test: { test: { merge: '${merge}' } }`,
  'repo.regenerate: none',
  'repo.cleanup: none',
];

/** The Deferred section that triage reads, and the feature type with it. */
const DEFERRED = '{ name: Deferred, initial: None. }';
const FEATURE_ITEM = `dir: features\n${itemStatusLines('feature')}sections:\n  - ${DEFERRED}\n`;

/**
 * Cut the worktrees of the item `id` of `b` with the real `prepare` step, and set its status to
 * `ready_for_merge`, where the `merge` entry starts.
 * @param {any} b  a `prepareBacklog`
 * @param {string} id
 */
async function readyForMerge(b, id) {
  await STEPS.prepare.run(b.stepOf(id, 'prepare'), null);
  await b
    .itemOf(id)
    .commit('ready', (/** @type {any} */ w) =>
      w.state(id, { ...readState(b.ctx, existingItem(b.ctx, id)), status: 'ready_for_merge', run: 'idle' }),
    );
  return repoContexts({ ...b.ctx, id })[0];
}

/**
 * Run the `merge` entry of `id` with no terminal, with replay on a script of `entries`, each
 * `[match, turns]`, and give its result or its crash.
 * @param {any} ctx
 * @param {string} id
 * @param {Array<[string, string[]]>} entries
 */
const runMerge = (ctx, id, entries) =>
  withEnv(replayEnv(scriptOf(entries)), () =>
    runFlow(ctx, { id, by: 'operator', entry: 'merge', catalogue: CATALOGUE, tty: NO_TERMINAL }).catch((e) => e),
  );

/** The replay entry of triage: no open Deferred bullet, so no proposal. */
const TRIAGE = /** @type {[string, string[]]} */ (['^Triage', ['result: { outcome: success, proposals: [] }']]);

/** The box commits of a feature from `merge` to its end; a subflow's end commits nothing. */
const MERGED = ['merge_unit/merge success', 'merge_unit/releasable success', 'merge_unit/release success'];
const END = 'merge_unit/cleanup success';

test('a feature whose join conflicts is resolved, tested, reviewed, merged on the joined base tip, tagged and released', async () => {
  const b = await prepareBacklog({
    stages: stages(),
    deployable: ['web'],
    files: { 'config/items/feature.yaml': FEATURE_ITEM },
  });
  const [F] = await storeWrite(b.ctx, { message: 'chore: feature' }, (w) => [
    w.create('feature', 'feature 1', { state: { status: 'draft', run: 'idle' }, by: 'operator' }),
  ]);
  // The story is the feature's: the feature takes the repos of its stories.
  await setGraph(b.ctx, 'containment', { [b.id]: { unit: F } });
  // close_stories is a fake here, so the story is closed before the run: a feature with an open
  // story does not close (D-624).
  await b
    .itemOf(b.id)
    .commit('done', (/** @type {any} */ w) =>
      w.state(b.id, { ...readState(b.ctx, existingItem(b.ctx, b.id)), status: 'done' }),
    );
  const { worktree_path: wt } = await readyForMerge(b, F);
  commitFile(wt, 'a', 'a\nbranch\n', 'branch work');
  b.origins.web.bobPushes('a', 'a\nbob\n', 'Bob on main');

  const result = await runMerge(b.ctx, F, [
    // The agent writes the resolution in the worktree and commits the merge.
    [
      '^Resolve the merge conflicts',
      ["run: [sh, -c, 'echo resolved > a && git add a && git commit -q --no-edit']", 'result: { outcome: success }'],
    ],
    ['^Review the conflict resolution', ['result: { outcome: success, findings: [] }']],
    ['^Verify', ['result: { outcome: success, answers: [] }']],
    TRIAGE,
  ]);
  assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' });
  const review = 'merge_unit/resolution_review';
  assert.deepEqual(boxes(b.ctx, F), [
    'merge_unit/join failure',
    'merge_unit/resolve_conflict success',
    'merge_unit/test_resolution success',
    `${review}/resolution_round success`,
    `${review}/resolution_correctness success`,
    `${review}/resolution_verify success`,
    `${review}/findings_closed success`,
    'merge_unit/test_merge success',
    ...MERGED,
    END,
    'set_tasks_refined success',
    'triage success',
    'deferred_closed success',
    'close_stories success',
  ]);

  // origin's base is one merge commit of the joined base tip and the branch tip, with the branch tip's tree.
  const main = b.origins.web.path;
  const state = stateOf(b.ctx, F);
  const merged = onOrigin(main, 'refs/heads/main');
  assert.deepEqual(state.merged, { web: merged });
  git(main, 'fetch', '-q', 'origin');
  const [first, second] = git(main, 'rev-parse', `${merged}^1`, `${merged}^2`).split('\n');
  assert.equal(first, state.joined.web);
  assert.equal(git(main, 'rev-parse', `${merged}^{tree}`), git(main, 'rev-parse', `${second}^{tree}`));
  assert.equal(git(main, 'show', `${merged}:a`), 'resolved');
  // The branch tip is the agent's resolution: the merge of the base tip into the branch work.
  assert.equal(git(main, 'rev-parse', `${second}^2`), state.joined.web);

  // origin has the annotated tag with the feature's id on the merge commit, and the manifest lists web.
  assert.equal(onOrigin(main, `refs/tags/${F}^{}`), merged);
  assert.equal(git(main, 'cat-file', '-t', onOrigin(main, `refs/tags/${F}`)), 'tag');
  const manifest = JSON.parse(readFileSync(join(b.ctx.backlogDir, 'releases', `${F}.json`), 'utf8'));
  assert.deepEqual(Object.keys(manifest).sort(), ['change', 'date', 'release', 'repos', 'title']);
  assert.equal(manifest.release, F);
  assert.equal(manifest.title, 'feature 1');
  assert.deepEqual(manifest.repos, { web: merged });

  assertCleaned(b, F);
});

test('a loose story merges clean with no tag and no release manifest, and its triage box starts', async () => {
  const b = await prepareBacklog({ stages: stages(), deployable: ['web'], sections: [DEFERRED] });
  const { worktree_path: wt } = await readyForMerge(b, b.id);
  commitFile(wt, 'b', 'b\n', 'branch work');

  const result = await runMerge(b.ctx, b.id, [TRIAGE]);
  assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' });
  assert.deepEqual(boxes(b.ctx, b.id), [
    'merge_unit/join success',
    'merge_unit/test_merge success',
    'merge_unit/merge success',
    'merge_unit/releasable failure',
    END,
    'set_tasks_refined success',
    'triage success',
    'deferred_closed success',
  ]);
  const main = b.origins.web.path;
  assert.equal(git(main, 'ls-remote', '--tags', 'origin'), '');
  assert.equal(existsSync(join(b.ctx.backlogDir, 'releases')), false);
  assertCleaned(b, b.id);
});

test("in a merge, the steps' own commands name their box, and bl's backlog commits and scope stops name none (F-225 Decision A2)", async () => {
  const b = await prepareBacklog({ stages: stages(), deployable: ['web'], sections: [DEFERRED] });
  const { worktree_path: wt } = await readyForMerge(b, b.id);
  commitFile(wt, 'b', 'b\n', 'branch work');
  const { result, records } = await recording(() => runMerge(b.ctx, b.id, [TRIAGE]));
  assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' });
  const starts = records.filter(({ kind }) => kind === 'command_start');
  const [{ run }] = records;
  // The steps' commands: through git (join, merge, cleanup), and test_merge's test stage through
  // runPlugin and runScopedChild.
  assert.deepEqual(
    starts
      .filter(({ box }) => box !== undefined)
      .map(({ box, argv, ...r }) => [box, argv.slice(0, 2).join(' '), r.run]),
    [
      ['merge_unit/join', 'git fetch', run],
      ['merge_unit/join', 'git merge', run],
      ['merge_unit/test_merge', 'sh -c', run],
      ['merge_unit/merge', 'git push', run],
      ['merge_unit/cleanup', 'git worktree', run],
      ['merge_unit/cleanup', 'git worktree', run],
      ['merge_unit/cleanup', 'git update-ref', run],
      ['merge_unit/cleanup', 'git config', run],
    ],
  );
  // Every other command is bl's own: a backlog commit or the stop of a step's scope.
  const own = starts.filter(({ box }) => box === undefined);
  assert.ok(own.length > 0);
  for (const { argv, cwd } of own) {
    const stop = argv[0] === 'systemctl' && argv[2] === 'stop';
    assert.ok(stop || cwd === b.ctx.backlogDir, `${argv.join(' ')} in ${cwd}`);
  }
});

test('a base that moves during test_merge sends the flow from merge back to join, and the second merge lands', async () => {
  // On its first run only, the merge tests push a commit to origin's base, as another unit's merge would.
  // The marker is in the backlog's temporary root, three levels above the worktree.
  const moved =
    'test -e ../../../moved || { touch ../../../moved && ' +
    'c=$(git commit-tree origin/main^{tree} -p origin/main -m moved) && git push -q origin $c:refs/heads/main; }';
  const b = await prepareBacklog({ stages: stages(moved), sections: [DEFERRED] });
  const { worktree_path: wt } = await readyForMerge(b, b.id);
  commitFile(wt, 'b', 'b\n', 'branch work');

  const result = await runMerge(b.ctx, b.id, [TRIAGE]);
  assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' });
  assert.deepEqual(boxes(b.ctx, b.id), [
    'merge_unit/join success',
    'merge_unit/test_merge success',
    'merge_unit/merge failure',
    'merge_unit/join success',
    'merge_unit/test_merge success',
    'merge_unit/merge success',
    'merge_unit/releasable failure',
    END,
    'set_tasks_refined success',
    'triage success',
    'deferred_closed success',
  ]);
  // The second merge sits on the moved base tip, which join recorded the second time.
  const main = b.origins.web.path;
  const state = stateOf(b.ctx, b.id);
  const merged = onOrigin(main, 'refs/heads/main');
  assert.deepEqual(state.merged, { web: merged });
  git(main, 'fetch', '-q', 'origin');
  assert.equal(git(main, 'rev-parse', `${merged}^1`), state.joined.web);
  assert.equal(git(main, 'log', '-1', '--format=%s', state.joined.web), 'moved');
  assertCleaned(b, b.id);
});
