/**
 * The repo contexts and the worktree snapshot of `next/steps/worktrees.js` (F-141 D6, F-143 D3).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { runChild } from '../lib/child.js';
import { fixture, itemStatusLines, storeContext } from '../test/helpers/config-fixture.js';
import { withEnv } from '../test/helpers/env.js';
import { conflictedMerge, git, gitBefore, initRepo, REAL_GIT, tempRepo } from '../test/helpers/git.js';
import { prepareBacklog } from '../test/helpers/prepare-backlog.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import {
  baseTip,
  changed,
  clean,
  conflictFree,
  deleteLocalBranch,
  gitYes,
  isWorktree,
  localTip,
  mergeInProgress,
  parentUnit,
  repoContext,
  repoContexts,
  snapshot,
} from './worktrees.js';

test('parentUnit gives the work unit of a child, and null for a loose item and a work unit (F-184 D4)', () => {
  assert.equal(parentUnit({ id: 'S-1', record: { unit: 'F-1' } }), 'F-1');
  assert.equal(parentUnit({ id: 'S-1', record: { unit: 'S-1' } }), null);
  assert.equal(parentUnit({ id: 'T-1', record: { unit: null } }), null);
});

test("baseTip fetches a loose item's base from origin, and reads a child's base as a local branch with no fetch (F-184 D4)", async () => {
  const b = await prepareBacklog();
  const repo_path = b.origins.web.path;
  const context = (/** @type {string} */ base) => repoContext(b.ctx, 'web', b.branch, base);
  // Origin's main is ahead of the main checkout's: a loose item's tip is what the fetch brought.
  b.origins.web.bobPushes('b', 'b\n', 'Bob on main');
  for (const unit of [b.id, null]) {
    const tip = baseTip({ id: b.id, record: { unit } }, context('main'));
    assert.deepEqual(tip, { ref: 'origin/main', tip: git(repo_path, 'rev-parse', 'refs/remotes/origin/main') });
  }
  assert.notEqual(git(repo_path, 'rev-parse', 'refs/heads/main'), git(repo_path, 'rev-parse', 'origin/main'));

  // A child's base is its parent's local branch: `x` here. Origin cannot be reached, so a fetch would fail.
  git(repo_path, 'remote', 'set-url', 'origin', join(b.root, 'gone'));
  const child = { id: b.id, record: { unit: 'F-1' } };
  assert.deepEqual(baseTip(child, context('x')), { ref: 'x', tip: git(repo_path, 'rev-parse', 'refs/heads/x') });
  assert.throws(() => baseTip(child, context('nope')), { message: /^web: git rev-parse --verify refs\/heads\/nope: / });
  assert.throws(() => baseTip({ id: b.id, record: { unit: b.id } }, context('main')), {
    message: /^web: git fetch origin main: /,
  });
});

test('repoContexts gives [] with no bases, and one context per repo of bases, sorted by repo (F-143 D3)', () => {
  const state = (/** @type {Record<string, string>|undefined} */ bases) =>
    JSON.stringify({ status: 'draft', run: 'idle', ...(bases === undefined ? {} : { bases }) });
  const dirs = fixture({
    'backlog/backlog.yaml': [
      'color_scheme: mocha',
      'language: en',
      'worktrees: ../trees',
      'id_prefixes: { S: story }',
      'repos:',
      '  web: { path: ../web }',
      '  api: { path: ../code/api }',
      '',
    ].join('\n'),
    'backlog/config/items/story.yaml': `dir: stories\n${itemStatusLines('story')}`,
    'backlog/stories/S1-not-prepared/state.json': state(undefined),
    'backlog/stories/S2-Two-Repos/state.json': state({ web: 'main', api: 'develop' }),
    'backlog/stories/S3-gone/state.json': state({ gone: 'main' }),
  });
  const ctx = storeContext(dirs);
  assert.deepEqual(repoContexts({ ...ctx, id: 'S-1' }), []);
  const branch = 's2-two-repos';
  const worktree = (/** @type {string} */ repo) => join(dirs.home, 'trees', branch, repo);
  assert.deepEqual(repoContexts({ ...ctx, id: 'S-2' }), [
    { repo: 'api', repo_path: join(dirs.home, 'code', 'api'), worktree_path: worktree('api'), branch, base: 'develop' },
    { repo: 'web', repo_path: join(dirs.home, 'web'), worktree_path: worktree('web'), branch, base: 'main' },
  ]);
  // A recorded repo that backlog.yaml no longer has is an error that names it.
  assert.throws(() => repoContexts({ ...ctx, id: 'S-3' }), {
    message: 'backlog.yaml has no repo entry gone under repos',
  });
});

test('repo_context_rejects_unsafe_repo_names: a worktree stays directly under the unit directory', () => {
  const backlogDir = '/b/backlog';
  const names = ['safe', '.hidden', 'a/b', '..', '../other', '../../outside', '.', '/abs'];
  const repos = Object.fromEntries(names.map((name) => [name, { path: 'repo' }]));
  // A configuration that skipped the schema: repoPaths checks the name itself.
  const ctx = /** @type {any} */ ({ backlogDir, config: { scope: () => ({ repos, worktrees: 'worktrees' }) } });
  for (const name of ['safe', '.hidden']) {
    assert.equal(repoContext(ctx, name, 'branch', 'main').worktree_path, join(backlogDir, 'worktrees', 'branch', name));
  }
  for (const name of ['a/b', '..', '../other', '../../outside', '.', '/abs']) {
    assert.throws(() => repoContext(ctx, name, 'branch', 'main'), {
      message: `the repo name ${name} is not one path segment: must match pattern "^(?!\\.\\.?$)[^/]+$"`,
    });
  }
});

test("snapshot gives each repo's HEAD, status and a hash of its uncommitted content", () => {
  const a = tempRepo('a');
  const b = tempRepo('b');
  writeFileSync(join(b.worktree_path, 'new'), '');
  const taken = snapshot([a, b]);
  assert.deepEqual(
    taken.map(({ content, ...rest }) => rest),
    [
      { repo: 'a', head: git(a.worktree_path, 'rev-parse', 'HEAD'), status: '' },
      { repo: 'b', head: git(b.worktree_path, 'rev-parse', 'HEAD'), status: '?? new' },
    ],
  );
  assert.match(taken[0].content, /^[0-9a-f]{64}$/);
  assert.notEqual(taken[0].content, taken[1].content);
});

test('snapshot gives a repo whose worktree is gone no HEAD, status or content, and does not throw (F-183 Decision A4)', () => {
  const a = tempRepo('a');
  const gone = tempRepo('gone');
  rmSync(gone.worktree_path, { recursive: true });
  const taken = snapshot([a, gone]);
  assert.equal(taken[0].head, git(a.worktree_path, 'rev-parse', 'HEAD'));
  assert.deepEqual(taken[1], { repo: 'gone', head: null, status: '', content: '' });
  assert.equal(changed(taken, [a, gone]), false);
});

test('changed_detects_content_edits_with_stable_git_status', () => {
  /** Each row: a setup before the snapshot, and an edit after it that leaves `git status` as it was. */
  const rows = [
    {
      name: 'a modified tracked file, edited again',
      setup: (/** @type {string} */ dir) => writeFileSync(join(dir, 'a'), 'one\n'),
      edit: (/** @type {string} */ dir) => writeFileSync(join(dir, 'a'), 'two\n'),
    },
    {
      name: 'a staged and modified tracked file, edited again',
      setup: (/** @type {string} */ dir) => {
        writeFileSync(join(dir, 'a'), 'one\n');
        git(dir, 'add', 'a');
        writeFileSync(join(dir, 'a'), 'two\n');
      },
      edit: (/** @type {string} */ dir) => writeFileSync(join(dir, 'a'), 'three\n'),
    },
    {
      name: 'an untracked file, edited',
      setup: (/** @type {string} */ dir) => writeFileSync(join(dir, 'new'), 'one\n'),
      edit: (/** @type {string} */ dir) => writeFileSync(join(dir, 'new'), 'two\n'),
    },
    {
      name: 'an untracked directory, with one more file',
      setup: (/** @type {string} */ dir) => {
        mkdirSync(join(dir, 'd'));
        writeFileSync(join(dir, 'd', 'one'), '');
      },
      edit: (/** @type {string} */ dir) => writeFileSync(join(dir, 'd', 'two'), ''),
    },
    {
      name: 'an untracked link, to another target',
      setup: (/** @type {string} */ dir) => symlinkSync('a', join(dir, 'link')),
      edit: (/** @type {string} */ dir) => {
        rmSync(join(dir, 'link'));
        symlinkSync('b', join(dir, 'link'));
      },
    },
  ];
  for (const { name, setup, edit } of rows) {
    const repo = tempRepo('a');
    setup(repo.worktree_path);
    const before = snapshot([repo]);
    assert.equal(changed(before, [repo]), false, `${name}: no edit yet`);
    edit(repo.worktree_path);
    assert.equal(snapshot([repo])[0].status, before[0].status, `${name}: git status is the same`);
    assert.equal(changed(before, [repo]), true, name);
  }
});

test('changed_detects_nested_repository_content_edits', () => {
  /**
   * A nested repository at `<dir>/nested` with the file `seed` committed.
   * @param {string} dir
   */
  const nest = (dir) => {
    const nested = join(dir, 'nested');
    mkdirSync(nested);
    initRepo(nested);
    writeFileSync(join(nested, 'seed'), 'before\n');
    git(nested, 'add', 'seed');
    git(nested, 'commit', '-q', '-m', 'seed');
    return nested;
  };
  /** The nested repository as a committed gitlink of the outer repo. */
  const gitlink = (/** @type {string} */ dir) => {
    const nested = nest(dir);
    git(dir, 'add', 'nested');
    git(dir, 'commit', '-q', '-m', 'gitlink');
    return nested;
  };
  /** Each row: a setup before the snapshot, and an edit after it that leaves the outer `git status` as it was. */
  const rows = [
    {
      name: 'an untracked nested repository, a committed file edited',
      setup: nest,
      edit: (/** @type {string} */ dir) => writeFileSync(join(dir, 'nested', 'seed'), 'after\n'),
    },
    {
      name: 'an untracked nested repository, a dirty file edited again',
      setup: (/** @type {string} */ dir) => writeFileSync(join(nest(dir), 'seed'), 'one\n'),
      edit: (/** @type {string} */ dir) => writeFileSync(join(dir, 'nested', 'seed'), 'two\n'),
    },
    {
      name: 'an untracked nested repository, an untracked file inside edited',
      setup: (/** @type {string} */ dir) => writeFileSync(join(nest(dir), 'new'), 'one\n'),
      edit: (/** @type {string} */ dir) => writeFileSync(join(dir, 'nested', 'new'), 'two\n'),
    },
    {
      name: 'an untracked nested repository with no commit, a file edited',
      setup: (/** @type {string} */ dir) => {
        mkdirSync(join(dir, 'nested'));
        initRepo(join(dir, 'nested'));
        writeFileSync(join(dir, 'nested', 'new'), 'one\n');
      },
      edit: (/** @type {string} */ dir) => writeFileSync(join(dir, 'nested', 'new'), 'two\n'),
    },
    {
      name: 'an untracked nested repository, a new commit inside',
      setup: nest,
      edit: (/** @type {string} */ dir) => git(join(dir, 'nested'), 'commit', '-q', '--allow-empty', '-m', 'more'),
    },
    {
      name: 'a dirty tracked gitlink, edited again',
      setup: (/** @type {string} */ dir) => writeFileSync(join(gitlink(dir), 'seed'), 'one\n'),
      edit: (/** @type {string} */ dir) => writeFileSync(join(dir, 'nested', 'seed'), 'two\n'),
    },
    {
      name: 'a staged gitlink, a file inside edited',
      setup: (/** @type {string} */ dir) => {
        nest(dir);
        git(dir, 'add', 'nested');
        writeFileSync(join(dir, 'nested', 'seed'), 'one\n');
      },
      edit: (/** @type {string} */ dir) => writeFileSync(join(dir, 'nested', 'seed'), 'two\n'),
    },
    {
      name: 'a repository nested in an untracked nested repository, a file edited',
      setup: (/** @type {string} */ dir) => nest(nest(dir)),
      edit: (/** @type {string} */ dir) => writeFileSync(join(dir, 'nested', 'nested', 'seed'), 'after\n'),
    },
  ];
  for (const { name, setup, edit } of rows) {
    const repo = tempRepo('a');
    setup(repo.worktree_path);
    const before = snapshot([repo]);
    assert.equal(changed(before, [repo]), false, `${name}: no edit yet`);
    edit(repo.worktree_path);
    assert.equal(snapshot([repo])[0].status, before[0].status, `${name}: git status is the same`);
    assert.equal(changed(before, [repo]), true, name);
  }
});

test('changed is true after a commit and after an uncommitted file, and false with no change', () => {
  const a = tempRepo('a');
  const b = tempRepo('b');
  const before = snapshot([a, b]);
  assert.equal(changed(before, [a, b]), false, 'no change');
  writeFileSync(join(b.worktree_path, 'new'), '');
  assert.equal(changed(before, [a, b]), true, 'an uncommitted file');
  git(b.worktree_path, 'add', 'new');
  git(b.worktree_path, 'commit', '-q', '-m', 'new');
  assert.equal(changed(before, [a, b]), true, 'a commit');
  assert.equal(changed(snapshot([a, b]), [a, b]), false, 'no change after the commit');
});

test('clean is false while one repo has an uncommitted change, and true after it is committed', () => {
  const a = tempRepo('a');
  const b = tempRepo('b');
  assert.equal(clean([a, b]), true);
  writeFileSync(join(a.worktree_path, 'a'), 'changed\n');
  assert.equal(clean([a, b]), false);
  git(a.worktree_path, 'commit', '-q', '-am', 'changed');
  assert.equal(clean([a, b]), true);
  assert.equal(clean([]), true, 'no repos');
  assert.equal(changed([], []), false, 'no repos');
});

test('conflictFree is false during a merge, with unmerged entries and with an added marker, and true once resolved (F-183)', () => {
  const { repo, cwd, joined } = conflictedMerge('a');
  assert.equal(conflictFree([repo], joined), false, 'a conflicted merge in progress');
  // Each case below has one cause only. Unmerged entries, with no marker and no merge in progress
  // (MERGE_HEAD removed by hand).
  const markers = readFileSync(join(cwd, 'a'), 'utf8');
  writeFileSync(join(cwd, 'a'), 'resolved\n');
  const mergeHead = git(cwd, 'rev-parse', 'MERGE_HEAD');
  rmSync(join(cwd, '.git', 'MERGE_HEAD'));
  assert.equal(conflictFree([repo], joined), false, 'unmerged entries');
  writeFileSync(join(cwd, '.git', 'MERGE_HEAD'), `${mergeHead}\n`);
  git(cwd, 'add', 'a');
  assert.equal(conflictFree([repo], joined), false, 'a merge in progress with no unmerged entry');
  // The markers committed as the resolution.
  writeFileSync(join(cwd, 'a'), markers);
  git(cwd, 'add', 'a');
  git(cwd, 'commit', '-q', '--no-edit');
  assert.equal(conflictFree([repo], joined), false, 'a committed <<<<<<< and >>>>>>> line');
  // Only a >>>>>>> line left.
  writeFileSync(join(cwd, 'a'), 'work\n>>>>>>>\n');
  git(cwd, 'commit', '-q', '-am', 'half');
  assert.equal(conflictFree([repo], joined), false, 'a committed >>>>>>> line at the line end');
  // Resolved: a Markdown underline of seven `=`, a trailing space, and longer runs are no markers;
  // the `<<<<<<< old` line of `kept` was on the base already.
  writeFileSync(join(cwd, 'a'), 'Title\n=======\ntrailing \n<<<<<<<< eight\n>>>>>>>x\n');
  git(cwd, 'commit', '-q', '-am', 'resolved');
  assert.equal(conflictFree([repo], joined), true, 'resolved and committed');
  assert.equal(conflictFree([], {}), true, 'no repos');
});

test('git_yes_failure_is_an_error: a git probe answers yes or no only for exit 0 or 1, never for a failure (F-183)', () => {
  const repo = tempRepo('a');
  const cwd = repo.worktree_path;
  assert.equal(gitYes('a', cwd, ['rev-parse', '-q', '--verify', 'refs/heads/main']), true);
  assert.equal(gitYes('a', cwd, ['rev-parse', '-q', '--verify', 'refs/heads/none']), false);
  assert.equal(mergeInProgress('a', cwd), false);
  assert.throws(() => gitYes('a', cwd, ['merge-base', '--is-ancestor', 'HEAD', '0'.repeat(40)]), {
    message: /^a: git merge-base --is-ancestor HEAD 0{40}: fatal: /,
  });
  /** @type {Array<[string, () => unknown, RegExp]>} each probe, while git cannot start */
  const probes = [
    ['gitYes', () => gitYes('a', cwd, ['rev-parse', '-q', '--verify', 'refs/heads/main']), /^a: git rev-parse /],
    ['mergeInProgress', () => mergeInProgress('a', cwd), /^a: git rev-parse -q --verify MERGE_HEAD: /],
    ['isWorktree', () => isWorktree(repo), /^a: git worktree list: /],
    ['snapshot', () => snapshot([repo]), /^a: git worktree list: /],
  ];
  for (const [name, probe, message] of probes) {
    assert.throws(() => withEnv({ PATH: '/nonexistent' }, probe), { message }, name);
  }
});

test('local_tip_distinguishes_dangling_ref_from_absence: only a missing ref is no branch (F-221)', () => {
  const repo = tempRepo('a');
  const cwd = repo.worktree_path;
  const head = git(cwd, 'rev-parse', 'HEAD');
  git(cwd, 'symbolic-ref', 'refs/heads/linked', 'refs/heads/main');
  git(cwd, 'symbolic-ref', 'refs/heads/dangling', 'refs/heads/missing');
  writeFileSync(join(cwd, '.git', 'refs', 'heads', 'broken'), 'not an object name\n');
  /** [the branch, its tip, or the start of the error] */
  const CASES = [
    ['main', head],
    ['linked', head],
    ['absent', null],
    [
      'dangling',
      /^a: git show-ref --exists refs\/heads\/dangling: refs\/heads\/dangling is there, but git cannot resolve it$/,
    ],
    ['broken', /^a: git show-ref --exists refs\/heads\/broken: /],
  ];
  for (const [branch, end] of CASES) {
    if (end instanceof RegExp) assert.throws(() => localTip('a', cwd, branch), { message: end }, branch);
    else assert.equal(localTip('a', cwd, branch), end, branch);
  }
  // A branch that another caller makes after the first lookup gives its tip.
  const bin = gitBefore('show-ref', `${JSON.stringify(REAL_GIT)} update-ref refs/heads/late HEAD`);
  assert.equal(
    withEnv({ PATH: `${bin}:${process.env.PATH}` }, () => localTip('a', cwd, 'late')),
    head,
  );
  // git that cannot start is an error too.
  assert.throws(() => withEnv({ PATH: '/nonexistent' }, () => localTip('a', cwd, 'absent')), {
    message: /^a: git rev-parse -q --verify refs\/heads\/absent: /,
  });
});

test('branch_recreation_keeps_new_configuration: a branch delete removes no configuration of a later branch (F-221)', () => {
  const real = JSON.stringify(REAL_GIT);
  /**
   * The shell line of another writer that makes the branch `name` again, then gives it its own upstream; each
   * write that fails makes its marker file.
   */
  const writer = (/** @type {string} */ name, /** @type {{ ref: string, config: string }} */ failed) =>
    `${real} update-ref refs/heads/${name} HEAD 2>/dev/null || : > ${JSON.stringify(failed.ref)}; ` +
    `${real} config branch.${name}.remote new-origin 2>/dev/null || : > ${JSON.stringify(failed.config)}`;
  /**
   * [name, the branch, whether it is there at the lookup, when the writer acts: before the delete, or as a git
   * command whose arguments match the shell `case` pattern starts; null for no writer]
   */
  const CASES = [
    ['branch_created_after_absent_lookup_keeps_its_configuration', 'demo', false, 'before'],
    ['the branch is made again after the delete', 'demo', true, ['rev-parse', '*--git-path*']],
    ['the branch is made again while bl lists the configuration', 'demo', true, ['config', '*--name-only*']],
    ['branch_recreated_after_final_lookup_keeps_configuration', 'demo', true, ['config', '*--remove-section*']],
    [
      'the branch is made again as bl removes the configuration of a branch it found absent',
      'demo',
      false,
      ['config', '*--remove-section*'],
    ],
    ['the branch is made again as bl looks it up under the locks', 'demo', true, ['rev-parse', '*--verify*']],
    ['no other writer', 'demo', true, null],
    ['no other writer, a branch whose ref directory git removed with it', 'feat/demo', true, null],
  ];
  for (const [name, demo, there, when] of CASES) {
    const repo = tempRepo('a');
    const cwd = repo.worktree_path;
    const dir = mkTempDir('bl-writer-');
    const failed = { ref: join(dir, 'ref'), config: join(dir, 'config') };
    if (there) git(cwd, 'branch', demo);
    git(cwd, 'config', `branch.${demo}.remote`, 'old-origin');
    const tip = localTip('a', cwd, demo);
    assert.equal(tip === null, !there, name);
    if (when === 'before') runChild('sh', ['-c', writer(demo, failed)], { cwd });
    const bin = Array.isArray(when)
      ? gitBefore(when[0], `case "$*" in ${when[1]}) ${writer(demo, failed)};; esac`)
      : null;
    const remove = () => deleteLocalBranch('a', cwd, demo, tip, 'cleanup');
    if (bin === null) remove();
    else withEnv({ PATH: `${bin}:${process.env.PATH}` }, remove);
    const remote =
      runChild('git', ['config', `branch.${demo}.remote`], { cwd, encoding: 'utf8' }).stdout.trim() || null;
    const branch = localTip('a', cwd, demo);
    if (when === null) {
      assert.deepEqual({ branch, remote }, { branch: null, remote: null }, name);
    } else if (branch === null) {
      // bl held the ref's lock: the writer could not make the branch, and said so.
      assert.ok(existsSync(failed.ref), `${name}: the writer's branch is gone, and its write did not fail`);
      assert.equal(remote, null, name);
    } else {
      // A branch that is there keeps a configuration: bl never removes it while a branch of that name is there.
      assert.notEqual(remote, null, `${name}: the branch is there, and bl removed its configuration`);
    }
    assert.deepEqual(
      readdirSync(join(cwd, '.git')).filter((f) => f.startsWith('config.')),
      [],
      `${name}: bl released git's config lock`,
    );
    assert.equal(existsSync(join(cwd, '.git', 'refs', 'heads', `${demo}.lock`)), false, `${name}: the ref's lock`);
  }
  // A branch with no configuration goes while another git process holds the config lock, and that lock stays.
  const repo = tempRepo('a');
  const cwd = repo.worktree_path;
  git(cwd, 'branch', 'demo');
  writeFileSync(join(cwd, '.git', 'config.lock'), '');
  deleteLocalBranch('a', cwd, 'demo', localTip('a', cwd, 'demo'), 'cleanup');
  assert.equal(localTip('a', cwd, 'demo'), null);
  assert.equal(existsSync(join(cwd, '.git', 'config.lock')), true);
});

test('is_worktree_rejects_replacement_with_stale_record: a record of the path is no proof of what is at it now (F-183)', () => {
  /**
   * The case, what it does to a linked worktree `wt` of the repo `main`, and what isWorktree gives: true, false, or
   * the error that it throws. snapshot gives a HEAD only for true, and throws the same error.
   * @type {Array<[string, (wt: string, main: string) => void, boolean | RegExp]>}
   */
  const cases = [
    ['a live worktree', () => {}, true],
    ['an absent path', (wt) => rmSync(wt, { recursive: true }), false],
    [
      'a directory without .git under the stale record',
      (wt) => {
        rmSync(wt, { recursive: true });
        mkdirSync(wt);
      },
      false,
    ],
    [
      'another repository under the stale record',
      (wt) => {
        rmSync(wt, { recursive: true });
        tempRepo('other', join(wt, '..'));
        // tempRepo made `<unit>/other`: move it to the worktree's path.
        renameSync(join(wt, '..', 'other'), wt);
      },
      false,
    ],
    [
      'an invalid .git file under the stale record',
      (wt) => {
        rmSync(wt, { recursive: true });
        mkdirSync(wt);
        writeFileSync(join(wt, '.git'), 'not this repo\n');
      },
      /^a: git rev-parse --path-format=absolute --git-common-dir --show-toplevel: fatal: invalid gitfile format/,
    ],
    [
      'a symlink to the main checkout under the stale record',
      (wt, main) => {
        rmSync(wt, { recursive: true });
        symlinkSync(main, wt);
      },
      false,
    ],
    [
      'a directory that git does not record',
      (wt, main) => {
        git(main, 'worktree', 'remove', wt);
        mkdirSync(wt);
        writeFileSync(join(wt, '.git'), `gitdir: ${join(main, '.git')}\n`);
      },
      false,
    ],
  ];
  for (const [name, make, expected] of cases) {
    const main = tempRepo('a');
    const wt = join(mkTempDir('bl-unit-'), 'a');
    git(main.repo_path, 'worktree', 'add', '-q', '-b', 'work', wt);
    const context = { ...main, worktree_path: wt, branch: 'work' };
    make(wt, main.repo_path);
    if (expected instanceof RegExp) {
      assert.throws(() => isWorktree(context), { message: expected }, name);
      assert.throws(() => snapshot([context]), { message: expected }, name);
      continue;
    }
    assert.equal(isWorktree(context), expected, name);
    assert.equal(snapshot([context])[0].head === null, !expected, name);
  }
});

test('conflictFree throws for a repo with no joined entry, and names the repo (F-183)', () => {
  const repo = tempRepo('web');
  assert.throws(() => conflictFree([repo], { api: git(repo.worktree_path, 'rev-parse', 'HEAD') }), {
    message: 'web: no joined base tip; conflict_free() runs after join',
  });
});

test('conflictFree_reports_missing_joined_in_every_repo: an earlier conflict hides no later missing entry (F-183)', () => {
  /** @type {Record<string, (cwd: string) => void>} the earlier repo's conflict, one cause each */
  const conflicts = {
    'a merge in progress': () => {},
    'unmerged entries': (cwd) => rmSync(join(cwd, '.git', 'MERGE_HEAD')),
    'an added marker': (cwd) => git(cwd, 'commit', '-q', '-am', 'markers committed'),
    'no conflict': (cwd) => {
      writeFileSync(join(cwd, 'a'), 'resolved\n');
      git(cwd, 'commit', '-q', '-am', 'resolved');
    },
  };
  for (const [name, make] of Object.entries(conflicts)) {
    const { repo, cwd, joined } = conflictedMerge('a');
    make(cwd);
    const later = tempRepo('web');
    assert.throws(
      () => conflictFree([repo, later], joined),
      {
        message: 'web: no joined base tip; conflict_free() runs after join',
      },
      name,
    );
  }
});
