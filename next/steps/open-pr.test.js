/**
 * The `open_pr` step of `next/steps/open-pr.js`, on
 * worktrees that the real `prepare` step cuts, with a bare `origin`, a
 * `pre-push` hook and `repo.change` commands that are shell scripts.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { readState } from '../store/item-json.js';
import { existingItem } from '../store/items.js';
import { record } from '../store/record.js';
import { storeWrite } from '../store/write.js';
import { withEnv } from '../test/helpers/env.js';
import { commitFile, git, gitBefore } from '../test/helpers/git.js';
import { prepareBacklog } from '../test/helpers/prepare-backlog.js';
import { boxMessages } from '../test/helpers/recording.js';
import { stderrOfAsync } from '../test/helpers/streams.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { STEPS } from './index.js';
import { longerThan, open_pr } from './open-pr.js';
import { prepare } from './prepare.js';
import { repoContext } from './worktrees.js';

/** The fake forge's `change.find`: the file `find-out` or `find-out-<repo>` when it exists, else the change that `open.sh` made, else `[]`. */
const FIND = [
  'r=../../..',
  'echo "find $1" >> $r/calls',
  'if test -e $r/find-out; then cat $r/find-out',
  'elif test -e $r/find-out-$1; then cat $r/find-out-$1',
  `elif test -e $r/opened-$1; then printf '[{"number":7,"url":"https://forge/%s/7","state":"OPEN"}]' "$1"`,
  'else echo "[]"; fi',
  '',
].join('\n');

/**
 * The fake forge's `change.open`: it records the title and body, fails while `open-fail-<repo>` exists, and opens
 * a change unless `open-noop` or `open-noop-<repo>` exists.
 */
const OPEN = [
  'r=../../..',
  'echo "open $1 $2" >> $r/calls',
  'printf "%s" "$3" > $r/body-$1',
  'test ! -e $r/open-fail-$1 || exit 1',
  'test -e $r/open-noop || test -e $r/open-noop-$1 || touch $r/opened-$1',
  '',
].join('\n');

/**
 * A backlog whose story's worktrees are cut in each repo of `repos`, whose
 * `repo.change` runs `find.sh` and `open.sh` in `<root>`, and whose main
 * checkouts use the hooks of `<root>/hooks`: a `pre-push` hook that appends
 * `hook <remote> <url>` and its stdin to `<root>/calls`, writes 100 lines,
 * and exits 1 with an `Error:` line while `<root>/refuse` exists. Each repo
 * of `none` sets its own `repo.change` to `none`.
 * Each repo of `publicRepos` sets `public: true`. When `feature` is not
 * `null`, the story is in a feature that works in the repos of `feature`.
 * @param {string[]} [repos]
 * @param {string[]} [none]
 * @param {string[]} [publicRepos]
 * @param {string[]|null} [feature]
 */
async function forgeBacklog(repos = ['web'], none = [], publicRepos = [], feature = null) {
  const b = await prepareBacklog({
    repos,
    publicRepos,
    feature,
    stages: [
      "repo.change: { change.open: 'sh ../../../open.sh {{repo}} {{title}} {{body}}', change.find: 'sh ../../../find.sh {{repo}}', change.describe: 'true', change.close: 'true', change.body_limit: 20 }",
    ],
    repoStages: Object.fromEntries(none.map((repo) => [repo, ['repo.change: none']])),
  });
  writeFileSync(join(b.root, 'find.sh'), FIND);
  writeFileSync(join(b.root, 'open.sh'), OPEN);
  const hooks = join(b.root, 'hooks');
  mkdirSync(hooks);
  const calls = join(b.root, 'calls');
  const hook = [
    '#!/bin/sh',
    `echo "hook $1 $2" >> ${calls}`,
    `cat >> ${calls}`,
    'seq 1 100',
    `test ! -e ${join(b.root, 'refuse')} || { echo "Error: the hook refused" >&2; exit 1; }`,
    '',
  ].join('\n');
  writeFileSync(join(hooks, 'pre-push'), hook, { mode: 0o755 });
  for (const repo of repos) git(b.origins[repo].path, 'config', 'core.hooksPath', hooks);
  await prepare.run(b.stepOf(b.id, 'prepare'), null);
  return b;
}

/**
 * Run the `open_pr` step on the story of `b`, whose unit's `change.md` is
 * `change`, with a `ctx.commit` that writes the store after `before`, another
 * writer. Give its result, the blocks it staged for `change.md`, the
 * `state.json` fields it staged, and the subjects of the commits it made.
 * @param {Awaited<ReturnType<typeof prepareBacklog>>} b
 * @param {() => Promise<void>} [before]
 */
async function runOpenPr(b, change = 'the change\n', before = async () => {}) {
  /** @type {Array<(w: any) => void>} */
  const staged = [];
  /** @type {string[]} */
  const commits = [];
  const step = b.stepOf(b.id, 'deliver/open_pr', {
    record: { ...record(b.ctx, b.id), change },
    repos: Object.keys(b.origins)
      .sort()
      .map((repo) => repoContext(b.ctx, repo, b.branch, 'main')),
    stage: (/** @type {(w: any) => void} */ fn) => staged.push(fn),
    commit: async (/** @type {string} */ message, /** @type {(w: any) => void} */ fn) => {
      await before();
      const head = git(b.ctx.backlogDir, 'rev-parse', 'HEAD');
      await storeWrite(b.ctx, { message: `${b.id}: deliver/open_pr ${message}` }, (w) => {
        fn(w);
        return [];
      });
      if (git(b.ctx.backlogDir, 'rev-parse', 'HEAD') !== head) commits.push(message);
    },
  });
  const result = await open_pr.run(step, null);
  /** @type {string[]} */
  const blocks = [];
  /** @type {unknown[]} */
  const states = [];
  for (const fn of staged)
    fn({
      change: (/** @type {string} */ _unit, /** @type {string} */ block) => blocks.push(block),
      state: (/** @type {string} */ id, /** @type {unknown} */ state) => states.push({ id, state }),
    });
  return { result, blocks, states, commits };
}

/** The `changes` of the story's `state.json` in `b`, or `undefined`. */
const changesOf = (/** @type {any} */ b) =>
  /** @type {{ changes?: unknown }} */ (readState(b.ctx, existingItem(b.ctx, b.id))).changes;

/** The lines of `<root>/calls` of `b`. */
const calls = (/** @type {{ root: string }} */ { root }) => {
  const path = join(root, 'calls');
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : [];
};

/** The sha of the branch of `b` on the `origin` of `repo`, or `''` when origin does not have it. */
const remoteSha = (/** @type {any} */ b, /** @type {string} */ repo) =>
  git(b.origins[repo].path, 'ls-remote', 'origin', `refs/heads/${b.branch}`).split('\t')[0];

/** The sha of the branch of `b` in `repo`. */
const localSha = (/** @type {any} */ b, /** @type {string} */ repo) =>
  git(b.origins[repo].path, 'rev-parse', `refs/heads/${b.branch}`);

/** The `origin` URL of `repo` in `b`, as git gives it to the hook. */
const originUrl = (/** @type {any} */ b, /** @type {string} */ repo) =>
  git(b.origins[repo].path, 'remote', 'get-url', '--push', 'origin');

test('the open_pr step is in STEPS, gives success or failure, and takes no with', () => {
  assert.equal(STEPS.open_pr, open_pr);
  assert.deepEqual(open_pr.outcomes, ['success', 'failure']);
  assert.equal(open_pr.with, null);
});

test('open_pr runs the hook with the ref line, pushes with --no-verify, opens the change and records it', async () => {
  const b = await forgeBacklog();
  commitFile(b.worktree('web'), 'b', 'b\n', 'b');
  const sha = localSha(b, 'web');
  const zero = '0'.repeat(sha.length);
  const { result, blocks, states, commits } = await runOpenPr(b);
  assert.deepEqual(result, 'success');
  assert.deepEqual(blocks, []);
  assert.deepEqual(states, []);
  const ref = `refs/heads/${b.branch}`;
  assert.deepEqual(calls(b), [
    `hook origin ${originUrl(b, 'web')}`,
    `${ref} ${sha} ${ref} ${zero}`,
    'find web',
    'open web story 1',
    'find web',
  ]);
  assert.equal(remoteSha(b, 'web'), sha);
  assert.equal(readFileSync(join(b.root, 'body-web'), 'utf8'), 'the change\n');
  // Only the number and the URL are recorded, in a commit of their own.
  assert.deepEqual(changesOf(b), { web: { number: 7, url: 'https://forge/web/7' } });
  assert.deepEqual(commits, ['change web']);
  // The ref file under .bl/tmp/ is removed.
  assert.deepEqual(
    readdirSync(join(b.ctx.backlogDir, '.bl', 'tmp')).filter((name) => name.startsWith('pre-push-')),
    [],
  );

  // A second open_pr, after a fix commit, gives the hook the remote's sha and finds the open change.
  commitFile(b.worktree('web'), 'c', 'c\n', 'c');
  const again = await runOpenPr(b);
  assert.deepEqual(again.result, 'success');
  // The change is recorded already, so no commit.
  assert.deepEqual(again.commits, []);
  assert.deepEqual(calls(b).slice(5), [
    `hook origin ${originUrl(b, 'web')}`,
    `${ref} ${localSha(b, 'web')} ${ref} ${sha}`,
    'find web',
  ]);
  assert.equal(remoteSha(b, 'web'), localSha(b, 'web'));
});

test("the body of a public repo's change is the item's title, and of a private repo's the change document", async () => {
  const b = await forgeBacklog(['api', 'web'], [], ['web']);
  commitFile(b.worktree('api'), 'b', 'b\n', 'b');
  commitFile(b.worktree('web'), 'b', 'b\n', 'b');
  assert.equal((await runOpenPr(b)).result, 'success');
  assert.equal(readFileSync(join(b.root, 'body-web'), 'utf8'), 'story 1');
  assert.equal(readFileSync(join(b.root, 'body-api'), 'utf8'), 'the change\n');
});

test('longerThan counts characters and stops at the one after the limit', () => {
  assert.equal(longerThan('x'.repeat(20), 20), false);
  assert.equal(longerThan('x'.repeat(21), 20), true);
  assert.equal(longerThan('\u{1F600}'.repeat(20), 20), false);
  assert.equal(longerThan('\u{1F600}'.repeat(21), 20), true);
  // A text that throws when a 22nd character is read: a count of every character, or an array of
  // them, fails at once and does not hang the test.
  let read = 0;
  const endless = {
    *[Symbol.iterator]() {
      for (;;) {
        read += 1;
        if (read > 21) throw new Error('longerThan read a 22nd character');
        yield 'x';
      }
    },
  };
  assert.equal(longerThan(endless, 20), true);
  assert.equal(read, 21);
});

test("a change document over the forge's body limit gives a notice with the document's path as the body", async () => {
  // The fake forge's `change.body_limit` is 20 characters.
  for (const [what, change, whole] of /** @type {const} */ ([
    ['at the limit', 'x'.repeat(20), true],
    ['one over the limit', 'x'.repeat(21), false],
    // Each of these characters is two UTF-16 code units: the limit counts characters.
    ['20 characters of two code units', '\u{1F600}'.repeat(20), true],
    ['21 characters of two code units', '\u{1F600}'.repeat(21), false],
  ])) {
    // A loose story is its own work unit; a story in a feature has the feature's change.md, and
    // its own change.md is not read.
    for (const feature of [null, ['api', 'web']]) {
      const where = `${what}, ${feature === null ? 'a loose story' : 'a story in a feature'}`;
      const b = await forgeBacklog(['api', 'web'], [], ['web'], feature);
      commitFile(b.worktree('api'), 'b', 'b\n', 'b');
      commitFile(b.worktree('web'), 'b', 'b\n', 'b');
      const unit = b.feature ?? b.id;
      const document = `${existingItem(b.ctx, unit).path}/change.md`;
      const own = `${existingItem(b.ctx, b.id).path}/change.md`;
      writeFileSync(join(b.ctx.backlogDir, document), change);
      if (own !== document) writeFileSync(join(b.ctx.backlogDir, own), 'the story\n');
      const { change: read } = record(b.ctx, b.id);
      assert.equal(read, change, where);
      const ran = await runOpenPr(b, read);
      assert.equal(ran.result, 'success', where);
      assert.deepEqual(ran.blocks, [], where);
      // The step adds nothing to change.md and removes nothing from it, by any write.
      assert.equal(readFileSync(join(b.ctx.backlogDir, document), 'utf8'), change, where);
      if (own !== document) assert.equal(readFileSync(join(b.ctx.backlogDir, own), 'utf8'), 'the story\n', where);
      const notice = `The change document is longer than the limit of 20 characters for the body of a change. It is \`${document}\` in the backlog.\n`;
      assert.equal(readFileSync(join(b.root, 'body-api'), 'utf8'), whole ? change : notice, where);
      // A public repo's body is the title, whatever the length of the change document.
      assert.equal(readFileSync(join(b.root, 'body-web'), 'utf8'), 'story 1', where);
    }
  }
});

test('a repo with no commits ahead of its base gets no hook, no push and no change', async () => {
  const b = await forgeBacklog(['api', 'web']);
  commitFile(b.worktree('web'), 'b', 'b\n', 'b');
  const { result } = await runOpenPr(b);
  assert.equal(result, 'success');
  assert.ok(!calls(b).some((line) => line.endsWith(' api') || line.includes('/api')));
  assert.equal(remoteSha(b, 'api'), '');
  assert.deepEqual(changesOf(b), { web: { number: 7, url: 'https://forge/web/7' } });
  // With no repo ahead, nothing at all.
  const none = await forgeBacklog();
  assert.deepEqual(await runOpenPr(none), { result: 'success', blocks: [], states: [], commits: [] });
  assert.deepEqual(calls(none), []);
});

test('with repo.change none, open_pr runs the hook and pushes, runs no change command and records no change', async () => {
  const b = await forgeBacklog(['web'], ['web']);
  commitFile(b.worktree('web'), 'b', 'b\n', 'b');
  const sha = localSha(b, 'web');
  const ref = `refs/heads/${b.branch}`;
  const { result, blocks, states, commits } = await runOpenPr(b);
  assert.equal(result, 'success');
  assert.deepEqual(blocks, []);
  assert.deepEqual(states, []);
  assert.deepEqual(commits, []);
  const zero = '0'.repeat(sha.length);
  assert.deepEqual(calls(b), [`hook origin ${originUrl(b, 'web')}`, `${ref} ${sha} ${ref} ${zero}`]);
  assert.equal(remoteSha(b, 'web'), sha);
  assert.equal(changesOf(b), undefined);
});

test('with repo.change none, a refusing hook gives failure and one change.md block, as with a forge', async () => {
  const b = await forgeBacklog(['web'], ['web']);
  commitFile(b.worktree('web'), 'b', 'b\n', 'b');
  writeFileSync(join(b.root, 'refuse'), '');
  const { result, blocks, states } = await runOpenPr(b);
  assert.deepEqual(result, { outcome: 'failure', note: 'web: the pre-push hook exited 1' });
  assert.equal(remoteSha(b, 'web'), '');
  assert.deepEqual(states, []);
  assert.equal(changesOf(b), undefined);
  assert.equal(blocks.length, 1);
  assert.match(blocks[0], /^## deliver\/open_pr: web\n\nThe command `git hook run pre-push` exited 1\.\n\n/);
  assert.match(blocks[0], /\nError: the hook refused\n```$/);
});

test('a repo with repo.change none beside a repo with the group: only the second gets its change', async () => {
  const b = await forgeBacklog(['api', 'web'], ['api']);
  commitFile(b.worktree('api'), 'b', 'b\n', 'b');
  commitFile(b.worktree('web'), 'b', 'b\n', 'b');
  const { result, commits } = await runOpenPr(b);
  assert.equal(result, 'success');
  assert.equal(remoteSha(b, 'api'), localSha(b, 'api'));
  assert.equal(remoteSha(b, 'web'), localSha(b, 'web'));
  assert.deepEqual(
    calls(b).filter((line) => !line.startsWith('hook ') && !line.startsWith('refs/')),
    ['find web', 'open web story 1', 'find web'],
  );
  assert.deepEqual(changesOf(b), { web: { number: 7, url: 'https://forge/web/7' } });
  assert.deepEqual(commits, ['change web']);
});

test('a refusing hook gives failure and one change.md block, and the remote does not get the branch', async () => {
  const b = await forgeBacklog();
  commitFile(b.worktree('web'), 'b', 'b\n', 'b');
  writeFileSync(join(b.root, 'refuse'), '');
  const { result, blocks, states } = await runOpenPr(b);
  assert.deepEqual(result, { outcome: 'failure', note: 'web: the pre-push hook exited 1' });
  assert.equal(remoteSha(b, 'web'), '');
  assert.ok(!calls(b).includes('find web'));
  assert.deepEqual(states, []);
  assert.equal(changesOf(b), undefined);
  assert.equal(blocks.length, 1);
  assert.match(blocks[0], /^## deliver\/open_pr: web\n\nThe command `git hook run pre-push` exited 1\.\n\n/);
  assert.match(blocks[0], /Failure excerpt:\n\n```text\n(?:.*\n)*100\nError: the hook refused\n```/);
  const last = blocks[0].slice(blocks[0].indexOf('Last 80 lines:'));
  assert.equal(last.split('\n').length, 80 + 4);
  assert.match(last, /\n100\nError: the hook refused\n```$/);
});

test('open_pr_hook_exit_codes: a hook that exits non-zero, with any status, gives failure and one block', async () => {
  const hook = (/** @type {any} */ b) => join(b.root, 'hooks', 'pre-push');
  for (const [what, line, code] of /** @type {const} */ ([
    ['exit 2', 'exit 2', 2],
    ['exit 125', 'exit 125', 125],
    ['exit 126', 'exit 126', 126],
    ['exit 127', 'exit 127', 127],
    ['exit 128', 'exit 128', 128],
    ['exit 129', 'exit 129', 129],
    ['exit 255', 'exit 255', 255],
    // git hands on a hook that a signal ended as 128 + the signal's number.
    ['a signal ends the hook', 'kill -TERM $$', 143],
  ])) {
    const b = await forgeBacklog();
    commitFile(b.worktree('web'), 'b', 'b\n', 'b');
    writeFileSync(hook(b), `#!/bin/sh\necho "Error: refused" >&2\n${line}\n`, { mode: 0o755 });
    const { result, blocks, states } = await runOpenPr(b);
    assert.deepEqual(result, { outcome: 'failure', note: `web: the pre-push hook exited ${code}` }, what);
    assert.equal(blocks.length, 1, what);
    assert.match(
      blocks[0],
      new RegExp(`^## deliver/open_pr: web\\n\\nThe command \`git hook run pre-push\` exited ${code}\\.`),
      what,
    );
    assert.deepEqual(states, [], what);
    assert.equal(remoteSha(b, 'web'), '', what);
  }

  // Exit 0 passes, and the branch is pushed.
  const passes = await forgeBacklog();
  commitFile(passes.worktree('web'), 'b', 'b\n', 'b');
  writeFileSync(hook(passes), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  assert.equal((await runOpenPr(passes)).result, 'success');
  assert.equal(remoteSha(passes, 'web'), localSha(passes, 'web'));

  // A signal that ends git itself is no answer of the hook: a crash, and nothing is pushed.
  const killed = await forgeBacklog();
  commitFile(killed.worktree('web'), 'b', 'b\n', 'b');
  const bin = gitBefore('hook', 'kill -KILL $$');
  await assert.rejects(
    withEnv({ PATH: `${bin}:${process.env.PATH}` }, () => runOpenPr(killed)),
    /^Error: web: git hook run pre-push: git hook run pre-push was ended by SIGKILL/,
  );
  assert.equal(remoteSha(killed, 'web'), '');
});

test("a hook that refuses in the second repo keeps the first repo's change; a skipped repo keeps its recorded change", async () => {
  const b = await forgeBacklog(['api', 'web']);
  // The hook refuses only in the worktree of web.
  const hook = join(b.root, 'hooks', 'pre-push');
  const onlyWeb = 'test "${PWD##*/}" != web';
  writeFileSync(hook, readFileSync(hook, 'utf8').replace(`test ! -e ${join(b.root, 'refuse')}`, onlyWeb));
  commitFile(b.worktree('api'), 'b', 'b\n', 'b');
  commitFile(b.worktree('web'), 'b', 'b\n', 'b');
  const refused = await runOpenPr(b);
  assert.deepEqual(refused.result, { outcome: 'failure', note: 'web: the pre-push hook exited 1' });
  assert.equal(refused.blocks.length, 1);
  assert.match(refused.blocks[0], /^## deliver\/open_pr: web\n/);
  assert.deepEqual(changesOf(b), { api: { number: 7, url: 'https://forge/api/7' } });
  assert.equal(remoteSha(b, 'api'), localSha(b, 'api'));
  assert.equal(remoteSha(b, 'web'), '');

  // With api's change in state.json and only web ahead, the step keeps api's and adds web's.
  await storeWrite(b.ctx, { message: 'chore: api change' }, (w) => [
    w.state(b.id, { status: 'draft', run: 'idle', changes: { api: { number: 3, url: 'https://forge/api/3' } } }),
  ]);
  git(b.worktree('api'), 'push', '-q', 'origin', `${b.branch}:main`);
  git(b.worktree('api'), 'fetch', '-q', 'origin');
  writeFileSync(hook, readFileSync(hook, 'utf8').replace(onlyWeb, 'true'));
  const merged = await runOpenPr(b);
  assert.equal(merged.result, 'success');
  assert.deepEqual(changesOf(b), {
    api: { number: 3, url: 'https://forge/api/3' },
    web: { number: 7, url: 'https://forge/web/7' },
  });
});

test("open_pr_records_prior_change_on_later_crash: a crash in web keeps api's open change in state.json", async () => {
  // Each point after api opened its change where web's part of the step can crash.
  for (const [what, crash, error] of /** @type {const} */ ([
    [
      'the hook run of web is killed',
      () => ({
        PATH: `${gitBefore('hook', 'case $PWD in */web) kill -KILL $$;; esac')}:${process.env.PATH}`,
      }),
      /^web: git hook run pre-push: .*SIGKILL/,
    ],
    [
      'the push of web fails',
      (/** @type {any} */ b) => {
        writeFileSync(join(originUrl(b, 'web'), 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      },
      /^web: git push --no-verify/,
    ],
    [
      "web's change.find prints no JSON",
      (/** @type {any} */ b) => writeFileSync(join(b.root, 'find-out-web'), 'broken'),
      /^web: change\.find .* printed no JSON array/,
    ],
    [
      "web's change.open fails",
      (/** @type {any} */ b) => writeFileSync(join(b.root, 'open-fail-web'), ''),
      /^web: change\.open .* exited 1/,
    ],
    [
      "web's change.find lists no change after change.open",
      (/** @type {any} */ b) => writeFileSync(join(b.root, 'open-noop-web'), ''),
      /^web: change\.find .* listed no open change after change\.open$/,
    ],
  ])) {
    const b = await forgeBacklog(['api', 'web']);
    commitFile(b.worktree('api'), 'b', 'b\n', 'b');
    commitFile(b.worktree('web'), 'b', 'b\n', 'b');
    const env = crash(b) ?? {};
    await assert.rejects(
      withEnv(env, () => runOpenPr(b)),
      (/** @type {Error} */ e) => error.test(e.message),
      what,
    );
    assert.deepEqual(changesOf(b), { api: { number: 7, url: 'https://forge/api/7' } }, what);
  }
});

test('open_pr_record_change_preserves_intervening_state_write: a state.json write after the step began stays', async () => {
  const api = { number: 8, url: 'https://forge/api/8' };
  const web = { number: 7, url: 'https://forge/web/7' };
  // What another writer commits after the step began and before the step's commit, and what state.json then holds.
  for (const [what, written, changes, commits] of /** @type {const} */ ([
    ["another repo's change", { api }, { api, web }, ['change web']],
    ['the same change of web', { web }, { web }, []],
    ['the same change of web, beside another repo', { api, web }, { api, web }, []],
    ['another change of web', { web: { number: 3, url: 'https://forge/web/3' } }, { web }, ['change web']],
  ])) {
    const b = await forgeBacklog();
    commitFile(b.worktree('web'), 'b', 'b\n', 'b');
    const other = () =>
      storeWrite(b.ctx, { message: 'chore: other writer' }, (w) => [
        w.state(b.id, { ...readState(b.ctx, existingItem(b.ctx, b.id)), changes: written }),
      ]);
    const ran = await runOpenPr(b, undefined, other);
    assert.equal(ran.result, 'success', what);
    assert.deepEqual(changesOf(b), changes, what);
    assert.deepEqual(ran.commits, commits, what);
  }

  // A rejected commit is a crash, and state.json keeps what the other writer wrote.
  const b = await forgeBacklog();
  commitFile(b.worktree('web'), 'b', 'b\n', 'b');
  const rejected = async () => {
    await storeWrite(b.ctx, { message: 'chore: other writer' }, (w) => [
      w.state(b.id, { ...readState(b.ctx, existingItem(b.ctx, b.id)), changes: { api } }),
    ]);
    throw new Error('the commit was rejected');
  };
  await assert.rejects(runOpenPr(b, undefined, rejected), { message: 'the commit was rejected' });
  assert.deepEqual(changesOf(b), { api });
});

test('change.open runs when change.find lists none, and no change after it is a crash', async () => {
  const b = await forgeBacklog();
  commitFile(b.worktree('web'), 'b', 'b\n', 'b');
  writeFileSync(join(b.root, 'open-noop'), '');
  await assert.rejects(runOpenPr(b), {
    message: 'web: change.find `sh ../../../find.sh {{repo}}` listed no open change after change.open',
  });
  assert.deepEqual(calls(b).slice(2), ['find web', 'open web story 1', 'find web']);
});

test('change.find output that is not a JSON array of { number, url } is a crash that names the command', async () => {
  const what = 'web: change.find `sh ../../../find.sh {{repo}}` printed no JSON array of { number, url }';
  for (const [out, why] of [
    ['not json', /^: Unexpected token/],
    ['{"number":1,"url":"u"}', /^: \/: must be array$/],
    ['[{"number":"1","url":"u"}]', /^: \/0\/number: must be integer$/],
    ['[{"number":1}]', /^: \/0\/url: must have required property 'url'$/],
  ]) {
    const b = await forgeBacklog();
    commitFile(b.worktree('web'), 'b', 'b\n', 'b');
    writeFileSync(join(b.root, 'find-out'), out);
    await assert.rejects(
      runOpenPr(b),
      (/** @type {Error} */ error) => error.message.startsWith(what) && why.test(error.message.slice(what.length)),
      out,
    );
  }
});

test('a push that fails after the hook passed is a crash', async () => {
  const b = await forgeBacklog();
  commitFile(b.worktree('web'), 'b', 'b\n', 'b');
  const origin = originUrl(b, 'web');
  writeFileSync(join(origin, 'hooks', 'pre-receive'), '#!/bin/sh\necho no pushes today >&2\nexit 1\n', {
    mode: 0o755,
  });
  await assert.rejects(runOpenPr(b), (/** @type {Error} */ error) =>
    error.message.startsWith(`web: git push --no-verify -u origin ${b.branch}: `),
  );
  assert.ok(calls(b)[0].startsWith('hook origin '));
  assert.equal(remoteSha(b, 'web'), '');
});

test('open_pr prints the gh credential helper advisory before its first push', async () => {
  const b = await forgeBacklog();
  commitFile(b.worktree('web'), 'b', 'b\n', 'b');
  const global = join(mkTempDir('bl-open-pr-gitconfig-'), 'gitconfig');
  writeFileSync(global, '[credential]\n\thelper = !gh auth git-credential\n');
  const { value, chunks } = await stderrOfAsync(() => withEnv({ GIT_CONFIG_GLOBAL: global }, () => runOpenPr(b)));
  assert.equal(value.result, 'success');
  assert.match(
    chunks.join(''),
    /^GitHub CLI credential helper detected:\n {2}- credential\.helper: !gh auth git-credential\n/m,
  );
});

test('open_pr reports the change of each repo that it pushed, and each repo with no commits to push', async () => {
  const b = await forgeBacklog(['api', 'web']);
  commitFile(b.worktree('web'), 'b', 'b\n', 'b');
  const opened = await boxMessages(() => runOpenPr(b));
  assert.equal(opened.result.result, 'success');
  assert.deepEqual(opened.messages, ['api: no commits to push', 'web: change #7 https://forge/web/7']);

  // A hook that refuses gives no message for its repo.
  const refused = await forgeBacklog();
  commitFile(refused.worktree('web'), 'b', 'b\n', 'b');
  writeFileSync(join(refused.root, 'refuse'), '');
  const failed = await boxMessages(() => stderrOfAsync(() => runOpenPr(refused)));
  assert.deepEqual(failed.result.value.result, { outcome: 'failure', note: 'web: the pre-push hook exited 1' });
  assert.deepEqual(failed.messages, []);
});
