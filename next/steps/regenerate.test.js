/**
 * `regenerateConflicts` of `next/steps/regenerate.js` (F-183, "`join`";
 * D-59), carried with the cases of `test/integration/merge-regenerate.test.js`
 * that still apply. Each case is a repo whose branch `feat` and whose `main`
 * change the same paths, so `git merge main` on `feat` conflicts. The repo
 * `web` of the backlog has two `repo.regenerate` definitions: `first` runs
 * `.git/first.sh` for `a.lock`, and `locks` runs `.git/gen.sh` for
 * `**\/*.lock`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { record } from '../store/record.js';
import { withEnv } from '../test/helpers/env.js';
import { git, initRepo, REAL_GIT } from '../test/helpers/git.js';
import { prepareBacklog } from '../test/helpers/prepare-backlog.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { pathMatches, regenerateConflicts } from './regenerate.js';

const backlog = await prepareBacklog({
  stages: [
    'repo.regenerate: [first, locks]',
    "first: { regenerate: 'sh .git/first.sh', paths: [a.lock] }",
    "locks: { regenerate: 'sh .git/gen.sh', paths: ['**/*.lock'] }",
  ],
});
const ctx = /** @type {any} */ ({ ...backlog.ctx, id: backlog.id, record: record(backlog.ctx, backlog.id) });

/** Whether `git …args` succeeds in `dir`. */
const ok = (/** @type {string} */ dir, /** @type {string[]} */ ...args) =>
  spawnSync('git', args, { cwd: dir, stdio: 'ignore' }).status === 0;

/** Write `text` to the repo-relative `f`. */
const put = (/** @type {string} */ f, /** @type {string} */ text) => (/** @type {string} */ dir) => {
  mkdirSync(dirname(join(dir, f)), { recursive: true });
  writeFileSync(join(dir, f), text);
};
/** Delete the repo-relative `f`. */
const del = (/** @type {string} */ f) => (/** @type {string} */ dir) => rmSync(join(dir, f));
/** Each of `changes`, in order. */
const both =
  (/** @type {Array<(dir: string) => void>} */ ...changes) =>
  (/** @type {string} */ dir) =>
    changes.forEach((change) => change(dir));

/**
 * A repo whose `base` files change on `feat` (`branch`) and on `main`
 * (`main`), in the middle of `git merge main` on `feat`, which conflicts;
 * `gen` and `first` are the scripts of the two definitions. Run
 * `regenerateConflicts` on it, with `env` set.
 * @param {{ base?: Record<string, string>, branch: (dir: string) => void, main: (dir: string) => void,
 *   gen?: string, first?: string, env?: Record<string, string> }} c
 */
async function regenerate({ base = {}, branch, main, gen = 'true', first = 'exit 1', env = {} }) {
  const dir = mkTempDir('bl-regenerate-');
  initRepo(dir);
  writeFileSync(join(dir, '.gitignore'), 'ignored.lock\n');
  for (const [f, text] of Object.entries(base)) put(f, text)(dir);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'base');
  git(dir, 'checkout', '-q', '-b', 'feat');
  branch(dir);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'branch');
  git(dir, 'checkout', '-q', 'main');
  main(dir);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'main');
  git(dir, 'checkout', '-q', 'feat');
  assert.equal(ok(dir, 'merge', '--no-edit', 'main'), false, 'the merge conflicts');
  writeFileSync(join(dir, '.git', 'gen.sh'), gen);
  writeFileSync(join(dir, '.git', 'first.sh'), first);
  const conflicted = git(dir, 'diff', '--name-only', '--diff-filter=U').split('\n').filter(Boolean);
  const context = { repo: 'web', repo_path: dir, worktree_path: dir, branch: 'feat', base: 'main' };
  const result = await withEnv(env, () => regenerateConflicts(ctx, context, conflicted));
  return { dir, conflicted, result };
}

/** Whether the path `f` has unmerged entries in `dir`. */
const unmerged = (/** @type {string} */ dir, /** @type {string} */ f) => git(dir, 'ls-files', '-u', '--', f) !== '';

test('pathMatches matches a glob, dotfiles included, and only string globs of a list', () => {
  assert.equal(pathMatches('gen.lock', ['**/*.lock']), true);
  assert.equal(pathMatches('.cfg/gen.lock', ['**/*.lock']), true);
  assert.equal(pathMatches('.gen.lock', ['*.lock']), true);
  assert.equal(pathMatches('gen.txt', ['**/*.lock']), false);
  assert.equal(pathMatches('gen.lock', undefined), false);
  assert.equal(pathMatches('gen.lock', [7]), false);
});

test('pathMatches_distinguishes_dot_and_control_character: no name or glob stands in for another', () => {
  /** @type {Array<[string, string, boolean]>} file, glob, match */
  const cases = [
    ['\u0001x', '.x', false],
    ['.x', '\u0001x', false],
    ['d/\u0001x.lock', 'd/.x.lock', false],
    ['d/.x.lock', 'd/\u0001x.lock', false],
    ['\u0001x', '\u0001x', true],
    ['.x', '.x', true],
    ['.x', '*', true],
    ['\u0001x', '*', true],
    ['.x', '?x', true],
    ['_x', 'x', false],
    ['x', '_x', false],
    ['.github/workflows/ci.yml', '.github/**', true],
    ['a/.b/c.lock', 'a/**/*.lock', true],
    ['a/b/c', 'a/*', false],
    ['src/.bar', 'src/{foo,.bar}', true],
  ];
  for (const [file, glob, match] of cases) {
    assert.equal(pathMatches(file, [glob]), match, `${JSON.stringify(file)} ${JSON.stringify(glob)}`);
  }
});

test('every conflict and output state is regenerated and staged from the branch side, or left to merge', async () => {
  const cases = [
    {
      name: 'modify/modify',
      base: { 'gen.lock': 'b\n' },
      branch: put('gen.lock', 'x\n'),
      main: put('gen.lock', 'y\n'),
      gen: 'printf R > gen.lock',
      staged: { 'gen.lock': 'R' },
    },
    {
      name: 'add/add',
      branch: put('gen.lock', 'x\n'),
      main: put('gen.lock', 'y\n'),
      gen: 'printf R > gen.lock',
      staged: { 'gen.lock': 'R' },
    },
    {
      name: 'a dotfile path',
      base: { '.cfg/gen.lock': 'b\n' },
      branch: put('.cfg/gen.lock', 'x\n'),
      main: put('.cfg/gen.lock', 'y\n'),
      gen: 'printf R > .cfg/gen.lock',
      staged: { '.cfg/gen.lock': 'R' },
    },
    {
      name: 'the command sees the branch side',
      base: { 'gen.lock': 'b\n' },
      branch: put('gen.lock', 'x\n'),
      main: put('gen.lock', 'y\n'),
      gen: 'cat gen.lock > seen.lock',
      staged: { 'gen.lock': 'x\n', 'seen.lock': 'x\n' },
    },
    {
      name: 'branch deleted, base modified, regenerated',
      base: { 'gen.lock': 'b\n' },
      branch: del('gen.lock'),
      main: put('gen.lock', 'y\n'),
      gen: 'printf R > gen.lock',
      staged: { 'gen.lock': 'R' },
    },
    {
      name: 'branch deleted, base modified, not regenerated',
      base: { 'gen.lock': 'b\n' },
      branch: del('gen.lock'),
      main: put('gen.lock', 'y\n'),
      gen: 'true',
      staged: { 'gen.lock': null },
    },
    {
      name: 'base deleted, branch modified',
      base: { 'gen.lock': 'b\n' },
      branch: put('gen.lock', 'x\n'),
      main: del('gen.lock'),
      gen: 'printf R > gen.lock',
      staged: { 'gen.lock': 'R' },
    },
    {
      name: 'new untracked output',
      base: { 'gen.lock': 'b\n' },
      branch: put('gen.lock', 'x\n'),
      main: put('gen.lock', 'y\n'),
      gen: 'printf R > gen.lock; printf N > new.lock',
      staged: { 'gen.lock': 'R', 'new.lock': 'N' },
    },
    {
      name: 'tracked modification',
      base: { 'gen.lock': 'b\n', 'other.lock': 'o\n' },
      branch: put('gen.lock', 'x\n'),
      main: put('gen.lock', 'y\n'),
      gen: 'printf R > gen.lock; printf O > other.lock',
      staged: { 'gen.lock': 'R', 'other.lock': 'O' },
    },
    {
      name: 'generated deletion',
      base: { 'gen.lock': 'b\n', 'other.lock': 'o\n' },
      branch: put('gen.lock', 'x\n'),
      main: put('gen.lock', 'y\n'),
      gen: 'printf R > gen.lock; rm other.lock',
      staged: { 'gen.lock': 'R', 'other.lock': null },
    },
    {
      name: 'ignored output',
      base: { 'gen.lock': 'b\n' },
      branch: put('gen.lock', 'x\n'),
      main: put('gen.lock', 'y\n'),
      gen: 'printf R > gen.lock; printf I > ignored.lock',
      staged: { 'gen.lock': 'R' },
      untouched: ['ignored.lock'],
    },
    {
      name: 'symlink output',
      base: { 'gen.lock': 'b\n' },
      branch: put('gen.lock', 'x\n'),
      main: put('gen.lock', 'y\n'),
      gen: 'printf R > gen.lock; ln -s gen.lock link.lock',
      staged: { 'gen.lock': 'R' },
      links: ['link.lock'],
    },
    {
      name: 'a path no definition owns',
      base: { 'gen.lock': 'b\n', 'hand.txt': 'b\n' },
      branch: both(put('gen.lock', 'x\n'), put('hand.txt', 'x\n')),
      main: both(put('gen.lock', 'y\n'), put('hand.txt', 'y\n')),
      gen: 'printf R > gen.lock',
      staged: { 'gen.lock': 'R' },
      remaining: ['hand.txt'],
    },
  ];
  for (const c of cases) {
    const { dir, result } = await regenerate(c);
    assert.deepEqual(result.failed, [], c.name);
    assert.deepEqual(result.remaining, c.remaining ?? [], c.name);
    assert.deepEqual(result.regenerated.toSorted(), [...Object.keys(c.staged), ...(c.links ?? [])].toSorted(), c.name);
    assert.equal(git(dir, 'ls-files', '-u', '--', '*.lock'), '', `${c.name}: no generated path left unmerged`);
    for (const [f, text] of Object.entries(c.staged)) {
      if (text === null) assert.equal(ok(dir, 'cat-file', '-e', `:${f}`), false, `${c.name}: ${f} staged as deleted`);
      else assert.equal(readFileSync(join(dir, f), 'utf8'), text, `${c.name}: ${f}`);
      if (text !== null) assert.equal(git(dir, 'diff', '--name-only', '--', f), '', `${c.name}: ${f} staged`);
    }
    for (const f of c.untouched ?? []) assert.equal(ok(dir, 'cat-file', '-e', `:${f}`), false, `${c.name}: ${f}`);
    for (const f of c.links ?? []) assert.equal(git(dir, 'ls-files', '-s', '--', f).split(' ')[0], '120000', c.name);
    if (c.remaining) assert.ok(unmerged(dir, 'hand.txt'), `${c.name}: hand.txt still unmerged`);
  }
});

test('a failing command is no crash: it puts every conflict state back, and is reported with its result', async () => {
  const cases = [
    {
      name: 'modify/modify',
      base: { 'gen.lock': 'b\n' },
      branch: put('gen.lock', 'x\n'),
      main: put('gen.lock', 'y\n'),
      markers: true,
    },
    { name: 'add/add', branch: put('gen.lock', 'x\n'), main: put('gen.lock', 'y\n'), markers: true },
    {
      name: 'branch deleted',
      base: { 'gen.lock': 'b\n' },
      branch: del('gen.lock'),
      main: put('gen.lock', 'y\n'),
      text: 'y\n',
    },
    {
      name: 'base deleted',
      base: { 'gen.lock': 'b\n' },
      branch: put('gen.lock', 'x\n'),
      main: del('gen.lock'),
      text: 'x\n',
    },
  ];
  for (const c of cases) {
    const gen = 'printf R > gen.lock; echo generator out; echo generator broke >&2; exit 3';
    const { dir, conflicted, result } = await regenerate({ ...c, gen });
    assert.deepEqual(result.remaining, conflicted, c.name);
    assert.deepEqual(result.regenerated, [], c.name);
    assert.equal(result.failed.length, 1, c.name);
    const [failed] = result.failed;
    assert.equal(failed.command, 'sh .git/gen.sh', c.name);
    assert.deepEqual(failed.paths, ['gen.lock'], c.name);
    assert.deepEqual(
      [failed.ran.stdout, failed.ran.stderr, failed.ran.code],
      ['generator out\n', 'generator broke\n', 3],
    );
    assert.ok(unmerged(dir, 'gen.lock'), `${c.name}: still unmerged`);
    assert.ok(existsSync(join(dir, 'gen.lock')), c.name);
    const text = readFileSync(join(dir, 'gen.lock'), 'utf8');
    if (c.markers) assert.match(text, /^<<<<<<< /m, `${c.name}: markers back`);
    if (c.text) assert.equal(text, c.text, `${c.name}: the side that is left is back`);
  }
});

test('a failing git step of a definition leaves its paths conflicted and is reported with its command', async () => {
  const steps = [
    { name: 'index read of the branch side', at: 'ls-files -u', command: /^git ls-files -u -z -- gen\.lock$/ },
    { name: 'checkout of the branch side', at: 'checkout --ours', command: /^git checkout --ours -- gen\.lock$/ },
    { name: 'output scan', at: 'status --porcelain', command: /^git status --porcelain -z --untracked-files=all$/ },
    { name: 'staging', at: 'add -A', command: /^git add -A -- gen\.lock new\.lock$/ },
  ];
  for (const s of steps) {
    // A `git` first on PATH that fails the step of `regenerateConflicts` (it alone passes --literal-pathspecs).
    const bin = mkTempDir('bl-fake-git-');
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh\nif [ "$1" = --literal-pathspecs ] && [ "$2 $3" = ${JSON.stringify(s.at)} ]; then echo "injected: $*" >&2; exit 1; fi\nexec ${JSON.stringify(REAL_GIT)} "$@"\n`,
      { mode: 0o755 },
    );
    const { dir, conflicted, result } = await regenerate({
      base: { 'gen.lock': 'b\n' },
      branch: put('gen.lock', 'x\n'),
      main: put('gen.lock', 'y\n'),
      gen: 'printf R > gen.lock; printf N > new.lock',
      env: { PATH: `${bin}:${process.env.PATH}` },
    });
    assert.deepEqual(result.remaining, conflicted, `${s.name}: the path is still to merge`);
    assert.deepEqual(result.regenerated, [], s.name);
    assert.equal(result.failed.length, 1, s.name);
    assert.match(result.failed[0].command, s.command, s.name);
    assert.match(result.failed[0].ran.stderr, /^injected: /, s.name);
    assert.equal(result.failed[0].ran.code, 1, s.name);
    assert.ok(unmerged(dir, 'gen.lock'), `${s.name}: still unmerged`);
    assert.equal(ok(dir, 'cat-file', '-e', ':new.lock'), false, `${s.name}: no output staged`);
  }
});

test('regenerate_reports_failed_conflict_rollback: a put-back that fails after the command is reported, for each branch-side shape', async () => {
  const shapes = [
    {
      name: 'modify/modify',
      base: { 'gen.lock': 'b\n' },
      branch: put('gen.lock', 'x\n'),
      main: put('gen.lock', 'y\n'),
      at: 'checkout -m',
    },
    { name: 'add/add', branch: put('gen.lock', 'x\n'), main: put('gen.lock', 'y\n'), at: 'checkout -m' },
    {
      name: 'base deleted',
      base: { 'gen.lock': 'b\n' },
      branch: put('gen.lock', 'x\n'),
      main: del('gen.lock'),
      at: 'checkout --ours',
    },
    {
      name: 'branch deleted',
      base: { 'gen.lock': 'b\n' },
      branch: del('gen.lock'),
      main: put('gen.lock', 'y\n'),
      at: 'checkout --theirs',
    },
  ];
  for (const s of shapes) {
    // A `git` first on PATH that fails the put-back only: the command leaves `.git/broke` before it fails.
    const bin = mkTempDir('bl-fake-git-');
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh\nif [ -e .git/broke ] && [ "$1" = --literal-pathspecs ] && [ "$2 $3" = ${JSON.stringify(s.at)} ]; then echo "injected: $*" >&2; exit 1; fi\nexec ${JSON.stringify(REAL_GIT)} "$@"\n`,
      { mode: 0o755 },
    );
    const { conflicted, result } = await regenerate({
      ...s,
      gen: 'printf R > gen.lock; touch .git/broke; exit 3',
      env: { PATH: `${bin}:${process.env.PATH}` },
    });
    assert.deepEqual(result.remaining, conflicted, s.name);
    assert.deepEqual(result.regenerated, [], s.name);
    assert.deepEqual(
      result.failed.map(({ command, paths, ran }) => ({ command, paths, code: ran.code })),
      [
        { command: 'sh .git/gen.sh', paths: ['gen.lock'], code: 3 },
        { command: `git ${s.at} -- gen.lock`, paths: ['gen.lock'], code: 1 },
      ],
      s.name,
    );
    assert.match(result.failed[1].ran.stderr, /^injected: /, s.name);
  }
});

test('two definitions: each takes its own paths in order, and a later one never stages a path an earlier one left', async () => {
  const { dir, result } = await regenerate({
    base: { 'a.lock': 'b\n', 'gen.lock': 'b\n' },
    branch: both(put('a.lock', 'x\n'), put('gen.lock', 'x\n')),
    main: both(put('a.lock', 'y\n'), put('gen.lock', 'y\n')),
    first: 'exit 1',
    gen: 'printf R > gen.lock; printf R > a.lock',
  });
  assert.deepEqual(result.remaining, ['a.lock']);
  assert.deepEqual(result.regenerated, ['gen.lock']);
  assert.deepEqual(
    result.failed.map(({ command, paths }) => ({ command, paths })),
    [{ command: 'sh .git/first.sh', paths: ['a.lock'] }],
  );
  assert.ok(unmerged(dir, 'a.lock'), 'a.lock still unmerged');
  assert.equal(git(dir, 'show', ':gen.lock'), 'R');

  const second = await regenerate({
    base: { 'a.lock': 'b\n', 'gen.lock': 'b\n' },
    branch: both(put('a.lock', 'x\n'), put('gen.lock', 'x\n')),
    main: both(put('a.lock', 'y\n'), put('gen.lock', 'y\n')),
    first: 'printf A > a.lock',
    gen: 'printf R > gen.lock',
  });
  assert.deepEqual(second.result, { regenerated: ['a.lock', 'gen.lock'], remaining: [], failed: [] });
  assert.deepEqual([git(second.dir, 'show', ':a.lock'), git(second.dir, 'show', ':gen.lock')], ['A', 'R']);
});
