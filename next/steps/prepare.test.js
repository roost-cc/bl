/**
 * The `prepare` step of `next/steps/prepare.js` (F-143 D4), on repos with a
 * bare `origin`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { record } from '../store/record.js';
import { storeWrite } from '../store/write.js';
import { commitFile, git } from '../test/helpers/git.js';
import { prepareBacklog } from '../test/helpers/prepare-backlog.js';
import { STEPS } from './index.js';
import { prepare } from './prepare.js';

/**
 * Run the `prepare` step on the story of `backlog` with `args`, and give its
 * result and the `state.json` fields that it staged.
 * @param {Awaited<ReturnType<typeof prepareBacklog>>} backlog
 * @param {{ base?: string }|null} [args]
 */
async function runPrepare({ ctx, id }, args = null) {
  /** @type {Array<(w: any) => void>} */
  const staged = [];
  const step = /** @type {any} */ ({
    ...ctx,
    id,
    type: 'story',
    box: 'prepare',
    record: record(ctx, id),
    stage: (/** @type {(w: any) => void} */ fn) => staged.push(fn),
  });
  const result = await prepare.run(step, args);
  /** @type {Record<string, unknown>|undefined} */
  let state;
  for (const fn of staged) fn({ state: (/** @type {string} */ _id, /** @type {any} */ value) => (state = value) });
  return { result, state };
}

/** The lines of the stage log of `backlog`, or `[]` before a stage ran. */
const logLines = (/** @type {{ log: string }} */ { log }) =>
  existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];

test('the prepare step is in STEPS and gives only success', () => {
  assert.equal(STEPS.prepare, prepare);
  assert.deepEqual(prepare.outcomes, ['success']);
});

test("prepare cuts the worktree from origin's default branch, or from origin/<base>, and stages bases", async () => {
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

test('bl.pre-checkout runs before the files exist and bl.post-checkout after; a failing stage is a crash', async () => {
  const b = await prepareBacklog();
  writeFileSync(join(b.root, 'fail'), '');
  await assert.rejects(runPrepare(b), { message: 'bl.post-checkout failed in web: post-checkout failed' });
  assert.deepEqual(logLines(b), ['pre web empty', 'post web files']);
  // The worktree whose stages did not end is gone; its branch stays, and the next prepare adds it again.
  assert.equal(existsSync(b.worktree('web')), false);
  git(b.origins.web.path, 'rev-parse', '--verify', `refs/heads/${b.branch}`);
  rmSync(join(b.root, 'fail'));
  assert.equal((await runPrepare(b)).result, 'success');
  assert.deepEqual(logLines(b).slice(2), ['pre web empty', 'post web files']);
  assert.equal(git(b.worktree('web'), 'branch', '--show-current'), b.branch);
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

test('prepare crashes with a message on each fault of the repo, its remote or its branch', async () => {
  const noHead = await prepareBacklog();
  const web = noHead.origins.web.path;
  git(web, 'remote', 'set-head', 'origin', '--delete');
  await assert.rejects(runPrepare(noHead), {
    message: `web: origin/HEAD is not set, so prepare has no base; run \`git -C ${web} remote set-head origin --auto\``,
  });

  const noBase = await prepareBacklog();
  await assert.rejects(runPrepare(noBase, { base: 'nope' }), /^Error: web: git fetch origin nope: .*nope/s);

  const unknown = await prepareBacklog({ story: ['nope'] });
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

test('prepare on an item with no repos stages empty bases and touches no repo', async () => {
  const b = await prepareBacklog({ story: [] });
  assert.deepEqual(await runPrepare(b), { result: 'success', state: { bases: {} } });
  assert.equal(existsSync(join(b.root, 'worktrees')), false);
});
