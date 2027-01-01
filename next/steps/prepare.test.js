/**
 * The `prepare` step of `next/steps/prepare.js`, on repos with a
 * bare `origin`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { git as gitResult } from '../lib/child.js';
import { readState } from '../store/item-json.js';
import { existingItem } from '../store/items.js';
import { storeWrite } from '../store/write.js';
import { withEnv } from '../test/helpers/env.js';
import { commitFile, git, gitBefore, REAL_GIT } from '../test/helpers/git.js';
import { goFile } from '../test/helpers/go-file.js';
import { lockWaits } from '../test/helpers/lock-announcement.js';
import { prepareBacklog } from '../test/helpers/prepare-backlog.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { waitUntil } from '../test/helpers/wait-until.js';
import { STEPS } from './index.js';
import { prepare, UNFINISHED } from './prepare.js';

/** The `bases` of the story's `state.json` in `b`. */
const basesOf = (/** @type {any} */ b) =>
  /** @type {{ bases?: Record<string, string> }} */ (readState(b.ctx, existingItem(b.ctx, b.id))).bases;

/**
 * Run the `prepare` step on the story of `backlog` with `args` and the step
 * context's `commit`, and give its result and the `bases` that `state.json`
 * then holds. It stages nothing.
 * @param {Awaited<ReturnType<typeof prepareBacklog>>} backlog
 * @param {{ base?: string }|null} [args]
 * @param {(message: string, fn: (w: any) => void) => Promise<void>} [commit]
 */
async function runPrepare(backlog, args = null, commit = backlog.commit) {
  // `backlog.ctx` first: `withStages` gives the backlog another configuration.
  const step = backlog.stepOf(backlog.id, 'prepare', {
    ...backlog.ctx,
    stage: () => assert.fail('prepare stages nothing'),
    commit,
  });
  const result = await prepare.run(step, args);
  return { result, state: { bases: basesOf(backlog) } };
}

/** The lines of the stage log of `backlog`, or `[]` before a stage ran. */
const logLines = (/** @type {{ log: string }} */ { log }) =>
  existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];

test('the prepare step is in STEPS and gives only success', () => {
  assert.equal(STEPS.prepare, prepare);
  assert.deepEqual(prepare.outcomes, ['success']);
});

test("prepare cuts the worktree from origin's default branch, or from origin/<base>, and records bases", async () => {
  const b = await prepareBacklog();
  // Origin's main is ahead of the main checkout's: the worktree starts from what the fetch brought.
  b.origins.web.bobPushes('b', 'b\n', 'b');
  assert.deepEqual(await runPrepare(b), { result: 'success', state: { bases: { web: 'main' } } });
  const wt = b.worktree('web');
  assert.equal(git(wt, 'rev-parse', 'HEAD'), git(b.origins.web.path, 'rev-parse', 'origin/main'));
  assert.equal(git(wt, 'branch', '--show-current'), b.branch);
  assert.equal(readFileSync(join(wt, 'b'), 'utf8'), 'b\n');

  const x = await prepareBacklog();
  assert.deepEqual(await runPrepare(x, { base: 'x' }), { result: 'success', state: { bases: { web: 'x' } } });
  assert.equal(git(x.worktree('web'), 'rev-parse', 'HEAD'), git(x.origins.web.path, 'rev-parse', 'origin/x'));
});

test('prepare cuts a worktree in each repo of the story', async () => {
  const b = await prepareBacklog({ repos: ['web', 'api'] });
  assert.deepEqual(await runPrepare(b), { result: 'success', state: { bases: { api: 'main', web: 'main' } } });
  for (const name of ['api', 'web']) assert.equal(git(b.worktree(name), 'branch', '--show-current'), b.branch);
  assert.deepEqual(logLines(b), ['pre api empty', 'post api files', 'pre web empty', 'post web files']);
});

test('repo.pre-checkout runs before the files exist and repo.post-checkout after; a failing stage is a crash', async () => {
  const b = await prepareBacklog();
  writeFileSync(join(b.root, 'fail'), '');
  await assert.rejects(runPrepare(b), { message: 'repo.post-checkout failed in web: post-checkout failed' });
  assert.deepEqual(logLines(b), ['pre web empty', 'post web files']);
  // The worktree whose stages did not end is gone, with the branch the prepare made; the next prepare adds both again.
  assert.equal(existsSync(b.worktree('web')), false);
  assert.equal(hasBranch(b, 'web'), false);
  rmSync(join(b.root, 'fail'));
  assert.equal((await runPrepare(b)).result, 'success');
  assert.deepEqual(logLines(b).slice(2), ['pre web empty', 'post web files']);
  assert.equal(git(b.worktree('web'), 'branch', '--show-current'), b.branch);
});

/** Whether the branch of `b` is in the main checkout of `repo`. */
const hasBranch = (/** @type {any} */ b, /** @type {string} */ repo) =>
  gitResult(b.origins[repo].path, ['rev-parse', '--verify', '-q', `refs/heads/${b.branch}`]).status === 0;

/** Whether git lists a worktree at the path of `repo`'s worktree of `b`. */
const listed = (/** @type {any} */ b, /** @type {string} */ repo) =>
  git(b.origins[repo].path, 'worktree', 'list', '--porcelain')
    .split('\n')
    .includes(`worktree ${b.worktree(repo)}`);

/**
 * `b` with `stages` over the stages of the repo `repo` (every repo when `null`).
 * @param {any} b
 * @param {Record<string, string>} stages
 * @param {string|null} [repo]
 */
function withStages(b, stages, repo = null) {
  const scope = b.ctx.config.scope.bind(b.ctx.config);
  const over = (/** @type {string|null} */ name) => {
    const value = scope(name);
    if (name === null || (repo !== null && name !== repo)) return value;
    const registry = value.plugin_registry;
    return { ...value, plugin_registry: { ...registry, stages: { ...registry.stages, ...stages } } };
  };
  return { ...b, ctx: { ...b.ctx, config: { ...b.ctx.config, scope: over } } };
}

/**
 * `b` with a checkout stage in web that holds a prepare until the test lets it go (`inWeb`), and
 * then logs as the stage of `prepareBacklog` does.
 * @param {any} b
 */
function slowWeb(b) {
  const inWeb = goFile();
  const slow = withStages(b, { 'repo.post-checkout': `${inWeb.wait}echo post {{repo}} files >> ${b.log}` }, 'web');
  return { slow, inWeb };
}

/**
 * Run `run`, and once its web stage holds it (`slowWeb`), run `other`. Let the stage go once
 * `other` announces its wait for the lock that `run` holds, and give what both gave.
 * @template A, B
 * @param {import('node:test').TestContext} t
 * @param {ReturnType<typeof goFile>} inWeb
 * @param {() => Promise<A>} run
 * @param {() => Promise<B>} other
 * @returns {Promise<[A, B]>}
 */
async function whileInWeb(t, inWeb, run, other) {
  const first = run();
  await waitUntil(() => (inWeb.started() ? true : undefined), "the first prepare in web's checkout stage");
  const { pending, announced } = lockWaits(t).start(other);
  await announced;
  inWeb.go();
  return [await first, await pending];
}

test('prepare_retries_failed_cleanup_before_reusing_worktree: a failed prepare leaves no worktree that a retry uses', async () => {
  // Each undo of a prepare that failed after it decided to add a worktree, and what is left after the
  // crash: a branch that it made, the worktree of an earlier repo, and a branch that was there.
  for (const { what, repos = ['web'], before = () => {}, failing, error, branchKept = false } of [
    {
      what: 'git worktree add fails, after it made the branch',
      before: (b) => {
        mkdirSync(b.worktree('web'), { recursive: true });
        writeFileSync(join(b.worktree('web'), 'in-the-way'), '');
      },
      failing: (b) => b,
      error: /^Error: web: git worktree add .*already exists/s,
    },
    {
      what: 'a later repo fails',
      repos: ['api', 'web'],
      failing: (b) => withStages(b, { 'repo.post-checkout': 'exit 1' }, 'web'),
      error: /^Error: repo\.post-checkout failed in web/,
    },
    {
      what: 'repo.post-checkout fails on a branch that was there',
      before: (b) => git(b.origins.web.path, 'branch', b.branch, 'origin/main'),
      failing: (b) => withStages(b, { 'repo.post-checkout': 'exit 1' }),
      error: /^Error: repo\.post-checkout failed in web/,
      branchKept: true,
    },
  ]) {
    const b = await prepareBacklog({ repos });
    before(b);
    await assert.rejects(runPrepare(failing(b)), error, what);
    for (const repo of repos) {
      assert.equal(listed(b, repo), false, `${what}: ${repo} worktree`);
      assert.equal(hasBranch(b, repo), branchKept, `${what}: ${repo} branch`);
    }
    rmSync(b.worktree('web'), { recursive: true, force: true });
    const lines = logLines(b).length;
    assert.equal((await runPrepare(b)).result, 'success', what);
    assert.deepEqual(
      logLines(b).slice(lines),
      repos.flatMap((repo) => [`pre ${repo} empty`, `post ${repo} files`]),
      what,
    );
    assert.equal(
      git(b.worktree('web'), 'rev-parse', 'HEAD'),
      git(b.origins.web.path, 'rev-parse', 'origin/main'),
      what,
    );
  }
});

test('prepare_rollback_failure_reports_recovery_for_unrecorded_path: files that the undo cannot delete are named, with a command that works', async () => {
  // A stage that leaves a file git cannot delete: git drops the worktree's record and leaves the files.
  const stuck = 'mkdir d && touch d/f && chmod 555 d && exit 1';
  /** Each case: the backlog, the prepare that fails and its retry, and the worktree whose files stay. */
  const cases = {
    'repo.post-checkout of the item': async () => {
      const b = await prepareBacklog();
      return { b, failing: withStages(b, { 'repo.post-checkout': stuck }), path: b.worktree('web'), repo: 'web' };
    },
    "the parent's repo that a child's prepare cuts first": async () => {
      const b = await prepareBacklog({ feature: ['web'] });
      const path = b.itemOf(/** @type {string} */ (b.feature)).worktree('web');
      return { b, failing: withStages(b, { 'repo.post-checkout': stuck }), path, repo: 'web' };
    },
  };
  for (const [what, make] of Object.entries(cases)) {
    const { b, failing, path, repo } = await make();
    const repo_path = b.origins[repo].path;
    const command = `chmod -R u+w ${path} && rm -rf ${path}`;
    const stray =
      `${path} is there, and git does not list it as a worktree of ${repo_path}: ` +
      `delete it by hand (\`${command}\`), then run bl resume`;
    const first = await runPrepare(failing).then(
      () => assert.fail(`${what}: the first prepare succeeded`),
      (/** @type {Error} */ e) => e.message,
    );
    assert.match(first, /; and prepare could not undo: web: git worktree remove /, what);
    assert.ok(first.endsWith(stray), `${what}: ${first}`);
    assert.equal(existsSync(path), true, what);
    assert.equal(git(repo_path, 'worktree', 'list', '--porcelain').includes(`worktree ${path}`), false, what);

    // The retry does not find the path through git: it names it again, with the same command.
    await assert.rejects(runPrepare(b), (/** @type {Error} */ e) => e.message.endsWith(stray), what);
    const recovery = /** @type {RegExpMatchArray} */ (stray.match(/`([^`]+)`/))[1];
    execFileSync('sh', ['-c', recovery], { stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(existsSync(path), false, what);
    assert.equal((await runPrepare(b)).result, 'success', what);
    assert.equal(git(repo_path, 'worktree', 'list', '--porcelain').includes(`worktree ${path}`), true, what);
    // The worktrees it added are unlocked once the step ends.
    assert.equal(anyLocked(b, repo), false, what);
  }
});

test('prepare_rollback_lookup_failure_continues_and_reports: a failed worktree lookup in web still undoes api, and is named', async (t) => {
  /**
   * A git whose `worktree remove` (when `remove` is true) and `worktree add` in web's main checkout
   * leave a mark; after the mark, `worktree list` there exits 1. A failed remove exits 1 too.
   */
  const failingList = (/** @type {boolean} */ remove) =>
    gitBefore(
      'worktree',
      [
        'mark="${0%/*}/mark"',
        '[ "${PWD##*/}" = web ] && case "$2" in',
        `remove) ${remove ? 'touch "$mark"; echo injected remove failure >&2; exit 1' : ':'};;`,
        'add) touch "$mark";;',
        'list) [ ! -e "$mark" ] || { echo injected worktree list failure >&2; exit 1; };;',
        'esac',
      ].join('\n'),
    );
  const lookup =
    /git could not list the worktrees of .*\/web, so .* may still be there \(.*injected worktree list failure.*\): check `git -C .* worktree list`, then run bl resume/;
  /** Each case: the backlog with api and web, the prepare's backlog, the git, and the start of the error. */
  const cases = {
    "undo after web's checkout stage fails and its removal fails": async () => {
      const b = await prepareBacklog({ repos: ['api', 'web'] });
      const failing = withStages(b, { 'repo.post-checkout': 'exit 1' }, 'web');
      return { b, failing, bin: failingList(true), cause: /^repo\.post-checkout failed in web/ };
    },
    "strayPath after web's worktree add fails over files in the way": async () => {
      const b = await prepareBacklog({ repos: ['api', 'web'] });
      mkdirSync(b.worktree('web'), { recursive: true });
      writeFileSync(join(b.worktree('web'), 'in-the-way'), '');
      return { b, failing: b, bin: failingList(false), cause: /^web: git worktree add .*already exists/s };
    },
    "a leftover locked worktree in web whose undo fails (prepareRepo's undo)": async () => {
      const b = await prepareBacklog({ repos: ['api', 'web'] });
      const lock = ['--lock', '--reason', UNFINISHED.made];
      git(b.origins.web.path, 'worktree', 'add', '-q', ...lock, '-b', b.branch, b.worktree('web'), 'origin/x');
      return { b, failing: b, bin: failingList(true), cause: /^web: git worktree remove / };
    },
    "the parent's web repo that a child's prepare cuts after its api": async () => {
      const b = await prepareBacklog({ repos: ['api', 'web'], feature: ['api', 'web'] });
      const failing = withStages(b, { 'repo.post-checkout': 'exit 1' }, 'web');
      return { b, failing, bin: failingList(true), cause: /^repo\.post-checkout failed in web/ };
    },
  };
  for (const [what, make] of Object.entries(cases)) {
    await t.test(what, async () => {
      const { b, failing, bin, cause } = await make();
      const message = await withEnv({ PATH: `${bin}:${process.env.PATH}` }, () => runPrepare(failing)).then(
        () => assert.fail('the prepare succeeded'),
        (/** @type {Error} */ e) => e.message,
      );
      assert.match(message, cause, `the first error stays first: ${message}`);
      assert.match(message, lookup, message);
      // The rollback went on to api after web's lookup failed.
      assert.equal(listed(b, 'api'), false, 'api worktree');
      assert.equal(hasBranch(b, 'api'), false, 'api branch');
    });
  }
});

/**
 * A git whose `rev-parse` of the branch `branch` in web's main checkout exits 128: always, or, with
 * `mark`, only once the file `mark` exists.
 * @param {string} branch
 * @param {string|null} [mark]
 */
const failingBranchLookup = (branch, mark = null) =>
  gitBefore(
    'rev-parse',
    [
      `[ "\${PWD##*/}" = web ] && case "$*" in *${JSON.stringify(`refs/heads/${branch}`)})`,
      `${mark === null ? '' : `[ ! -e ${JSON.stringify(mark)} ] ||`} { echo injected lookup failure >&2; exit 128; };;`,
      'esac',
    ].join('\n'),
  );

test('prepare_branch_lookup_failure_is_a_crash: a branch lookup that git fails is never "no branch"', async () => {
  const b = await prepareBacklog();
  const bin = failingBranchLookup(b.branch);
  await assert.rejects(
    withEnv({ PATH: `${bin}:${process.env.PATH}` }, () => runPrepare(b)),
    (/** @type {Error} */ e) =>
      e.message.startsWith(`web: git rev-parse -q --verify refs/heads/${b.branch}: `) &&
      e.message.includes('injected lookup failure'),
  );
  // prepare crashed before it added anything.
  assert.equal(listed(b, 'web'), false);
  assert.equal(hasBranch(b, 'web'), false);
  assert.deepEqual(logLines(b), []);
});

test("prepare_undo_branch_lookup_failure_is_named: a failed branch lookup in web's undo is a fault, and api is still undone", async () => {
  const b = await prepareBacklog({ repos: ['api', 'web'] });
  // web's checkout stage fails and leaves the mark: from then on, web's branch lookup fails.
  const mark = join(mkTempDir('bl-mark-'), 'mark');
  const failing = withStages(b, { 'repo.post-checkout': `touch ${mark}; exit 1` }, 'web');
  const bin = failingBranchLookup(b.branch, mark);
  const message = await withEnv({ PATH: `${bin}:${process.env.PATH}` }, () => runPrepare(failing)).then(
    () => assert.fail('the prepare succeeded'),
    (/** @type {Error} */ e) => e.message,
  );
  const web = b.origins.web.path;
  assert.match(message, /^repo\.post-checkout failed in web/, message);
  assert.ok(
    message.includes(`; and prepare could not undo: git could not look up the branch ${b.branch} in ${web}`),
    message,
  );
  assert.ok(message.includes(`check \`git -C ${web} branch --list ${b.branch}\`, then run bl resume`), message);
  // web's worktree went, and its branch stayed, unseen; the rollback went on to api.
  assert.equal(listed(b, 'web'), false, 'web worktree');
  assert.equal(hasBranch(b, 'web'), true, 'web branch');
  assert.equal(listed(b, 'api'), false, 'api worktree');
  assert.equal(hasBranch(b, 'api'), false, 'api branch');
});

test('prepare_undo_keeps_a_branch_that_moved: a commit added after the undo looked the branch up stays', async () => {
  const b = await prepareBacklog();
  const failing = withStages(b, { 'repo.post-checkout': 'exit 1' });
  const ref = JSON.stringify(`refs/heads/${b.branch}`);
  const real = JSON.stringify(REAL_GIT);
  // Another writer adds a commit to the branch as the undo's delete starts.
  const bin = gitBefore(
    'update-ref',
    [
      `[ "\${PWD##*/}" = web ] && [ "$2" = -d ] && {`,
      `new=$(${real} commit-tree -p ${ref} -m moved ${ref}^{tree}) && ${real} update-ref ${ref} "$new"; }`,
    ].join('\n'),
  );
  const message = await withEnv({ PATH: `${bin}:${process.env.PATH}` }, () => runPrepare(failing)).then(
    () => assert.fail('the prepare succeeded'),
    (/** @type {Error} */ e) => e.message,
  );
  assert.match(message, /^repo\.post-checkout failed in web/, message);
  assert.ok(message.includes(`; and prepare could not undo: web: git update-ref -d refs/heads/${b.branch} `), message);
  // The branch stays, with the commit that the other writer added.
  const main = b.origins.web.path;
  assert.equal(git(main, 'log', '-1', '--format=%s', `refs/heads/${b.branch}`), 'moved');
  assert.equal(git(main, 'rev-parse', `refs/heads/${b.branch}~1`), git(main, 'rev-parse', 'origin/main'));
  assert.equal(listed(b, 'web'), false, 'web worktree');
});

test('a worktree that a killed prepare left locked is removed, with the branch it made, and cut again', async () => {
  for (const [what, reason, start] of [
    ['it made the branch', UNFINISHED.made, 'origin/x'],
    ['the branch was there', UNFINISHED.kept, 'origin/x'],
  ]) {
    const b = await prepareBacklog();
    const repo = b.origins.web.path;
    // What a prepare killed during its checkout stages leaves: the locked worktree, on a branch cut from x.
    git(repo, 'worktree', 'add', '-q', '--lock', '--reason', reason, '-b', b.branch, b.worktree('web'), start);
    const head = git(repo, 'rev-parse', start);
    assert.deepEqual(await runPrepare(b), { result: 'success', state: { bases: { web: 'main' } } }, what);
    assert.deepEqual(logLines(b), ['pre web empty', 'post web files'], what);
    // A branch that prepare made is cut again from the base; a branch that was there stays as it was.
    const expected = reason === UNFINISHED.made ? git(repo, 'rev-parse', 'origin/main') : head;
    assert.equal(git(b.worktree('web'), 'rev-parse', 'HEAD'), expected, what);
    assert.ok(!git(repo, 'worktree', 'list', '--porcelain').includes('locked'), what);
    // A worktree that the operator locked is no prepare's leftover: the next prepare uses it.
    git(repo, 'worktree', 'lock', '--reason', 'mine', b.worktree('web'));
    assert.equal((await runPrepare(b)).result, 'success', what);
    assert.equal(logLines(b).length, 2, what);
  }
});

/** Whether a worktree of `repo` in `b` is locked. */
const anyLocked = (/** @type {any} */ b, /** @type {string} */ repo) =>
  git(b.origins[repo].path, 'worktree', 'list', '--porcelain').includes('\nlocked');

test('prepare_unlock_failure_rolls_back_all_repos: a fault after a worktree was added undoes every repo', async () => {
  /** A git that exits 1 in the main checkout of `repo` when its arguments start with `args`. */
  const failIn = (/** @type {string} */ repo, /** @type {string[]} */ args) =>
    gitBefore(args[0], `case "$*" in '${args.join(' ')}'*) [ "\${PWD##*/}" != ${repo} ] || exit 1;; esac`);
  for (const [what, bin, error] of [
    ["web's fetch fails", failIn('web', ['fetch']), /^Error: web: git fetch origin main/],
    ["web's worktree unlock fails", failIn('web', ['worktree', 'unlock']), /^Error: web: git worktree unlock/],
    ["api's worktree unlock fails", failIn('api', ['worktree', 'unlock']), /^Error: api: git worktree unlock/],
  ]) {
    const b = await prepareBacklog({ repos: ['api', 'web'] });
    await assert.rejects(
      withEnv({ PATH: `${bin}:${process.env.PATH}` }, () => runPrepare(b)),
      /** @type {RegExp} */ (error),
      /** @type {string} */ (what),
    );
    for (const repo of ['api', 'web']) {
      assert.equal(listed(b, repo), false, `${what}: ${repo} worktree`);
      assert.equal(hasBranch(b, repo), false, `${what}: ${repo} branch`);
      assert.equal(anyLocked(b, repo), false, `${what}: ${repo} lock`);
    }
    const lines = logLines(b).length;
    assert.equal((await runPrepare(b)).result, 'success', /** @type {string} */ (what));
    assert.deepEqual(
      logLines(b).slice(lines),
      ['pre api empty', 'post api files', 'pre web empty', 'post web files'],
      /** @type {string} */ (what),
    );
  }
});

test('prepare_concurrent_calls_keep_completed_work: a second prepare waits for the whole step, then reuses', async (t) => {
  const b = await prepareBacklog({ repos: ['api', 'web'] });
  // web's checkout stage holds the first prepare in web until the second one waits for it.
  const { slow, inWeb } = slowWeb(b);
  const [first, second] = await whileInWeb(
    t,
    inWeb,
    () => runPrepare(slow),
    () => runPrepare(slow),
  );
  assert.deepEqual(first, { result: 'success', state: { bases: { api: 'main', web: 'main' } } });
  assert.deepEqual(second, first);
  // Each repo's checkout stages ran once: the second prepare reused both worktrees.
  assert.deepEqual(logLines(b), ['pre api empty', 'post api files', 'pre web empty', 'post web files']);
  for (const repo of ['api', 'web']) {
    assert.equal(git(b.worktree(repo), 'branch', '--show-current'), b.branch, repo);
    assert.equal(anyLocked(b, repo), false, repo);
  }
});

test('a second prepare reuses the worktree and runs no stage; a branch with no worktree gets one', async () => {
  const b = await prepareBacklog();
  await runPrepare(b);
  const wt = b.worktree('web');
  commitFile(wt, 'work', 'work\n', 'work');
  const head = git(wt, 'rev-parse', 'HEAD');
  assert.deepEqual(await runPrepare(b), { result: 'success', state: { bases: { web: 'main' } } });
  assert.equal(logLines(b).length, 2);
  assert.equal(git(wt, 'rev-parse', 'HEAD'), head);

  // The branch keeps the work after its worktree goes; the new worktree is on it, not on the base.
  git(b.origins.web.path, 'worktree', 'remove', wt);
  assert.equal((await runPrepare(b)).result, 'success');
  assert.equal(git(wt, 'rev-parse', 'HEAD'), head);
  assert.equal(git(wt, 'branch', '--show-current'), b.branch);
  assert.deepEqual(logLines(b).slice(2), ['pre web empty', 'post web files']);
});

test('prepare_reuse_keeps_recorded_base: a recorded repo keeps its base, whatever with.base and origin/HEAD say', async () => {
  for (const [what, args, change] of /** @type {const} */ ([
    ['a changed with.base', { base: 'x' }, () => {}],
    [
      'a changed origin/HEAD',
      null,
      (/** @type {any} */ b) => {
        for (const { path } of Object.values(b.origins)) git(path, 'remote', 'set-head', 'origin', 'x');
      },
    ],
  ])) {
    const b = await prepareBacklog({ repos: ['api', 'web'] });
    await runPrepare(b);
    // Only web's base is recorded; api's worktree and branch are gone, so api is cut again.
    await storeWrite(b.ctx, { message: 'chore: bases' }, (w) => [
      w.state(b.id, { status: 'draft', run: 'idle', bases: { web: 'main' } }),
    ]);
    git(b.origins.api.path, 'worktree', 'remove', b.worktree('api'));
    git(b.origins.api.path, 'branch', '-D', b.branch);
    const web = git(b.worktree('web'), 'rev-parse', 'HEAD');
    change(b);
    assert.deepEqual(
      await runPrepare(b, args),
      { result: 'success', state: { bases: { api: 'x', web: 'main' } } },
      what,
    );
    assert.equal(git(b.worktree('web'), 'rev-parse', 'HEAD'), web, what);
    assert.equal(git(b.worktree('api'), 'rev-parse', 'HEAD'), git(b.origins.api.path, 'rev-parse', 'origin/x'), what);

    // A recorded repo with no worktree and no branch is cut again from its recorded base.
    git(b.origins.web.path, 'worktree', 'remove', b.worktree('web'));
    git(b.origins.web.path, 'branch', '-D', b.branch);
    assert.deepEqual((await runPrepare(b, args)).state, { bases: { api: 'x', web: 'main' } }, what);
    assert.equal(
      git(b.worktree('web'), 'rev-parse', 'HEAD'),
      git(b.origins.web.path, 'rev-parse', 'origin/main'),
      what,
    );
  }
});

test('prepare_interrupted_before_state_commit_keeps_base: each branch starts at the base that state.json records', async (t) => {
  /** Each repo of `b`'s worktree starts at `origin/<its recorded base>`, and no worktree is locked. */
  const startsAtRecordedBase = (/** @type {any} */ b, /** @type {string} */ what) => {
    const bases = basesOf(b) ?? {};
    assert.deepEqual(Object.keys(bases).sort(), Object.keys(b.origins).sort(), what);
    for (const [repo, base] of Object.entries(bases)) {
      const start = git(b.origins[repo].path, 'rev-parse', `origin/${base}`);
      assert.equal(git(b.worktree(repo), 'rev-parse', 'HEAD'), start, `${what}: ${repo}`);
      assert.equal(anyLocked(b, repo), false, `${what}: ${repo} lock`);
    }
  };
  const toX = (/** @type {any} */ b) => {
    for (const { path } of Object.values(b.origins)) git(path, 'remote', 'set-head', 'origin', 'x');
  };

  // The commit of bases fails, as when the process ends before it: nothing stays, and the retry cuts from x.
  const rejected = await prepareBacklog({ repos: ['api', 'web'] });
  const reject = async () => {
    throw new Error('the commit was rejected');
  };
  await assert.rejects(runPrepare(rejected, null, reject), { message: 'the commit was rejected' });
  for (const repo of ['api', 'web']) {
    assert.equal(listed(rejected, repo), false, repo);
    assert.equal(hasBranch(rejected, repo), false, repo);
  }
  assert.equal(basesOf(rejected), undefined);
  toX(rejected);
  assert.deepEqual((await runPrepare(rejected)).state, { bases: { api: 'x', web: 'x' } });
  startsAtRecordedBase(rejected, 'a rejected commit');

  // The process ends after the commit and before the unlock: the retry cuts the branches again from main.
  const killed = await prepareBacklog({ repos: ['api', 'web'] });
  await runPrepare(killed);
  for (const repo of ['api', 'web']) {
    git(killed.origins[repo].path, 'worktree', 'lock', '--reason', UNFINISHED.made, killed.worktree(repo));
  }
  toX(killed);
  assert.deepEqual((await runPrepare(killed)).state, { bases: { api: 'main', web: 'main' } });
  assert.deepEqual(logLines(killed).length, 8);
  startsAtRecordedBase(killed, 'killed before the unlock');

  // A prepare with another with.base that waited for a running one takes the base that the running one recorded.
  const raced = await prepareBacklog({ repos: ['api', 'web'] });
  const { slow, inWeb } = slowWeb(raced);
  const [first, second] = await whileInWeb(
    t,
    inWeb,
    () => runPrepare(slow),
    () => runPrepare(slow, { base: 'x' }),
  );
  assert.deepEqual([first.result, second.result], ['success', 'success']);
  assert.deepEqual(basesOf(raced), { api: 'main', web: 'main' });
  startsAtRecordedBase(raced, 'a concurrent prepare with another base');
});

test('prepare crashes with a message on each fault of the repo, its remote or its branch', async () => {
  const noHead = await prepareBacklog();
  const web = noHead.origins.web.path;
  git(web, 'remote', 'set-head', 'origin', '--delete');
  await assert.rejects(runPrepare(noHead), {
    message: `web: origin/HEAD is not set, so prepare has no base; run \`git -C ${web} remote set-head origin --auto\``,
  });

  const noBase = await prepareBacklog();
  await assert.rejects(runPrepare(noBase, { base: 'nope' }), /^Error: web: git fetch origin nope: .*nope/s);

  // A write refuses the unknown repo name, so a hand edit puts it there.
  const unknown = await prepareBacklog();
  const attributes = join(unknown.ctx.backlogDir, existingItem(unknown.ctx, unknown.id).path, 'attributes.json');
  writeFileSync(attributes, '{ "repos": ["nope"] }\n');
  await assert.rejects(runPrepare(unknown), { message: 'backlog.yaml has no repo entry nope under repos' });

  const plain = await prepareBacklog({ repos: [], plain: ['docs'], story: ['docs'] });
  await assert.rejects(runPrepare(plain), { message: `docs: its path ${join(plain.root, 'docs')} is not a git repo` });
});

test('prepare_checks_main_checkout: a branch checked out in a linked worktree or the main checkout is a crash with guidance', async () => {
  const elsewhere = await prepareBacklog();
  const repo = elsewhere.origins.web.path;
  const other = join(elsewhere.root, 'elsewhere');
  git(repo, 'worktree', 'add', '-q', '-b', elsewhere.branch, other);
  await assert.rejects(runPrepare(elsewhere), {
    message:
      `web: the branch ${elsewhere.branch} is checked out at ${other}, outside its unit directory; ` +
      `run \`git -C ${repo} worktree move ${other} ${elsewhere.worktree('web')}\``,
  });

  const main = await prepareBacklog();
  const checkout = main.origins.web.path;
  git(checkout, 'checkout', '-q', '-b', main.branch);
  await assert.rejects(runPrepare(main), {
    message:
      `web: the branch ${main.branch} is checked out in the main checkout ${checkout}, which git worktree move cannot move; ` +
      `run \`git -C ${checkout} switch --detach\` and prepare adds its worktree at ${main.worktree('web')}`,
  });
  // The guidance works: with the main checkout detached, prepare adds the worktree on the branch.
  git(checkout, 'switch', '-q', '--detach');
  assert.equal((await runPrepare(main)).result, 'success');
  assert.equal(git(main.worktree('web'), 'branch', '--show-current'), main.branch);
});

test('prepare on an item with no repos records empty bases and touches no repo', async () => {
  const b = await prepareBacklog({ story: [] });
  assert.deepEqual(await runPrepare(b), { result: 'success', state: { bases: {} } });
  assert.equal(existsSync(join(b.root, 'worktrees')), false);
});

// ---- a child's branch ----

/** `runPrepare` on the item `id` of `b` (the feature, or a story), with the item's own `commit`. */
const runPrepareOn = (/** @type {any} */ b, /** @type {string} */ id) =>
  runPrepare({ ...b, id }, null, b.itemOf(id).commit);

/** Whether the main checkout `repo_path` has configuration of the branch `branch`, such as an upstream. */
const configured = (/** @type {string} */ repo_path, /** @type {string} */ branch) =>
  git(repo_path, 'config', '--local', '--name-only', '--list').includes(`branch.${branch}.`);

test("a child's prepare cuts its branch from its parent's local branch, with no fetch, and records it as the base", async () => {
  const b = await prepareBacklog({ feature: ['web'] });
  const feature = b.itemOf(/** @type {string} */ (b.feature));
  assert.deepEqual(await runPrepareOn(b, /** @type {string} */ (b.feature)), {
    result: 'success',
    state: { bases: { web: 'main' } },
  });
  // The feature's branch moves ahead of origin's main, and origin cannot be reached: a fetch would fail.
  commitFile(feature.worktree('web'), 'f', 'f\n', 'feature work');
  const repo_path = b.origins.web.path;
  git(repo_path, 'remote', 'set-url', 'origin', join(b.root, 'gone'));

  assert.deepEqual(await runPrepare(b), { result: 'success', state: { bases: { web: feature.branch } } });
  const wt = b.worktree('web');
  assert.equal(git(wt, 'branch', '--show-current'), b.branch);
  assert.equal(git(wt, 'rev-parse', 'HEAD'), git(repo_path, 'rev-parse', `refs/heads/${feature.branch}`));
  assert.equal(readFileSync(join(wt, 'f'), 'utf8'), 'f\n');
  // A child's branch is cut from a local branch, so it has no upstream; the feature's branch tracks origin's main.
  assert.equal(configured(repo_path, b.branch), false);
  assert.equal(configured(repo_path, feature.branch), true);
  assert.deepEqual(logLines(b), ['pre web empty', 'post web files', 'pre web empty', 'post web files']);
});

test("a child's prepare first gives its parent a branch, a worktree and bases in a repo where the parent has none", async () => {
  const b = await prepareBacklog({ repos: ['api', 'web'], feature: ['web'], story: ['web'] });
  const id = /** @type {string} */ (b.feature);
  const feature = b.itemOf(id);
  assert.deepEqual(await runPrepareOn(b, id), { result: 'success', state: { bases: { web: 'main' } } });
  // The story moves into api after the feature's prepare, as a side story would.
  await storeWrite(b.ctx, { message: 'chore: repos' }, (w) => {
    w.attributes(b.id, { repos: ['api', 'web'] });
    return [];
  });
  // Origin's main in api is ahead of the main checkout's: the feature's branch starts from what the fetch brought.
  b.origins.api.bobPushes('b', 'b\n', 'Bob on main');

  assert.deepEqual(await runPrepare(b), {
    result: 'success',
    state: { bases: { api: feature.branch, web: feature.branch } },
  });
  assert.deepEqual(basesOf({ ...b, id }), { api: 'main', web: 'main' });
  const api = b.origins.api.path;
  assert.equal(git(feature.worktree('api'), 'branch', '--show-current'), feature.branch);
  assert.equal(git(feature.worktree('api'), 'rev-parse', 'HEAD'), git(api, 'rev-parse', 'refs/remotes/origin/main'));
  assert.equal(git(b.worktree('api'), 'rev-parse', 'HEAD'), git(api, 'rev-parse', `refs/heads/${feature.branch}`));
  assert.equal(readFileSync(join(b.worktree('api'), 'b'), 'utf8'), 'b\n');
  // The checkout stages ran in the feature's api worktree, then in the story's api and web worktrees.
  assert.deepEqual(logLines(b).slice(2), [
    'pre api empty',
    'post api files',
    'pre api empty',
    'post api files',
    'pre web empty',
    'post web files',
  ]);
  // Every worktree in api is unlocked, the feature's as its own prepare leaves it.
  assert.doesNotMatch(git(api, 'worktree', 'list', '--porcelain'), /^locked/m);
  assert.match(git(b.ctx.backlogDir, 'log', '--format=%s'), new RegExp(`^${b.id}: bases of ${id}$`, 'm'));

  // A second prepare of the story keeps its bases, and runs no stage for the feature or the story.
  assert.deepEqual(await runPrepare(b), {
    result: 'success',
    state: { bases: { api: feature.branch, web: feature.branch } },
  });
  assert.equal(logLines(b).length, 8);
});
