/**
 * The `fast_forward` step of `next/steps/fast-forward.js` (F-184 D5, Decision
 * A3), on a feature and its stories whose worktrees the real `prepare` step
 * cuts and whose branches the real `join` step joins.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'fs';
import { join as joinPath } from 'path';
import { prepareWorktreeOnce } from '../lib/worktree.js';
import { commitFile, git } from '../test/helpers/git.js';
import { prepareBacklog } from '../test/helpers/prepare-backlog.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { fast_forward } from './fast-forward.js';
import { STEPS } from './index.js';
import { join } from './join.js';
import { prepare } from './prepare.js';

/**
 * A feature with `stories` stories in each repo of `repos`, with the
 * worktrees of the feature and of every story cut by `prepare`.
 * @param {{ repos?: string[], stories?: number }} [options]
 */
async function childBacklog({ repos = ['web'], stories = 1 } = {}) {
  const b = await prepareBacklog({ repos, feature: repos, stories });
  const feature = /** @type {string} */ (b.feature);
  for (const id of [feature, ...b.ids]) await prepare.run(b.stepOf(id, 'prepare'), null);
  return { ...b, parent: b.itemOf(feature) };
}

/** Run the `join` step on the story `id` of `b`; it must succeed. */
const runJoin = async (/** @type {any} */ b, /** @type {string} */ id) =>
  assert.equal(await join.run(b.stepOf(id, 'join_child/join'), null), 'success');

/** Run the `fast_forward` step on the story `id` of `b`, and give its result. */
const runFastForward = async (/** @type {any} */ b, /** @type {string} */ id) =>
  await fast_forward.run(b.stepOf(id, 'join_child/fast_forward'), null);

/** The commit of the feature's branch in the repo `repo` of `b`. */
const parentTip = (/** @type {any} */ b, /** @type {string} */ repo) =>
  git(b.origins[repo].path, 'rev-parse', `refs/heads/${b.parent.branch}`);

/** The commit of `HEAD` in the worktree `wt`. */
const headOf = (/** @type {string} */ wt) => git(wt, 'rev-parse', 'HEAD');

test('the fast_forward step is in STEPS, gives success or failure, and takes no with', () => {
  assert.equal(STEPS.fast_forward, fast_forward);
  assert.deepEqual(fast_forward.outcomes, ['success', 'failure']);
  assert.equal(fast_forward.with, null);
});

test("after join, fast_forward moves the parent's branch, index and files to the child's tip in every repo", async () => {
  const b = await childBacklog({ repos: ['api', 'web'] });
  const story = b.itemOf(b.id);
  commitFile(story.worktree('api'), 'b', 'api\n', 'api work');
  commitFile(story.worktree('web'), 'b', 'web\n', 'web work');
  await runJoin(b, b.id);
  const backlog = headOf(b.ctx.backlogDir);

  assert.equal(await runFastForward(b, b.id), 'success');
  for (const repo of ['api', 'web']) {
    const wt = b.parent.worktree(repo);
    assert.equal(parentTip(b, repo), headOf(story.worktree(repo)), repo);
    assert.equal(headOf(wt), parentTip(b, repo), repo);
    assert.equal(git(wt, 'branch', '--show-current'), b.parent.branch, repo);
    assert.equal(git(wt, 'show', 'HEAD:b'), repo, repo);
    assert.equal(git(wt, 'status', '--porcelain'), '', repo);
  }
  // It commits nothing to the backlog.
  assert.equal(headOf(b.ctx.backlogDir), backlog);

  // A second fast_forward finds every repo moved: success, and nothing changes.
  const tips = { api: parentTip(b, 'api'), web: parentTip(b, 'web') };
  assert.equal(await runFastForward(b, b.id), 'success');
  assert.deepEqual({ api: parentTip(b, 'api'), web: parentTip(b, 'web') }, tips);
  assert.equal(headOf(b.ctx.backlogDir), backlog);
});

test("a parent's branch that moved after join gives failure and stays; the next join and fast_forward land the child", async () => {
  const b = await childBacklog({ stories: 2 });
  const [first, second] = b.ids;
  commitFile(b.itemOf(first).worktree('web'), 'one', '1\n', 'first story');
  commitFile(b.itemOf(second).worktree('web'), 'two', '2\n', 'second story');
  await runJoin(b, first);
  await runJoin(b, second);
  assert.equal(await runFastForward(b, first), 'success');
  const moved = parentTip(b, 'web');

  assert.deepEqual(await runFastForward(b, second), { outcome: 'failure', note: `web: ${b.parent.branch} moved` });
  assert.equal(parentTip(b, 'web'), moved);
  assert.equal(headOf(b.parent.worktree('web')), moved);

  await runJoin(b, second);
  assert.equal(await runFastForward(b, second), 'success');
  const wt = b.parent.worktree('web');
  assert.equal(parentTip(b, 'web'), headOf(b.itemOf(second).worktree('web')));
  assert.equal(git(wt, 'show', 'HEAD:one'), '1');
  assert.equal(git(wt, 'show', 'HEAD:two'), '2');
  assert.equal(git(wt, 'status', '--porcelain'), '');
});

test("fast_forward checks the parent's branch under its prepare lock", async () => {
  const b = await childBacklog();
  commitFile(b.itemOf(b.id).worktree('web'), 'b', 'b\n', 'story work');
  await runJoin(b, b.id);
  const repo_path = b.origins.web.path;
  /** @type {Promise<unknown> | undefined} */
  let ran;
  await prepareWorktreeOnce(repo_path, b.parent.branch, async () => {
    ran = runFastForward(b, b.id);
    let ended = false;
    const end = () => (ended = true);
    ran.then(end, end);
    await new Promise((done) => setTimeout(done, 300));
    assert.equal(ended, false, 'fast_forward waits for the lock');
    // Another holder of the lock moves the parent's branch before it lets go.
    commitFile(b.parent.worktree('web'), 'other', 'other\n', 'another child landed');
  });
  assert.deepEqual(await ran, { outcome: 'failure', note: `web: ${b.parent.branch} moved` });
});

test('fast_forward_repairs_or_rejects_stale_parent_worktree: a parent worktree whose index or files differ from its branch is a crash, whether the branch already moved or not', async (t) => {
  /** Each case changes the parent's worktree `wt` of `b` after the join. */
  const cases = {
    'the branch moved to the tip without the merge (index and files at the base)': (b) =>
      git(b.origins.web.path, 'update-ref', `refs/heads/${b.parent.branch}`, headOf(b.itemOf(b.id).worktree('web'))),
    'a tracked file changed, which the child does not touch': (_b, wt) => {
      const [file] = git(wt, 'ls-files').split('\n');
      writeFileSync(joinPath(wt, file), 'not committed\n');
    },
    'a staged new file, which the child does not touch': (_b, wt) => {
      writeFileSync(joinPath(wt, 'staged'), 'staged\n');
      git(wt, 'add', 'staged');
    },
  };
  for (const [name, change] of Object.entries(cases)) {
    await t.test(name, async () => {
      const b = await childBacklog();
      commitFile(b.itemOf(b.id).worktree('web'), 'b', 'b\n', 'story work');
      await runJoin(b, b.id);
      const wt = b.parent.worktree('web');
      change(b, wt);
      const before = parentTip(b, 'web');
      await assert.rejects(runFastForward(b, b.id), {
        message: new RegExp(
          `^web: the index or the files of the parent's worktree ${wt} differ from ${b.parent.branch}, so fast_forward cannot move it: .+`,
        ),
      });
      assert.equal(parentTip(b, 'web'), before);
    });
  }
});

test('fast_forward_rejects_hidden_tracked_changes: a change that git status does not show is a crash, on the first move and on the retry', async (t) => {
  /** Each way hides a change to the tracked file `file` of the parent's worktree `wt` from `git status`. */
  const hiders = {
    'skip-worktree': {
      hide: (/** @type {string} */ wt, /** @type {string} */ file) => git(wt, 'update-index', '--skip-worktree', file),
      says: 'flags files that git status skips',
    },
    'assume-unchanged': {
      hide: (/** @type {string} */ wt, /** @type {string} */ file) =>
        git(wt, 'update-index', '--assume-unchanged', file),
      says: 'flags files that git status skips',
    },
    'an fsmonitor hook that reports nothing changed': {
      hide: (/** @type {string} */ wt) => {
        const hook = joinPath(mkTempDir('bl-fsmonitor-'), 'fsmonitor.sh');
        writeFileSync(hook, '#!/bin/sh\nprintf "token\\0"\n', { mode: 0o755 });
        git(wt, 'config', 'core.fsmonitor', hook);
        // The first status takes the hook's token; from then on git trusts the hook.
        git(wt, 'status', '--porcelain');
      },
      says: 'differ from',
    },
  };
  for (const [how, { hide, says }] of Object.entries(hiders)) {
    for (const when of ['first move', 'retry after the move']) {
      await t.test(`${how}, ${when}`, async () => {
        const b = await childBacklog();
        commitFile(b.itemOf(b.id).worktree('web'), 'b', 'b\n', 'story work');
        await runJoin(b, b.id);
        if (when !== 'first move') assert.equal(await runFastForward(b, b.id), 'success');
        const wt = b.parent.worktree('web');
        const [file] = git(wt, 'ls-files').split('\n');
        hide(wt, file);
        writeFileSync(joinPath(wt, file), 'not committed\n');
        assert.equal(git(wt, 'status', '--porcelain', '--untracked-files=no'), '', `${how} hides the change`);
        const before = parentTip(b, 'web');
        await assert.rejects(runFastForward(b, b.id), {
          message: new RegExp(
            `^web: the index (?:or the files )?of the parent's worktree ${wt} ${says}.*, so fast_forward cannot move it: .+`,
          ),
        });
        assert.equal(parentTip(b, 'web'), before);
      });
    }
  }
});

test('each crash names the repo or the worktree', async (t) => {
  await t.test('a repo with no joined entry', async () => {
    const b = await childBacklog();
    await assert.rejects(runFastForward(b, b.id), { message: 'web: no joined base tip; fast_forward runs after join' });
  });

  await t.test("a parent's worktree whose HEAD is not the parent's branch", async () => {
    const b = await childBacklog();
    commitFile(b.itemOf(b.id).worktree('web'), 'b', 'b\n', 'story work');
    await runJoin(b, b.id);
    const wt = b.parent.worktree('web');
    git(wt, 'switch', '-q', '--detach');
    const before = parentTip(b, 'web');
    await assert.rejects(runFastForward(b, b.id), {
      message: `web: the parent's worktree ${wt} is not on ${b.parent.branch}, so fast_forward cannot move it`,
    });
    assert.equal(parentTip(b, 'web'), before);
  });

  await t.test("an untracked file in the parent's worktree that blocks the merge", async () => {
    const b = await childBacklog();
    commitFile(b.itemOf(b.id).worktree('web'), 'c', 'story\n', 'story work');
    await runJoin(b, b.id);
    const wt = b.parent.worktree('web');
    writeFileSync(joinPath(wt, 'c'), 'not committed\n');
    const before = parentTip(b, 'web');
    await assert.rejects(runFastForward(b, b.id), {
      message: new RegExp(`^web: git merge --ff-only [0-9a-f]{40} in ${wt}: .*would be overwritten`, 's'),
    });
    assert.equal(parentTip(b, 'web'), before);
  });

  await t.test('an item that is no child', async () => {
    const b = await prepareBacklog();
    await prepare.run(b.stepOf(b.id, 'prepare'), null);
    await assert.rejects(runFastForward({ ...b, parent: null }, b.id), {
      message: `fast_forward moves a parent's branch, and ${b.id} has no parent`,
    });
  });
});
