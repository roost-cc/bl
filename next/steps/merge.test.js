/**
 * The `merge` step of `next/steps/merge.js` (F-183, "`merge`", Decisions A2 and A8),
 * on worktrees that the real `prepare` step cuts and the real `join` step
 * joins, with a bare `origin`. Bob pushes to the base `main` from another
 * clone of `origin` to move it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'fs';
import { join as joinPath } from 'path';
import { readState } from '../store/item-json.js';
import { existingItem } from '../store/items.js';
import { withEnv } from '../test/helpers/env.js';
import { commitFile, git, gitBefore } from '../test/helpers/git.js';
import { prepareBacklog } from '../test/helpers/prepare-backlog.js';
import { boxMessages } from '../test/helpers/recording.js';
import { STEPS } from './index.js';
import { join } from './join.js';
import { merge } from './merge.js';
import { prepare } from './prepare.js';
import { commitState } from './state-fields.js';

/** A backlog whose story's worktrees are cut in each repo of `repos`. */
async function mergeBacklog(/** @type {string[]} */ repos = ['web']) {
  const b = await prepareBacklog({ repos });
  await prepare.run(stepOf(b, 'prepare'), null);
  return b;
}

/**
 * A step context of the story of `b` at the box `box`, whose `recordCommit`
 * adds to `commits`.
 * @param {Awaited<ReturnType<typeof prepareBacklog>>} b
 * @param {string} box
 * @param {Array<{ repo: string, sha: string }>} [commits]
 * @param {any} [commit]  the context's `commit`
 */
const stepOf = (b, box, commits = [], commit = b.commit) =>
  b.stepOf(b.id, box, { commit, recordCommit: (/** @type {{ repo: string, sha: string }} */ c) => commits.push(c) });

/** Run the `join` step on the story of `b`; it must succeed. */
const runJoin = async (/** @type {any} */ b) =>
  assert.equal(await join.run(stepOf(b, 'merge_unit/join'), null), 'success');

/** Run the `merge` step on the story of `b`. Give its result and the commits it recorded. */
async function runMerge(/** @type {any} */ b, /** @type {any} */ commit = b.commit) {
  /** @type {Array<{ repo: string, sha: string }>} */
  const commits = [];
  const result = await merge.run(stepOf(b, 'merge_unit/merge', commits, commit), null);
  return { result, commits };
}

/** The story's `state.json` in `b`. */
const stateOf = (/** @type {any} */ b) =>
  /** @type {{ joined?: Record<string, string>, merged?: Record<string, string> }} */ (
    readState(b.ctx, existingItem(b.ctx, b.id))
  );

/** The commit of `main` on the `origin` of `repo` in `b`. */
const originMain = (/** @type {any} */ b, /** @type {string} */ repo) =>
  git(b.origins[repo].path, 'ls-remote', 'origin', 'refs/heads/main').split('\t')[0];

test('the merge step is in STEPS, gives success or failure, and takes no with', () => {
  assert.equal(STEPS.merge, merge);
  assert.deepEqual(merge.outcomes, ['success', 'failure']);
  assert.equal(merge.with, null);
});

test('merge pushes a merge commit of the joined base tip and the branch tip with the tested tree, and records it', async () => {
  const b = await mergeBacklog(['api', 'web']);
  const wt = b.worktree('web');
  commitFile(wt, 'b', 'b\n', 'branch work');
  b.origins.web.bobPushes('c', 'c\n', 'Bob on main');
  await runJoin(b);
  const { joined = {} } = stateOf(b);
  const tested = git(wt, 'rev-parse', 'HEAD');
  const api = originMain(b, 'api');

  const { result, commits } = await runMerge(b);
  assert.equal(result, 'success');
  const pushed = originMain(b, 'web');
  assert.equal(git(wt, 'rev-parse', `${pushed}^1`), joined.web);
  assert.equal(git(wt, 'rev-parse', `${pushed}^2`), tested);
  assert.equal(git(wt, 'rev-parse', `${pushed}^{tree}`), git(wt, 'rev-parse', `${tested}^{tree}`));
  assert.equal(git(wt, 'log', '-1', '--format=%s', pushed), `Merge branch '${b.branch}' into main (${b.id})`);
  // The worktree stays on the tested tip, and api, whose branch tip is its base tip, is skipped.
  assert.equal(git(wt, 'rev-parse', 'HEAD'), tested);
  assert.equal(git(wt, 'status', '--porcelain'), '');
  assert.equal(originMain(b, 'api'), api);
  assert.deepEqual(stateOf(b).merged, { web: pushed });
  assert.deepEqual(commits, [{ repo: 'web', sha: pushed }]);
  assert.equal(git(b.ctx.backlogDir, 'log', '-1', '--format=%s'), `${b.id}: merged`);
});

test('a repo whose branch tip is its joined base tip is skipped: no push, and an earlier merged entry stays', async () => {
  const b = await mergeBacklog();
  await runJoin(b);
  const earlier = 'e'.repeat(40);
  await commitState(/** @type {any} */ ({ ...b.ctx, id: b.id, commit: b.commit }), 'merged', () => ({
    merged: { web: earlier },
  }));
  const before = originMain(b, 'web');
  assert.deepEqual(await runMerge(b), { result: 'success', commits: [] });
  assert.equal(originMain(b, 'web'), before);
  assert.deepEqual(stateOf(b).merged, { web: earlier });
});

test('merge_rejects_every_moved_base_tip: an advanced, deleted or rolled-back base gives failure and stays as it is', async () => {
  /** @type {Record<string, (b: any, origin: string, tip: string) => void>} */
  const moves = {
    advanced: (b) => b.origins.web.bobPushes('d', 'd\n', 'Bob on main again'),
    deleted: (_b, origin) => git(origin, 'update-ref', '-d', 'refs/heads/main'),
    'rolled-back': (_b, origin, tip) => git(origin, 'update-ref', 'refs/heads/main', `${tip}^1`),
  };
  for (const [name, move] of Object.entries(moves)) {
    const b = await mergeBacklog();
    commitFile(b.worktree('web'), 'b', 'b\n', 'branch work');
    b.origins.web.bobPushes('c', 'c\n', 'Bob on main');
    await runJoin(b);
    const origin = git(b.origins.web.path, 'remote', 'get-url', 'origin');
    move(b, origin, /** @type {string} */ (stateOf(b).joined?.web));
    const moved = git(origin, 'for-each-ref', '--format=%(objectname)', 'refs/heads/main');
    assert.deepEqual(await runMerge(b), { result: { outcome: 'failure', note: 'web: main moved' }, commits: [] }, name);
    assert.equal(git(origin, 'for-each-ref', '--format=%(objectname)', 'refs/heads/main'), moved, name);
    assert.equal(stateOf(b).merged, undefined, name);
  }
});

test('merge_recovers_pushed_commit_after_state_failure: a retry records the merge commit that this unit pushed, also when the base advanced past it', async () => {
  for (const advanced of [false, true]) {
    for (const nth of [1, 2]) {
      const failed = nth === 1 ? 'api' : 'web';
      const name = `${nth === 1 ? "the first repo's" : "a later repo's"} merged commit fails${advanced ? ', then Bob pushes on top' : ''}`;
      const b = await mergeBacklog(['api', 'web']);
      for (const repo of ['api', 'web']) commitFile(b.worktree(repo), 'b', 'b\n', `${repo} work`);
      await runJoin(b);
      let calls = 0;
      const failing = async (/** @type {string} */ message, /** @type {any} */ fn) => {
        if (message === 'merged' && ++calls === nth) throw new Error('injected state commit failure');
        return b.commit(message, fn);
      };
      await assert.rejects(runMerge(b, failing), /injected state commit failure/, name);
      const own = originMain(b, failed);
      // Bob's commit is made in another clone, so the worktree has its object only after a fetch.
      if (advanced) b.origins[failed].bobPushes('d', 'd\n', 'Bob on main');
      const api = originMain(b, 'api');
      // A second later, `commit-tree` makes another merge commit than the one on origin.
      await new Promise((resolve) => setTimeout(resolve, 1100));
      const { result, commits } = await runMerge(b);
      assert.equal(result, 'success', name);
      assert.equal(originMain(b, 'api'), api, `${name}: the retry pushes no second merge commit`);
      const merged = { api: failed === 'api' ? own : api, web: failed === 'web' ? own : originMain(b, 'web') };
      if (advanced) assert.notEqual(originMain(b, failed), own, `${name}: Bob's commit is the base tip`);
      assert.deepEqual(stateOf(b).merged, merged, `${name}: release finds both merge commits`);
      assert.deepEqual(
        commits,
        [
          { repo: 'api', sha: merged.api },
          { repo: 'web', sha: merged.web },
        ],
        name,
      );
    }
  }
});

test('merge records its merge commit when origin takes the push and git reports a failure, also when the base advanced past it; a merge with another tree is a moved base', async () => {
  for (const advanced of [false, true]) {
    const name = advanced ? 'then Bob pushes on top' : 'the base tip is the merge commit';
    const b = await mergeBacklog();
    const wt = b.worktree('web');
    commitFile(wt, 'b', 'b\n', 'branch work');
    await runJoin(b);
    const hooks = joinPath(b.root, 'hooks');
    mkdirSync(hooks);
    // The hook pushes the merge commit itself (stdin: local ref, local sha, remote ref, remote sha), then fails.
    // When the base advanced, it also pushes Bob's commit on top of the merge commit.
    const bob = advanced
      ? 'top=$(git commit-tree "$lsha^{tree}" -p "$lsha" -m "Bob on main")\n' +
        'git -c core.hooksPath=/dev/null push -q "$1" "$top:$rref"\n'
      : '';
    const hook =
      '#!/bin/sh\nunset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE\nread lref lsha rref rsha\n' +
      `git -c core.hooksPath=/dev/null push -q --force "$1" "$lsha:$rref"\n${bob}exit 1\n`;
    writeFileSync(joinPath(hooks, 'pre-push'), hook, { mode: 0o755 });
    git(b.origins.web.path, 'config', 'core.hooksPath', hooks);
    const { result, commits } = await runMerge(b);
    assert.equal(result, 'success', name);
    const pushed = advanced ? git(wt, 'rev-parse', `${originMain(b, 'web')}^1`) : originMain(b, 'web');
    assert.equal(git(wt, 'rev-parse', `${pushed}^1`), stateOf(b).joined?.web, name);
    assert.deepEqual(stateOf(b).merged, { web: pushed }, name);
    assert.deepEqual(commits, [{ repo: 'web', sha: pushed }], name);
  }

  // Parents B and T with B's tree is not this unit's merge commit.
  const c = await mergeBacklog();
  commitFile(c.worktree('web'), 'b', 'b\n', 'branch work');
  await runJoin(c);
  const tip = /** @type {string} */ (stateOf(c).joined?.web);
  const head = git(c.worktree('web'), 'rev-parse', 'HEAD');
  const other = git(c.worktree('web'), 'commit-tree', `${tip}^{tree}`, '-p', tip, '-p', head, '-m', 'another merge');
  git(c.worktree('web'), 'push', '-q', 'origin', `${other}:refs/heads/main`);
  assert.deepEqual(await runMerge(c), { result: { outcome: 'failure', note: 'web: main moved' }, commits: [] });
  assert.equal(originMain(c, 'web'), other);
  assert.equal(stateOf(c).merged, undefined);
});

/**
 * A backlog with two repos whose `merged` commit for the `nth` repo failed after the push: that repo's base on
 * `origin` is its own merge commit, and `merged` has no entry for it. Give the backlog and the failed repo.
 */
async function pushedButUnrecorded(/** @type {number} */ nth) {
  const b = await mergeBacklog(['api', 'web']);
  for (const repo of ['api', 'web']) commitFile(b.worktree(repo), 'b', 'b\n', `${repo} work`);
  await runJoin(b);
  let calls = 0;
  const failing = async (/** @type {string} */ message, /** @type {any} */ fn) => {
    if (message === 'merged' && ++calls === nth) throw new Error('injected state commit failure');
    return b.commit(message, fn);
  };
  await assert.rejects(runMerge(b, failing), /injected state commit failure/);
  // A second later, `commit-tree` makes another merge commit than the one on origin.
  await new Promise((resolve) => setTimeout(resolve, 1100));
  return { b, failed: nth === 1 ? 'api' : 'web' };
}

test('merge_finds_own_commit_when_base_is_rewritten_before_fetch: Bob rewrites the base between the ls-remote and the fetch', async () => {
  for (const nth of [1, 2]) {
    const { b, failed } = await pushedButUnrecorded(nth);
    const own = originMain(b, failed);
    b.origins[failed].bobPushes('d', 'd\n', 'Bob on main');
    const origin = git(b.origins[failed].path, 'remote', 'get-url', 'origin');
    // origin serves `ls-remote` (call 1) and then the fetch (call 2); before call 2, Bob amends their commit.
    const script = joinPath(b.root, 'upload-pack.sh');
    const count = joinPath(b.root, 'calls');
    writeFileSync(
      script,
      `#!/bin/sh\nn=$(cat '${count}' 2>/dev/null || echo 0); n=$((n+1)); echo $n > '${count}'\n` +
        `if [ $n = 2 ]; then\n` +
        `  new=$(git --git-dir='${origin}' commit-tree 'main^{tree}' -p ${own} -m 'Bob on main, amended')\n` +
        `  git --git-dir='${origin}' update-ref refs/heads/main $new\nfi\nexec git-upload-pack "$@"\n`,
      { mode: 0o755 },
    );
    git(b.origins[failed].path, 'config', 'remote.origin.uploadpack', script);
    const { result } = await runMerge(b);
    assert.equal(result, 'success', `repo ${nth}`);
    assert.notEqual(originMain(b, failed), own, `repo ${nth}: the amended commit is the base tip`);
    assert.equal(stateOf(b).merged?.[failed], own, `repo ${nth}: merged has the pushed commit`);
  }
});

test("merge_finds_own_commit_after_concurrent_fetch: another fetch between the step's fetch and its search changes nothing", async () => {
  for (const nth of [1, 2]) {
    const { b, failed } = await pushedButUnrecorded(nth);
    const own = originMain(b, failed);
    // Another fetch in the worktree, just before each search, gets a branch that is still at B.
    for (const repo of ['api', 'web']) {
      const origin = git(b.origins[repo].path, 'remote', 'get-url', 'origin');
      git(origin, 'update-ref', 'refs/heads/other', /** @type {string} */ (stateOf(b).joined?.[repo]));
    }
    const bin = gitBefore('log', 'git fetch -q origin other || exit $?');
    const { result } = await withEnv({ PATH: `${bin}:${process.env.PATH}` }, () => runMerge(b));
    assert.equal(result, 'success', `repo ${nth}`);
    assert.equal(stateOf(b).merged?.[failed], own, `repo ${nth}: merged has the pushed commit`);
  }
});

test('merge_failed_base_search_is_a_crash: a git log that fails is not a moved base', async () => {
  for (const nth of [1, 2]) {
    const { b, failed } = await pushedButUnrecorded(nth);
    const own = originMain(b, failed);
    // A configuration value that only `git log` reads.
    git(b.origins[failed].path, 'config', 'log.date', 'bogus');
    await assert.rejects(runMerge(b), { message: new RegExp(`^${failed}: git log `) }, `repo ${nth}`);
    assert.equal(stateOf(b).merged?.[failed], undefined, `repo ${nth}`);
    git(b.origins[failed].path, 'config', '--unset', 'log.date');
    assert.equal((await runMerge(b)).result, 'success', `repo ${nth}`);
    assert.equal(stateOf(b).merged?.[failed], own, `repo ${nth}: the retry after the fix records it`);
  }
});

test('a push that a pre-push hook refuses while the base is unchanged is a crash with the hook stderr', async () => {
  const b = await mergeBacklog();
  commitFile(b.worktree('web'), 'b', 'b\n', 'branch work');
  await runJoin(b);
  const hooks = joinPath(b.root, 'hooks');
  mkdirSync(hooks);
  writeFileSync(joinPath(hooks, 'pre-push'), '#!/bin/sh\necho the hook says no >&2\nexit 1\n', { mode: 0o755 });
  git(b.origins.web.path, 'config', 'core.hooksPath', hooks);
  const before = originMain(b, 'web');
  await assert.rejects(runMerge(b), {
    message:
      /^web: git push --force-with-lease=refs\/heads\/main:[0-9a-f]{40} origin [0-9a-f]{40}:refs\/heads\/main: .*the hook says no/s,
  });
  assert.equal(originMain(b, 'web'), before);
  assert.equal(stateOf(b).merged, undefined);
});

test('a branch tip that does not contain the joined base tip, and a repo with no joined entry, are crashes that name the repo', async () => {
  const b = await mergeBacklog();
  const wt = b.worktree('web');
  commitFile(wt, 'b', 'b\n', 'branch work');
  await assert.rejects(runMerge(b), { message: 'web: no joined base tip; merge runs after join' });

  const work = git(wt, 'rev-parse', 'HEAD');
  b.origins.web.bobPushes('c', 'c\n', 'Bob on main');
  await runJoin(b);
  const { joined = {} } = stateOf(b);
  git(wt, 'reset', '-q', '--hard', work);
  await assert.rejects(runMerge(b), {
    message: `web: the branch tip ${work} does not contain the joined base tip ${joined.web}`,
  });
  assert.equal(originMain(b, 'web'), joined.web);
});

test('with two repos, when the second base moved, the first merged entry is committed before the failure', async () => {
  const b = await mergeBacklog(['api', 'web']);
  commitFile(b.worktree('api'), 'b', 'b\n', 'api work');
  commitFile(b.worktree('web'), 'b', 'b\n', 'web work');
  await runJoin(b);
  b.origins.web.bobPushes('c', 'c\n', 'Bob on main');
  const { result, commits } = await runMerge(b);
  assert.deepEqual(result, { outcome: 'failure', note: 'web: main moved' });
  const api = originMain(b, 'api');
  assert.deepEqual(commits, [{ repo: 'api', sha: api }]);
  assert.deepEqual(stateOf(b).merged, { api });
  assert.equal(git(b.ctx.backlogDir, 'log', '-1', '--format=%s'), `${b.id}: merged`);
});

test('merge reports each repo that it pushes, with the commit and the base, and each repo with nothing to merge (F-225 D12)', async () => {
  const b = await mergeBacklog(['api', 'docs', 'web']);
  commitFile(b.worktree('api'), 'b', 'b\n', 'api work');
  commitFile(b.worktree('web'), 'b', 'b\n', 'web work');
  await runJoin(b);
  const { result, messages } = await boxMessages(() => runMerge(b));
  assert.equal(result.result, 'success');
  assert.deepEqual(messages, [
    `api: pushed ${originMain(b, 'api').slice(0, 12)} to main`,
    'docs: nothing to merge',
    `web: pushed ${originMain(b, 'web').slice(0, 12)} to main`,
  ]);
});

test('merge reports no push that git refused: a moved base and a refusing hook give no message for that repo', async () => {
  const moved = await mergeBacklog(['api', 'web']);
  commitFile(moved.worktree('api'), 'b', 'b\n', 'api work');
  commitFile(moved.worktree('web'), 'b', 'b\n', 'web work');
  await runJoin(moved);
  moved.origins.web.bobPushes('c', 'c\n', 'Bob on main');
  const first = await boxMessages(() => runMerge(moved));
  assert.deepEqual(first.result.result, { outcome: 'failure', note: 'web: main moved' });
  assert.deepEqual(first.messages, [`api: pushed ${originMain(moved, 'api').slice(0, 12)} to main`]);

  const refused = await mergeBacklog();
  commitFile(refused.worktree('web'), 'b', 'b\n', 'branch work');
  await runJoin(refused);
  const hooks = joinPath(refused.root, 'hooks');
  mkdirSync(hooks);
  writeFileSync(joinPath(hooks, 'pre-push'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  git(refused.origins.web.path, 'config', 'core.hooksPath', hooks);
  const second = await boxMessages(() => runMerge(refused).catch((e) => e));
  assert.match(second.result.message, /^web: git push /);
  assert.deepEqual(second.messages, []);
});
