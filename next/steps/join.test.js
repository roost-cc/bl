/**
 * The `join` step of `next/steps/join.js` (F-183, "`join`", Decision A2), on
 * worktrees that the real `prepare` step cuts, with a bare `origin`. Bob
 * pushes to the base `main` to make a conflict. The repos' `repo.regenerate`
 * runs `<root>/gen.sh` for `*.lock`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'fs';
import { join as joinPath } from 'path';
import { readState } from '../store/item-json.js';
import { existingItem } from '../store/items.js';
import { commitFile, git, tempRepo } from '../test/helpers/git.js';
import { prepareBacklog } from '../test/helpers/prepare-backlog.js';
import { boxMessages } from '../test/helpers/recording.js';
import { SHELL_PATH_NAMES, runSuggested } from '../test/helpers/shell-paths.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { STEPS } from './index.js';
import { join } from './join.js';
import { prepare } from './prepare.js';

/**
 * A backlog whose story's worktrees are cut in each repo of `repos`, whose
 * `repo.regenerate` runs `<root>/gen.sh` with the script `gen`.
 * @param {{ repos?: string[], gen?: string }} [options]
 */
async function joinBacklog({ repos = ['web'], gen = 'printf R > gen.lock' } = {}) {
  const b = await prepareBacklog({
    repos,
    stages: ["repo.regenerate: { regenerate: 'sh ../../../gen.sh', paths: ['*.lock'] }"],
  });
  writeFileSync(joinPath(b.root, 'gen.sh'), gen);
  await prepareItem(b, b.id);
  return b;
}

/**
 * Run the real `prepare` step on the item `id` of `b`, with the item's own `commit`.
 * @param {Awaited<ReturnType<typeof prepareBacklog>>} b
 * @param {string} id
 */
const prepareItem = async (b, id) => await prepare.run(b.stepOf(id, 'prepare'), null);

/**
 * Run the `join` step on the story of `b`. Give its result, and the blocks it
 * staged for `change.md`.
 * @param {Awaited<ReturnType<typeof prepareBacklog>>} b
 */
async function runJoin(b) {
  /** @type {Array<(w: any) => void>} */
  const staged = [];
  const step = b.stepOf(b.id, 'merge_unit/join', { stage: (/** @type {(w: any) => void} */ fn) => staged.push(fn) });
  const result = await join.run(step, null);
  /** @type {string[]} */
  const blocks = [];
  for (const fn of staged)
    fn({ change: (/** @type {string} */ _unit, /** @type {string} */ block) => blocks.push(block) });
  return { result, blocks };
}

/** The `joined` of the story's `state.json` in `b`. */
const joinedOf = (/** @type {any} */ b) =>
  /** @type {{ joined?: unknown }} */ (readState(b.ctx, existingItem(b.ctx, b.id))).joined;

/** The commit of `main` on the `origin` of `repo` in `b`. */
const originMain = (/** @type {any} */ b, /** @type {string} */ repo) =>
  git(b.origins[repo].path, 'ls-remote', 'origin', 'refs/heads/main').split('\t')[0];

/** Whether a merge is in progress in the worktree `wt`. */
const merging = (/** @type {string} */ wt) => {
  try {
    git(wt, 'rev-parse', '-q', '--verify', 'MERGE_HEAD');
    return true;
  } catch {
    return false;
  }
};

test('the join step is in STEPS, gives success or failure, and takes no with', () => {
  assert.equal(STEPS.join, join);
  assert.deepEqual(join.outcomes, ['success', 'failure']);
  assert.equal(join.with, null);
});

test('a clean merge, and then an already up-to-date one, gives success and records the base tip of every repo', async () => {
  const b = await joinBacklog({ repos: ['api', 'web'] });
  commitFile(b.worktree('web'), 'b', 'b\n', 'branch work');
  b.origins.web.bobPushes('c', 'c\n', 'Bob on main');
  const before = git(b.worktree('web'), 'rev-parse', 'HEAD');
  assert.deepEqual(await runJoin(b), { result: 'success', blocks: [] });
  const tips = { api: originMain(b, 'api'), web: originMain(b, 'web') };
  assert.deepEqual(joinedOf(b), tips);
  // web gets a merge commit of the branch and B; api's branch has nothing new, so it stays.
  const wt = b.worktree('web');
  assert.equal(git(wt, 'rev-parse', 'HEAD^1'), before);
  assert.equal(git(wt, 'rev-parse', 'HEAD^2'), tips.web);
  assert.equal(git(wt, 'log', '-1', '--format=%s'), `Merge origin/main into ${b.branch} (${b.id})`);
  assert.equal(git(wt, 'show', 'HEAD:c'), 'c');
  assert.equal(git(b.worktree('api'), 'rev-parse', 'HEAD'), tips.api);
  assert.equal(git(b.ctx.backlogDir, 'log', '-1', '--format=%s'), `${b.id}: joined`);

  const head = git(wt, 'rev-parse', 'HEAD');
  assert.deepEqual(await runJoin(b), { result: 'success', blocks: [] });
  assert.equal(git(wt, 'rev-parse', 'HEAD'), head);
  assert.deepEqual(joinedOf(b), tips);
});

test("a child's join merges its parent's local branch with no fetch, and records its tip (F-184 D4)", async () => {
  const b = await prepareBacklog({ feature: ['web'] });
  const feature = b.itemOf(/** @type {string} */ (b.feature));
  await prepareItem(b, /** @type {string} */ (b.feature));
  await prepareItem(b, b.id);
  const wt = b.worktree('web');
  commitFile(wt, 'b', 'b\n', 'story work');
  // The feature's branch moves after the story's prepare, and origin cannot be reached: a fetch would fail.
  commitFile(feature.worktree('web'), 'f', 'f\n', 'another story landed');
  git(b.origins.web.path, 'remote', 'set-url', 'origin', joinPath(b.root, 'gone'));
  const before = git(wt, 'rev-parse', 'HEAD');
  const tip = git(feature.worktree('web'), 'rev-parse', 'HEAD');

  assert.deepEqual(await runJoin(b), { result: 'success', blocks: [] });
  assert.deepEqual(joinedOf(b), { web: tip });
  assert.equal(git(wt, 'rev-parse', 'HEAD^1'), before);
  assert.equal(git(wt, 'rev-parse', 'HEAD^2'), tip);
  assert.equal(git(wt, 'log', '-1', '--format=%s'), `Merge ${feature.branch} into ${b.branch} (${b.id})`);
  assert.equal(git(wt, 'show', 'HEAD:f'), 'f');
});

test('a conflict in a path that repo.regenerate owns is regenerated and the merge is committed', async () => {
  const b = await joinBacklog();
  const wt = b.worktree('web');
  commitFile(wt, 'gen.lock', 'x\n', 'branch lock');
  b.origins.web.bobPushes('gen.lock', 'y\n', 'Bob lock');
  const before = git(wt, 'rev-parse', 'HEAD');
  assert.deepEqual(await runJoin(b), { result: 'success', blocks: [] });
  assert.equal(merging(wt), false);
  assert.equal(git(wt, 'status', '--porcelain'), '');
  assert.equal(git(wt, 'rev-parse', 'HEAD^1'), before);
  assert.equal(git(wt, 'rev-parse', 'HEAD^2'), originMain(b, 'web'));
  assert.equal(git(wt, 'show', 'HEAD:gen.lock'), 'R');
  assert.deepEqual(joinedOf(b), { web: originMain(b, 'web') });
});

test('a conflict that is left gives failure with the merge in progress, joined, a note and a change.md block', async () => {
  const b = await joinBacklog();
  const wt = b.worktree('web');
  commitFile(wt, 'gen.lock', 'x\n', 'branch lock');
  commitFile(wt, 'a', 'branch a\n', 'branch a');
  b.origins.web.bobPushes('gen.lock', 'y\n', 'Bob lock');
  b.origins.web.bobPushes('a', 'Bob a\n', 'Bob a');
  const { result, blocks } = await runJoin(b);
  assert.deepEqual(result, { outcome: 'failure', note: 'web: 1 path left to resolve' });
  assert.equal(merging(wt), true);
  assert.deepEqual(joinedOf(b), { web: originMain(b, 'web') });
  assert.deepEqual(blocks, [
    [
      '## merge_unit/join: web',
      'Regenerated by `repo.regenerate`; do not merge by hand:\n\n- `gen.lock`',
      'Left to resolve:\n\n- `a`',
    ].join('\n\n'),
  ]);
  // The regenerated path is staged; the one left keeps its markers.
  assert.equal(git(wt, 'show', ':gen.lock'), 'R');
  assert.notEqual(git(wt, 'ls-files', '-u', '--', 'a'), '');

  // A second join finds the merge in progress: a crash that names the repo and the command that aborts it.
  await assert.rejects(runJoin(b), {
    message: `web: a merge is in progress in ${wt}; run \`git -C ${wt} merge --abort\` first`,
  });
});

test('a regenerate command that fails is no crash: its paths stay conflicted, with its failure summary', async () => {
  const b = await joinBacklog({ repos: ['api', 'web'], gen: 'echo the generator broke >&2; exit 2' });
  const wt = b.worktree('web');
  commitFile(wt, 'gen.lock', 'x\n', 'branch lock');
  b.origins.web.bobPushes('gen.lock', 'y\n', 'Bob lock');
  const { result, blocks } = await runJoin(b);
  assert.deepEqual(result, { outcome: 'failure', note: 'web: 1 path left to resolve' });
  assert.equal(merging(wt), true);
  assert.notEqual(git(wt, 'ls-files', '-u', '--', 'gen.lock'), '');
  assert.deepEqual(joinedOf(b), { api: originMain(b, 'api'), web: originMain(b, 'web') });
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0], '## merge_unit/join: web\n\nLeft to resolve:\n\n- `gen.lock`');
  assert.match(blocks[1], /^## merge_unit\/join: web\n\nThe command `sh \.\.\/\.\.\/\.\.\/gen\.sh` exited 2\.\n\n/);
  assert.match(blocks[1], /the generator broke/);
});

test('an item with no repo contexts gives success and commits nothing', async () => {
  // A story with no repos: prepare has not run, so state.json has no bases.
  const b = await prepareBacklog({ story: [] });
  const head = git(b.ctx.backlogDir, 'rev-parse', 'HEAD');
  assert.deepEqual(await runJoin(b), { result: 'success', blocks: [] });
  assert.equal(git(b.ctx.backlogDir, 'rev-parse', 'HEAD'), head);
  assert.equal(joinedOf(b), undefined);
});

test('join_quotes_merge_abort_command_for_valid_worktree_paths: the command that the crash names aborts the merge in that worktree', async () => {
  for (const name of SHELL_PATH_NAMES) {
    const root = mkTempDir('bl-join-quote-');
    // A repo whose name the glob `star*` matches too, so an unquoted path would give git two paths.
    tempRepo('web', joinPath(root, 'starX'));
    const repo = tempRepo('web', joinPath(root, name));
    const wt = repo.worktree_path;
    writeFileSync(joinPath(wt, '.git', 'MERGE_HEAD'), `${git(wt, 'rev-parse', 'HEAD')}\n`);
    const crash = await join.run(/** @type {any} */ ({ repos: [repo] }), null).then(
      () => assert.fail(`${name}: join must crash`),
      (/** @type {Error} */ error) => error.message,
    );
    const command = /run `(.+)` first$/.exec(crash)?.[1];
    assert.ok(command !== undefined, `${name}: ${crash}`);
    runSuggested(command, root);
    assert.equal(merging(wt), false, `${name}: the merge is aborted`);
  }
});

test('a merge that fails with no unmerged entries is a crash', async () => {
  const b = await joinBacklog();
  const wt = b.worktree('web');
  // An untracked file that the merge would overwrite.
  writeFileSync(joinPath(wt, 'c'), 'mine\n');
  b.origins.web.bobPushes('c', 'c\n', 'Bob on main');
  await assert.rejects(runJoin(b), {
    message:
      /^web: git merge -m Merge origin\/main into \S+ \(S-1\) [0-9a-f]{40}: .*untracked working tree files would be overwritten/s,
  });
  assert.equal(merging(wt), false);
  assert.equal(joinedOf(b), undefined);
});

test('join reports each repo that it joined, with the ref and the base tip, and none whose paths are left (F-225 D12)', async () => {
  const b = await joinBacklog({ repos: ['api', 'web'] });
  commitFile(b.worktree('web'), 'gen.lock', 'x\n', 'branch lock');
  b.origins.web.bobPushes('gen.lock', 'y\n', 'Bob lock');
  const joined = await boxMessages(() => runJoin(b));
  assert.deepEqual(joined.result, { result: 'success', blocks: [] });
  assert.deepEqual(joined.messages, [
    `api: joined origin/main at ${originMain(b, 'api').slice(0, 12)}`,
    `web: joined origin/main at ${originMain(b, 'web').slice(0, 12)}`,
  ]);

  const left = await joinBacklog();
  commitFile(left.worktree('web'), 'a', 'branch a\n', 'branch a');
  left.origins.web.bobPushes('a', 'Bob a\n', 'Bob a');
  const conflicted = await boxMessages(() => runJoin(left));
  assert.deepEqual(conflicted.result.result, { outcome: 'failure', note: 'web: 1 path left to resolve' });
  assert.deepEqual(conflicted.messages, []);
});
