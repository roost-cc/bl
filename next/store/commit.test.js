import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { syncBuiltinESMExports } from 'module';
import { join } from 'path';
import { withRecorder } from '../lib/command-history.js';
import { withEnv } from '../test/helpers/env.js';
import { git, gitBefore, initRepo, REAL_GIT } from '../test/helpers/git.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { commitPaths } from './commit.js';

/**
 * A backlog repo with `a.md` and `b.md` committed.
 */
function backlog() {
  const root = mkTempDir('bl-commit-');
  initRepo(root);
  writeFileSync(join(root, 'a.md'), 'a\n');
  writeFileSync(join(root, 'b.md'), 'b\n');
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'init');
  return root;
}

/**
 * The repo's `git status --porcelain` lines, sorted. The branch line goes
 * first, so the trim of `git`'s output keeps the first file line's leading
 * space.
 */
const status = (root) =>
  git(root, 'status', '--porcelain', '--branch')
    .split('\n')
    .filter((line) => line && !line.startsWith('##'))
    .sort();

test('commitPaths commits exactly its paths, with the message and the trailers in order', async () => {
  const root = backlog();
  writeFileSync(join(root, 'a.md'), 'a2\n');
  writeFileSync(join(root, 'b.md'), 'b2\n');
  mkdirSync(join(root, 'new'));
  writeFileSync(join(root, 'new', 'c.md'), 'c\n');
  await commitPaths(root, ['a.md', 'new/c.md'], 'chore: a change', ['Bl-Flow: f', 'Bl-Item: S-1']);
  assert.deepEqual(git(root, 'show', '--name-only', '--format=', 'HEAD').split('\n'), ['a.md', 'new/c.md']);
  assert.equal(git(root, 'log', '-1', '--format=%B'), 'chore: a change\n\nBl-Flow: f\nBl-Item: S-1');
  assert.deepEqual(status(root), [' M b.md']);
});

test('a path the operator staged stays staged and out of the commit', async () => {
  const root = backlog();
  writeFileSync(join(root, 'a.md'), 'a2\n');
  writeFileSync(join(root, 'b.md'), 'b2\n');
  git(root, 'add', 'b.md');
  await commitPaths(root, ['a.md'], 'm', []);
  assert.deepEqual(git(root, 'show', '--name-only', '--format=', 'HEAD').split('\n'), ['a.md']);
  assert.deepEqual(status(root), ['M  b.md']);
});

test('paths that hold what HEAD holds make no commit and no error', async () => {
  const root = backlog();
  writeFileSync(join(root, 'a.md'), 'a2\n');
  git(root, 'add', 'a.md');
  writeFileSync(join(root, 'a.md'), 'a\n');
  const head = git(root, 'rev-parse', 'HEAD');
  assert.equal(await commitPaths(root, ['a.md'], 'm', [], new Map([['a.md', 'a\n']])), null);
  assert.equal(git(root, 'rev-parse', 'HEAD'), head);
  assert.deepEqual(status(root), []);
});

test('commitPaths commits paths that hold only staged deletions', async () => {
  const root = backlog();
  git(root, 'mv', 'a.md', 'c.md');
  git(root, 'rm', '-q', 'b.md');
  const made = await commitPaths(root, ['a.md', 'b.md'], 'm', []);
  assert.equal(made, git(root, 'rev-parse', 'HEAD'));
  assert.deepEqual(git(root, 'show', '--name-status', '--format=', 'HEAD').split('\n'), ['D\ta.md', 'D\tb.md']);
  assert.deepEqual(status(root), ['A  c.md'], 'the new path of the move stays staged');
});

test('failed_commit_keeps_staged_deletion', async () => {
  /** [name, how the commit fails: a pre-commit hook's script, or the checked texts] */
  const FAILURES = [
    ['a pre-commit hook fails', { hook: 'exit 1' }],
    ['a pre-commit hook changes a path', { hook: "printf 'hook\\n' > d/b.md" }],
    ['the commit does not hold the checked text', { checked: new Map([['d/b.md', 'not this\n']]) }],
  ];
  /** [name, what the operator has in the index] */
  const STATES = [
    ['a staged deletion', (/** @type {string} */ r) => git(r, 'rm', '-q', 'd/a.md')],
    [
      'an intent-to-add entry',
      (/** @type {string} */ r) => (writeFileSync(join(r, 'd/new.md'), 'n\n'), git(r, 'add', '-N', 'd/new.md')),
    ],
    [
      'an intent-to-add entry in an ignored directory',
      (/** @type {string} */ r) => (
        writeFileSync(join(r, '.gitignore'), 'd/ig/\n'),
        mkdirSync(join(r, 'd/ig')),
        writeFileSync(join(r, 'd/ig/new.md'), 'n\n'),
        git(r, 'add', '-N', '-f', 'd/ig/new.md')
      ),
    ],
    [
      'an intent-to-add entry over a file of HEAD',
      (/** @type {string} */ r) => (git(r, 'rm', '-q', '--cached', 'd/a.md'), git(r, 'add', '-N', 'd/a.md')),
    ],
    [
      'a staged edit',
      (/** @type {string} */ r) => (writeFileSync(join(r, 'd/a.md'), 'staged\n'), git(r, 'add', 'd/a.md')),
    ],
    // Refused before the add, so with no failure too: a failed commit could not put them back.
    [
      'an unmerged entry',
      (/** @type {string} */ r) => {
        writeFileSync(join(r, 'd/a.md'), 'stashed\n');
        git(r, 'stash', '-q');
        writeFileSync(join(r, 'd/a.md'), 'head\n');
        git(r, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-am', 'head');
        assert.throws(() => git(r, 'stash', 'pop', '-q'));
      },
      /^backlog commit failed: d\/a\.md has a merge conflict that is not resolved$/,
    ],
    [
      'an unmerged entry whose name holds a tab',
      (/** @type {string} */ r) => {
        writeFileSync(join(r, 'd/t\tab.md'), 'head\n');
        git(r, 'add', 'd');
        git(r, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-m', 'tab');
        writeFileSync(join(r, 'd/t\tab.md'), 'stashed\n');
        git(r, 'stash', '-q');
        writeFileSync(join(r, 'd/t\tab.md'), 'head2\n');
        git(r, '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '-am', 'head');
        assert.throws(() => git(r, 'stash', 'pop', '-q'));
      },
      /^backlog commit failed: d\/t\tab\.md has a merge conflict that is not resolved$/,
    ],
    [
      'an intent-to-add entry whose file is gone',
      (/** @type {string} */ r) => (
        writeFileSync(join(r, 'd/new.md'), 'n\n'),
        git(r, 'add', '-N', 'd/new.md'),
        fs.rmSync(join(r, 'd/new.md'))
      ),
      /^backlog commit failed: d\/new\.md is an intent-to-add entry \(git add -N\) whose file is gone from the disk$/,
    ],
    [
      'an intent-to-add entry over a file of HEAD whose file is gone',
      (/** @type {string} */ r) => (
        git(r, 'rm', '-q', '--cached', 'd/a.md'),
        git(r, 'add', '-N', 'd/a.md'),
        fs.rmSync(join(r, 'd/a.md'))
      ),
      /^backlog commit failed: d\/a\.md is an intent-to-add entry \(git add -N\) whose file is gone from the disk$/,
    ],
  ];
  for (const [failure, { hook, checked }] of [...FAILURES, ['nothing fails', {}]]) {
    for (const [state, set, refused] of STATES) {
      if (failure === 'nothing fails' && !refused) continue;
      const name = `${failure}, ${state}`;
      const root = backlog();
      mkdirSync(join(root, 'd'));
      writeFileSync(join(root, 'd/a.md'), 'a\n');
      writeFileSync(join(root, 'd/b.md'), 'b\n');
      git(root, 'add', 'd');
      git(root, 'commit', '-q', '-m', 'd');
      if (hook) writeFileSync(join(root, '.git', 'hooks', 'pre-commit'), `#!/bin/sh\n${hook}\n`, { mode: 0o755 });
      set(root);
      writeFileSync(join(root, 'd/b.md'), 'b2\n');
      const before = { head: git(root, 'rev-parse', 'HEAD'), index: git(root, 'ls-files', '-s'), status: status(root) };
      await assert.rejects(
        commitPaths(root, ['d'], 'm', [], checked),
        { message: refused ?? /backlog commit failed/ },
        name,
      );
      if (hook?.startsWith('printf')) writeFileSync(join(root, 'd/b.md'), 'b2\n');
      const after = { head: git(root, 'rev-parse', 'HEAD'), index: git(root, 'ls-files', '-s'), status: status(root) };
      assert.deepEqual(after, before, name);
    }
  }
});

/** File names that hold a tab or a newline, which `git ls-files -s -z` and `git ls-tree -z` give as they are. */
const ODD_NAMES = ['t\tab.md', 'two\ttabs\t.md', 'n\new.md'];

test('failed_commit_restores_tabbed_index_paths', async () => {
  /** [name, how the commit fails: a pre-commit hook's script, or the checked texts] */
  const FAILURES = [
    ['a pre-commit hook fails', { hook: 'exit 1' }],
    ['the commit does not hold the checked text', { checked: new Map([['d/b.md', 'not this\n']]) }],
  ];
  /** [name, what the operator has in the index for the file `f`] */
  const STATES = [
    ['a staged addition', (r, f) => (writeFileSync(join(r, f), 'n\n'), git(r, 'add', '--', f))],
    ['a staged edit', (r, f) => (writeFileSync(join(r, f), 'staged\n'), git(r, 'add', '--', f))],
    ['a staged deletion', (r, f) => git(r, 'rm', '-q', '--', f)],
    ['an intent-to-add entry', (r, f) => (writeFileSync(join(r, f), 'n\n'), git(r, 'add', '-N', '--', f))],
    [
      'an intent-to-add entry over a file of HEAD',
      (r, f) => (git(r, 'rm', '-q', '--cached', '--', f), git(r, 'add', '-N', '--', f)),
    ],
  ];
  for (const [failure, { hook, checked }] of FAILURES) {
    for (const [state, set] of STATES) {
      for (const file of ODD_NAMES) {
        const name = `${failure}, ${state}, ${JSON.stringify(file)}`;
        const root = backlog();
        mkdirSync(join(root, 'd'));
        writeFileSync(join(root, 'd/b.md'), 'b\n');
        // A staged addition and an intent-to-add entry need a file that HEAD does not hold.
        if (!['a staged addition', 'an intent-to-add entry'].includes(state))
          writeFileSync(join(root, 'd', file), 'a\n');
        git(root, 'add', 'd');
        git(root, 'commit', '-q', '-m', 'd');
        if (hook) writeFileSync(join(root, '.git', 'hooks', 'pre-commit'), `#!/bin/sh\n${hook}\n`, { mode: 0o755 });
        set(root, `d/${file}`);
        writeFileSync(join(root, 'd/b.md'), 'b2\n');
        const before = { head: git(root, 'rev-parse', 'HEAD'), index: git(root, 'ls-files', '-s', '-z') };
        await assert.rejects(commitPaths(root, ['d'], 'm', [], checked), /backlog commit failed/, name);
        const after = { head: git(root, 'rev-parse', 'HEAD'), index: git(root, 'ls-files', '-s', '-z') };
        assert.deepEqual(after, before, name);
      }
    }
  }
});

test('commit_rejects_hook_changes_to_tabbed_paths', async () => {
  for (const file of ODD_NAMES) {
    for (const path of ['d', `d/${file}`]) {
      const name = `${JSON.stringify(file)} through the path ${JSON.stringify(path)}`;
      const root = backlog();
      mkdirSync(join(root, 'd'));
      writeFileSync(join(root, 'd', file), 'a\n');
      git(root, 'add', 'd');
      git(root, 'commit', '-q', '-m', 'd');
      writeFileSync(join(root, 'd', file), 'b\n');
      const hook = join(root, '.git', 'hooks', 'pre-commit');
      writeFileSync(hook, `#!/bin/sh\nprintf 'hook\\n' > "$HOOKED"\n`, { mode: 0o755 });
      const head = git(root, 'rev-parse', 'HEAD');
      const commit = withEnv({ HOOKED: join(root, 'd', file) }, () => commitPaths(root, [path], 'm', []));
      await assert.rejects(
        commit,
        { message: `backlog commit failed: a commit hook changed d/${file} after bl wrote it, so bl undid the commit` },
        name,
      );
      assert.equal(git(root, 'rev-parse', 'HEAD'), head, name);
    }
  }
});

test('commit_rejects_hook_recreated_deletion', async () => {
  /** [name, the paths, the file the hook makes, the checked texts, whether the commit must be undone] */
  const CASES = [
    ['a staged deletion, through its file path', ['d/gone.md'], 'd/gone.md', [['d/gone.md', null]], true],
    ['a staged deletion, through its directory', ['d'], 'd/gone.md', [], true],
    ['a new file under a directory path', ['d'], 'd/new.md', [], true],
    ['a new file that a file path names', ['d/keep.md', 'd/new.md'], 'd/new.md', [['d/new.md', null]], true],
    ['an ignored new file under a directory path', ['d'], 'd/new.log', [], true],
    ['a new file outside the paths', ['d'], 'e.md', [], false],
    ['no file: an ignored file that was there before stays', ['d'], '', [], false],
  ];
  for (const [name, paths, made, checked, undone] of CASES) {
    const root = backlog();
    mkdirSync(join(root, 'd'));
    writeFileSync(join(root, '.gitignore'), '*.log\n');
    writeFileSync(join(root, 'd', 'keep.md'), 'keep\n');
    writeFileSync(join(root, 'd', 'gone.md'), 'gone\n');
    git(root, 'add', '.');
    git(root, 'commit', '-q', '-m', 'd');
    git(root, 'rm', '-q', 'd/gone.md');
    writeFileSync(join(root, 'd', 'keep.md'), 'keep2\n');
    writeFileSync(join(root, 'd', 'old.log'), 'old\n');
    const script = made === '' ? 'true' : `printf 'hook\\n' > ${made}`;
    writeFileSync(join(root, '.git', 'hooks', 'pre-commit'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    const head = git(root, 'rev-parse', 'HEAD');
    const index = git(root, 'ls-files', '-s');
    const commit = commitPaths(root, paths, 'm', [], new Map(checked));
    if (!undone) {
      assert.equal(await commit, git(root, 'rev-parse', 'HEAD'), name);
      assert.notEqual(git(root, 'rev-parse', 'HEAD'), head, name);
      continue;
    }
    await assert.rejects(
      commit,
      {
        message:
          `backlog commit failed: a commit hook changed ${made} after bl wrote it, so bl undid the commit;` +
          ` bl removed ${made}, which the commit hook made`,
      },
      name,
    );
    assert.equal(git(root, 'rev-parse', 'HEAD'), head, name);
    assert.equal(git(root, 'ls-files', '-s'), index, name);
  }
});

test('failed_hook_file_cannot_enter_retry_commit', async () => {
  /** [name, the paths, the file the hook makes, the hook's exit status, the checked texts] */
  const CASES = [
    ['a new file under a directory path', ['d'], 'd/new.md', 0, []],
    ['a new file in a new directory under a directory path', ['d'], 'd/sub/new.md', 0, []],
    ['a staged deletion, through its directory', ['d'], 'd/gone.md', 0, []],
    ['a staged deletion, through its file path', ['d/keep.md', 'd/gone.md'], 'd/gone.md', 0, [['d/gone.md', null]]],
    ['a new file that a file path names', ['d/keep.md', 'd/new.md'], 'd/new.md', 0, [['d/new.md', null]]],
    ['an ignored new file under a directory path', ['d'], 'd/new.log', 0, []],
    ['a new file, and the hook fails', ['d'], 'd/new.md', 1, []],
    ['a staged deletion, and the hook fails', ['d'], 'd/gone.md', 1, []],
  ];
  for (const [name, paths, made, exit, checked] of CASES) {
    const root = backlog();
    mkdirSync(join(root, 'd'));
    writeFileSync(join(root, '.gitignore'), '*.log\n');
    writeFileSync(join(root, 'd', 'keep.md'), 'keep\n');
    writeFileSync(join(root, 'd', 'gone.md'), 'gone\n');
    git(root, 'add', '.');
    git(root, 'commit', '-q', '-m', 'd');
    git(root, 'rm', '-q', 'd/gone.md');
    writeFileSync(join(root, 'd', 'keep.md'), 'keep2\n');
    const hook = join(root, '.git', 'hooks', 'pre-commit');
    const script = `mkdir -p "$(dirname ${made})"\nprintf 'hook\\n' > ${made}\nexit ${exit}`;
    writeFileSync(hook, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    const head = git(root, 'rev-parse', 'HEAD');
    const index = git(root, 'ls-files', '-s');
    const attempt = () => commitPaths(root, paths, 'm', [], new Map([['d/keep.md', 'keep2\n'], ...checked]));
    // The same hook again: each attempt fails, and none commits the file.
    for (const n of [1, 2]) {
      await assert.rejects(attempt(), { message: new RegExp(`; bl removed ${made}, which the commit hook made$`) });
      assert.equal(git(root, 'rev-parse', 'HEAD'), head, `${name}, attempt ${n}`);
      assert.equal(git(root, 'ls-files', '-s'), index, `${name}, attempt ${n}`);
      assert.equal(fs.existsSync(join(root, made)), false, `${name}, attempt ${n}`);
    }
    // A hook that makes no file: the retry commits what the caller staged, and no file of the failed hook.
    writeFileSync(hook, '#!/bin/sh\ntrue\n', { mode: 0o755 });
    assert.equal(await attempt(), git(root, 'rev-parse', 'HEAD'), name);
    const files = git(root, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n');
    // The staged deletion of d/gone.md is committed when a path covers it, else it stays staged.
    const gone = paths.includes('d') || paths.includes('d/gone.md') ? [] : ['d/gone.md'];
    assert.deepEqual(files, ['.gitignore', 'a.md', 'b.md', ...gone, 'd/keep.md'], name);
  }
});

test('commitPaths and its undo keep a file name that starts with a space', async () => {
  for (const hook of ['exit 0', 'exit 1']) {
    const root = backlog();
    git(root, 'rm', '-q', 'b.md');
    writeFileSync(join(root, ' a.md'), 'a\n');
    writeFileSync(join(root, '.git', 'hooks', 'pre-commit'), `#!/bin/sh\n${hook}\n`, { mode: 0o755 });
    const before = { index: git(root, 'ls-files', '-s'), status: status(root) };
    const commit = commitPaths(root, [' a.md', 'b.md'], 'm', [], new Map([[' a.md', 'a\n']]));
    if (hook === 'exit 0') {
      assert.equal(await commit, git(root, 'rev-parse', 'HEAD'));
      assert.deepEqual(git(root, 'show', '--name-status', '--format=', 'HEAD').split('\n'), ['A\t a.md', 'D\tb.md']);
      continue;
    }
    await assert.rejects(commit, /backlog commit failed/);
    assert.deepEqual({ index: git(root, 'ls-files', '-s'), status: status(root) }, before, 'the index is back');
  }
});

test('commit_reads_listed_file_names_literally', async () => {
  // `d/key[1].md` read as a glob also matches the ignored `d/key1.md`.
  for (const [name, hook, state] of [
    ['the commit', 'exit 0', () => {}],
    ['the undo of an intent-to-add file', 'exit 1', (r) => git(r, '--literal-pathspecs', 'add', '-N', 'd/key[1].md')],
  ]) {
    const root = backlog();
    mkdirSync(join(root, 'd'));
    writeFileSync(join(root, 'd/a.md'), 'a\n');
    git(root, 'add', 'd');
    git(root, 'commit', '-q', '-m', 'd');
    fs.appendFileSync(join(root, '.git', 'info', 'exclude'), 'd/key1.md\n');
    writeFileSync(join(root, 'd/key1.md'), 'ignored\n');
    writeFileSync(join(root, 'd/key[1].md'), 'listed\n');
    writeFileSync(join(root, '.git', 'hooks', 'pre-commit'), `#!/bin/sh\n${hook}\n`, { mode: 0o755 });
    state(root);
    const before = git(root, 'ls-files', '-s');
    const commit = commitPaths(root, ['d'], 'm', []);
    if (hook === 'exit 0') {
      await commit;
      assert.deepEqual(
        git(root, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n'),
        ['a.md', 'b.md', 'd/a.md', 'd/key[1].md'],
        name,
      );
      assert.deepEqual(git(root, 'ls-files').split('\n'), ['a.md', 'b.md', 'd/a.md', 'd/key[1].md'], name);
      continue;
    }
    await assert.rejects(commit, /backlog commit failed/, name);
    assert.equal(git(root, 'ls-files', '-s'), before, `${name}: the index is back`);
  }
});

test('post_commit_check_error_undoes_commit', async () => {
  /** [the git command of a check that fails, whether a commit is made before it] */
  const CASES = [
    ['ls-tree', true],
    ['check-ignore', true],
    ['hash-object', true],
    ['check-ignore', false],
  ];
  for (const [command, commits] of CASES) {
    const name = `${command} fails, ${commits ? 'after a commit' : 'with nothing to commit'}`;
    const root = backlog();
    const text = commits ? 'a2\n' : 'a\n';
    writeFileSync(join(root, 'a.md'), text);
    const head = git(root, 'rev-parse', 'HEAD');
    const bin = gitBefore(command, 'echo injected >&2; exit 3');
    const commit = withEnv({ PATH: `${bin}:${process.env.PATH}` }, () =>
      commitPaths(root, ['a.md'], 'm', [], new Map([['a.md', text]])),
    );
    const undone = commits ? ', so bl undid the commit' : '';
    await assert.rejects(
      commit,
      { message: new RegExp(`^backlog commit failed: bl could not check the commit: .*${undone}`, 's') },
      name,
    );
    assert.equal(git(root, 'rev-parse', 'HEAD'), head, name);
    assert.equal(git(root, 'diff', '--cached', '--name-only'), '', `${name}: the index is back`);
    assert.equal(readFileSync(join(root, 'a.md'), 'utf8'), text, name);
  }
});

/** A fake git that runs the real git (`$R`), then the shell line `after` when its first argument is `command`. */
function gitAfter(command, after) {
  const bin = mkTempDir('bl-git-after-');
  const script = `#!/bin/sh\nR=${JSON.stringify(REAL_GIT)}\nif [ "$1" = ${JSON.stringify(command)} ]; then "$R" "$@"; s=$?; ${after}; exit $s; fi\nexec "$R" "$@"\n`;
  writeFileSync(join(bin, 'git'), script, { mode: 0o755 });
  return bin;
}

test('commit_never_runs_without_a_pathspec', async () => {
  /** [name, set up the paths, the paths, the fake git] */
  const CASES = [
    [
      'another git process unstages the only path after git diff --cached',
      (/** @type {string} */ r) => (writeFileSync(join(r, 'new.md'), 'n\n'), git(r, 'add', 'new.md')),
      ['new.md'],
      () => gitAfter('diff', '[ "$3" = --quiet ] && "$R" rm -q --cached new.md'),
    ],
    [
      'git diff --cached fails for a directory that holds only an ignored file',
      (/** @type {string} */ r) => (
        fs.appendFileSync(join(r, '.git', 'info', 'exclude'), 'logs/\n'),
        mkdirSync(join(r, 'logs')),
        writeFileSync(join(r, 'logs/x.log'), 'x\n')
      ),
      ['logs'],
      () => gitBefore('diff', '[ "$3" = --quiet ] && { echo injected >&2; exit 128; }'),
    ],
  ];
  for (const [name, setUp, paths, fake] of CASES) {
    const root = backlog();
    setUp(root);
    // The operator's staged edit, which only the whole index would commit.
    writeFileSync(join(root, 'b.md'), 'operator\n');
    git(root, 'add', 'b.md');
    const head = git(root, 'rev-parse', 'HEAD');
    const bin = fake();
    await withEnv({ PATH: `${bin}:${process.env.PATH}` }, () => commitPaths(root, paths, 'm', [])).catch(() => {});
    assert.equal(git(root, 'rev-parse', 'HEAD'), head, name);
    assert.equal(git(root, 'show', ':b.md'), 'operator', `${name}: b.md stays staged`);
  }
});

test('failed_query_after_add_restores_index', async () => {
  const count = join(mkTempDir('bl-git-count-'), 'n');
  /** The shell line that fails the `n`th call whose arguments match the shell `case` pattern `args`. */
  const failCall = (/** @type {string} */ args, /** @type {number} */ n) =>
    `case "$*" in ${args}) echo x >> ${count}; [ "$(wc -l < ${count})" -eq ${n} ] && { echo injected >&2; exit 128; };; esac`;
  /** [name, the git command, the shell line before it, a pre-commit hook that fails] */
  const CASES = [
    ['the listing of the paths that the index or HEAD holds', 'ls-files', failCall('*--with-tree=HEAD*', 1)],
    ['the second listing of the index entries', 'ls-files', failCall('"ls-files -s"*', 2)],
    ['git diff --cached', 'diff', failCall('"diff --cached --quiet"*', 1)],
    ['the read of HEAD after a failed commit', 'rev-parse', failCall('"rev-parse -q --verify HEAD"', 2), true],
  ];
  for (const [name, command, before, hook] of CASES) {
    writeFileSync(count, '');
    const root = backlog();
    if (hook) writeFileSync(join(root, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    writeFileSync(join(root, 'a.md'), 'a2\n');
    writeFileSync(join(root, 'b.md'), 'operator\n');
    git(root, 'add', 'b.md');
    const state = () => ({ head: git(root, 'rev-parse', 'HEAD'), index: git(root, 'ls-files', '-s') });
    const start = state();
    const bin = gitBefore(command, before);
    await assert.rejects(
      withEnv({ PATH: `${bin}:${process.env.PATH}` }, () => commitPaths(root, ['a.md'], 'm', [])),
      { message: /^backlog commit failed: .*injected/s },
      name,
    );
    assert.deepEqual(state(), start, name);
  }
});

test('a failed commit throws and puts the index entries of its paths back', async () => {
  const root = backlog();
  const hook = join(root, '.git', 'hooks', 'pre-commit');
  writeFileSync(hook, '#!/bin/sh\necho refused by the hook >&2\nexit 1\n');
  chmodSync(hook, 0o755);
  writeFileSync(join(root, 'a.md'), 'a2\n');
  writeFileSync(join(root, 'b.md'), 'b2\n');
  git(root, 'add', 'b.md');
  writeFileSync(join(root, 'b.md'), 'b3\n');
  writeFileSync(join(root, 'c.md'), 'c\n');
  const head = git(root, 'rev-parse', 'HEAD');
  await assert.rejects(commitPaths(root, ['a.md', 'b.md', 'c.md'], 'm', []), {
    message: /backlog commit failed: refused by the hook/,
  });
  assert.equal(git(root, 'rev-parse', 'HEAD'), head);
  assert.deepEqual(status(root), [' M a.md', '?? c.md', 'MM b.md']);
  assert.equal(git(root, 'show', ':b.md'), 'b2');
});

test('commitPaths undoes a commit that does not hold the checked text of a file', async () => {
  // The caller checked `d/a.md` as `a2` and found no `d/new.md`; it commits the directory `d`.
  const checked = new Map([
    ['d/a.md', 'a2\n'],
    ['d/new.md', null],
  ]);
  /**
   * [name, the shell line another writer runs as git add starts (or the git command named last
   * starts), the end: made, undone or refused, that git command]
   */
  const CASES = [
    ['a checked file changes before the add', "printf 'other\\n' > d/a.md", 'undone'],
    ['a file checked absent appears before the files are listed', "printf 'n\\n' > d/new.md", 'undone', 'ls-files'],
    // git add gets the files listed before it, so a file that appears later stays out of the commit.
    ['a file checked absent appears as git add starts', "printf 'n\\n' > d/new.md", 'made'],
    ['a checked file is deleted before the add', 'rm d/a.md', 'undone'],
    // Nothing is left to commit, but HEAD does not hold the checked text either.
    ['a checked file goes back to the text of HEAD before the add', "printf 'a\\n' > d/a.md", 'refused'],
    ['nothing changes', ':', 'made'],
  ];
  for (const [name, before, end, command = 'add'] of CASES) {
    const root = backlog();
    mkdirSync(join(root, 'd'));
    writeFileSync(join(root, 'd/a.md'), 'a\n');
    git(root, 'add', 'd');
    git(root, 'commit', '-q', '-m', 'd');
    writeFileSync(join(root, 'd/a.md'), 'a2\n');
    const head = git(root, 'rev-parse', 'HEAD');
    const bin = gitBefore(command, before);
    const commit = withEnv({ PATH: `${bin}:${process.env.PATH}` }, () => commitPaths(root, ['d'], 'm', [], checked));
    if (end === 'made') {
      assert.notEqual(await commit, null, name);
      assert.deepEqual(git(root, 'ls-tree', '-r', '--name-only', 'HEAD', '--', 'd').split('\n'), ['d/a.md'], name);
      continue;
    }
    const message =
      end === 'undone'
        ? /backlog commit failed: .* changed after bl checked it, so bl undid the commit/
        : /^backlog commit failed: d\/a\.md changed after bl checked it$/;
    await assert.rejects(commit, { message, code: 'ECHANGED' }, name);
    assert.equal(git(root, 'rev-parse', 'HEAD'), head, name);
    assert.equal(git(root, 'diff', '--cached', '--name-only'), '', `${name}: the index is back`);
  }
});

test('commit_checked_text_passes_through_git_filters', async () => {
  /** [name, set up the repo and the work tree, the checked texts beside d/a.md] */
  const CASES = [
    ['core.autocrlf=true and a CRLF text', (root) => git(root, 'config', 'core.autocrlf', 'true'), {}],
    [
      'a text eol=lf attribute and a CRLF text',
      (root) => writeFileSync(join(root, '.gitattributes'), 'd/* text eol=lf\n'),
      {},
    ],
    [
      'a clean filter',
      (root) => (
        git(root, 'config', 'filter.up.clean', 'tr a-z A-Z'),
        writeFileSync(join(root, '.gitattributes'), 'd/* filter=up\n')
      ),
      {},
    ],
    ['an ident attribute', (root) => writeFileSync(join(root, '.gitattributes'), 'd/* ident\n'), {}],
    [
      'an ignored item file that git does not track',
      (root) => (
        fs.appendFileSync(join(root, '.git', 'info', 'exclude'), 'usage.jsonl\n'),
        writeFileSync(join(root, 'd', 'usage.jsonl'), '')
      ),
      { 'd/usage.jsonl': '' },
    ],
    [
      'an item file that is a link inside the backlog',
      (root) => (
        writeFileSync(join(root, 'target.md'), 'target\n'),
        git(root, 'add', 'target.md'),
        git(root, 'commit', '-q', '-m', 'target'),
        fs.symlinkSync('../target.md', join(root, 'd', 'link.md'))
      ),
      { 'd/link.md': 'target\n' },
    ],
  ];
  for (const [name, setUp, more] of CASES) {
    const root = backlog();
    mkdirSync(join(root, 'd'));
    writeFileSync(join(root, 'd/a.md'), 'a\n');
    git(root, 'add', 'd');
    git(root, 'commit', '-q', '-m', 'd');
    setUp(root);
    const text = 'a2\r\n$Id: old $\r\n';
    writeFileSync(join(root, 'd/a.md'), text);
    const head = git(root, 'rev-parse', 'HEAD');
    const made = await commitPaths(root, ['d'], 'm', [], new Map([['d/a.md', text], ...Object.entries(more)]));
    assert.equal(made, git(root, 'rev-parse', 'HEAD'), name);
    assert.notEqual(made, head, name);
  }
});

test('commit_checked_text_keeps_crlf_already_in_head', async () => {
  // HEAD holds a.md with CRLF; git add then keeps CRLF, though hash-object of the text gives LF.
  const SETUPS = [
    ['core.autocrlf=true', (/** @type {string} */ root) => git(root, 'config', 'core.autocrlf', 'true')],
    [
      'a text=auto attribute',
      (/** @type {string} */ root) => writeFileSync(join(root, '.git', 'info', 'attributes'), '* text=auto\n'),
    ],
  ];
  /** [name, the text bl checks and writes, what another writer puts in a.md as git add starts, the end] */
  const CASES = [
    ['a CRLF edit', 'a\r\nb\r\n', ':', 'made'],
    ['the text of HEAD', 'a\r\n', ':', 'none'],
    ['a CRLF edit that another writer changes', 'a\r\nb\r\n', "printf 'other\\r\\n' > a.md", 'refused'],
  ];
  for (const [setup, set] of SETUPS) {
    for (const [what, text, before, end] of CASES) {
      const name = `${setup}, ${what}`;
      const root = mkTempDir('bl-commit-crlf-');
      initRepo(root);
      writeFileSync(join(root, 'a.md'), 'a\r\n');
      git(root, 'add', '.');
      git(root, 'commit', '-q', '-m', 'init');
      set(root);
      writeFileSync(join(root, 'a.md'), text);
      const head = git(root, 'rev-parse', 'HEAD');
      const bin = gitBefore('add', before);
      const commit = withEnv({ PATH: `${bin}:${process.env.PATH}` }, () =>
        commitPaths(root, ['a.md'], 'm', [], new Map([['a.md', text]])),
      );
      if (end === 'refused') {
        await assert.rejects(commit, { code: 'ECHANGED' }, name);
        assert.equal(git(root, 'rev-parse', 'HEAD'), head, name);
        continue;
      }
      const made = await commit;
      assert.equal(made, end === 'made' ? git(root, 'rev-parse', 'HEAD') : null, name);
      assert.equal(git(root, 'cat-file', 'blob', 'HEAD:a.md'), text.trimEnd(), name);
    }
  }
});

test('commitPaths_detects_hook_changes_to_written_paths', async (t) => {
  /** [name, the pre-commit hook's script, whether the commit must be undone] */
  const CASES = [
    ['the hook edits the first path', "printf 'hook\\n' > a.md", true],
    ['the hook edits the second path', "printf 'hook\\n' > c.md", true],
    ['the hook edits a path and stages it', "printf 'hook\\n' > a.md && git add a.md", true],
    ['the hook deletes a path', 'rm a.md', true],
    ['the hook edits a path the commit does not take', "printf 'hook\\n' > b.md", false],
    ['the hook changes nothing', 'true', false],
  ];
  for (const [name, script, undone] of CASES) {
    await t.test(name, async () => {
      const root = backlog();
      const hook = join(root, '.git', 'hooks', 'pre-commit');
      writeFileSync(hook, `#!/bin/sh\n${script}\n`);
      chmodSync(hook, 0o755);
      writeFileSync(join(root, 'a.md'), 'a2\n');
      writeFileSync(join(root, 'c.md'), 'c\n');
      const head = git(root, 'rev-parse', 'HEAD');
      const commit = commitPaths(root, ['a.md', 'c.md'], 'm', []);
      if (!undone) {
        await commit;
        assert.deepEqual(git(root, 'show', '--name-only', '--format=', 'HEAD').split('\n'), ['a.md', 'c.md']);
        return;
      }
      await assert.rejects(commit, {
        message: /^backlog commit failed: a commit hook changed (a|c)\.md after bl wrote it, so bl undid the commit$/,
      });
      assert.equal(git(root, 'rev-parse', 'HEAD'), head);
      assert.equal(git(root, 'show', ':a.md'), 'a');
      assert.equal(git(root, 'ls-files', 'c.md'), '');
    });
  }

  await t.test(
    'a directory path: a hook that changes nothing keeps the commit, one that edits a file in it undoes it',
    async () => {
      for (const [script, undone] of [
        ['true', false],
        ["printf 'hook\\n' > dir/d.md", true],
      ]) {
        const root = backlog();
        const hook = join(root, '.git', 'hooks', 'pre-commit');
        writeFileSync(hook, `#!/bin/sh\n${script}\n`);
        chmodSync(hook, 0o755);
        mkdirSync(join(root, 'dir'));
        writeFileSync(join(root, 'dir', 'd.md'), 'd\n');
        writeFileSync(join(root, 'dir', 'e.md'), 'e\n');
        const head = git(root, 'rev-parse', 'HEAD');
        const commit = commitPaths(root, ['a.md', 'dir'], 'm', []);
        if (!undone) {
          assert.equal(await commit, git(root, 'rev-parse', 'HEAD'));
          assert.deepEqual(git(root, 'show', '--name-only', '--format=', 'HEAD').split('\n'), ['dir/d.md', 'dir/e.md']);
          continue;
        }
        await assert.rejects(commit, {
          message:
            /^backlog commit failed: a commit hook changed dir\/d\.md after bl wrote it, so bl undid the commit$/,
        });
        assert.equal(git(root, 'rev-parse', 'HEAD'), head);
      }
    },
  );

  await t.test('paths that hold what HEAD holds run no hook and make no commit', async () => {
    const root = backlog();
    const hook = join(root, '.git', 'hooks', 'pre-commit');
    writeFileSync(hook, "#!/bin/sh\nprintf 'hook\\n' > a.md\n");
    chmodSync(hook, 0o755);
    const head = git(root, 'rev-parse', 'HEAD');
    await commitPaths(root, ['a.md'], 'm', []);
    assert.equal(git(root, 'rev-parse', 'HEAD'), head);
    assert.deepEqual(status(root), []);
  });
});

test('commitPaths_restores_state_after_recording_failure', async (t) => {
  // The day files of today and tomorrow (UTC), so a test that runs across midnight finds its day.
  const dayFiles = (root) =>
    [0, 1].map((n) =>
      join(root, '.bl', 'history', `${new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10)}.jsonl`),
    );
  const recorder = (root) => ({ backlogDir: root, keepDays: 14, bl: ['bl'] });
  /** Make the open of the `n`th kept stdout file throw: 1 is the `git add`'s, 2 the `git commit`'s. */
  const failOpen = (n) => {
    const openSync = fs.openSync;
    let outs = 0;
    t.mock.method(fs, 'openSync', (/** @type {any} */ path, ...rest) => {
      // Only the open that makes the file: `readFileSync` opens it with 'r' to read it back.
      if (String(path).endsWith('.out') && rest[0] === 'w' && ++outs === n) {
        throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
      }
      return openSync(path, ...rest);
    });
    syncBuiltinESMExports();
  };
  t.afterEach(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  /** [name, how the recording fails (before the call), whether the write commits, the error] */
  const CASES = [
    [
      'the line of the git add and the git commit cannot be appended',
      (root) => dayFiles(root).forEach((file) => mkdirSync(file, { recursive: true })),
      true,
    ],
    [
      'the line of the git commit cannot be appended',
      (root) => {
        const hook = join(root, '.git', 'hooks', 'pre-commit');
        const script = dayFiles(root).map((file) => `rm -f '${file}' && mkdir -p '${file}'`);
        writeFileSync(hook, `#!/bin/sh\n${script.join('\n')}\n`);
        chmodSync(hook, 0o755);
      },
      true,
    ],
    [
      'the line cannot be appended and its warning cannot be written',
      (root) => {
        dayFiles(root).forEach((file) => mkdirSync(file, { recursive: true }));
        t.mock.method(process.stderr, 'write', () => {
          throw new Error('EPIPE: broken pipe');
        });
      },
      true,
    ],
    // Before the git add starts, nothing is staged, and its error goes up as it is.
    ['the git add cannot make its output files', () => failOpen(1), false, /^EMFILE/],
    ['the git commit cannot make its output files', () => failOpen(2), false, /^backlog commit failed: EMFILE/],
  ];
  for (const [name, breakRecording, commits, error] of CASES) {
    await t.test(name, async () => {
      const root = backlog();
      writeFileSync(join(root, 'a.md'), 'a2\n');
      const head = git(root, 'rev-parse', 'HEAD');
      const stderr = [];
      t.mock.method(process.stderr, 'write', (/** @type {string} */ text) => (stderr.push(String(text)), true));
      breakRecording(root);
      const commit = withRecorder(recorder(root), () => commitPaths(root, ['a.md'], 'm', []));
      if (commits) {
        await commit;
        assert.notEqual(git(root, 'rev-parse', 'HEAD'), head);
        assert.equal(git(root, 'show', 'HEAD:a.md'), 'a2');
        if (!name.includes('warning')) {
          assert.ok(stderr.some((line) => line.startsWith('bl: the command history has no line for ')));
        }
      } else {
        await assert.rejects(commit, { message: error });
        assert.equal(git(root, 'rev-parse', 'HEAD'), head);
      }
      // The index holds what HEAD holds; the file keeps what the caller wrote.
      assert.equal(git(root, 'show', ':a.md'), git(root, 'show', 'HEAD:a.md'));
      assert.equal(readFileSync(join(root, 'a.md'), 'utf8'), 'a2\n');
    });
  }
});

test('commitPaths_post_commit_output_failure_keeps_head_and_index_consistent', async (t) => {
  /** Make the read-back of the `n`th kept stdout file throw: 1 is the `git add`'s, 2 the `git commit`'s. */
  const failReadBack = (n) => {
    const readFileSync = fs.readFileSync;
    let outs = 0;
    t.mock.method(fs, 'readFileSync', (/** @type {any} */ path, ...rest) => {
      if (String(path).endsWith('.out') && ++outs === n) {
        throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
      }
      return readFileSync(path, ...rest);
    });
    syncBuiltinESMExports();
  };
  t.afterEach(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  /** [name, which read-back throws, whether the write commits] */
  const CASES = [
    // The add ran: its paths are put back, and the write fails.
    ['the output of the git add cannot be read back', 1, false],
    // The commit was made: it stays, and the write succeeds.
    ['the output of the git commit cannot be read back', 2, true],
  ];
  for (const [name, n, commits] of CASES) {
    await t.test(name, async () => {
      const root = backlog();
      writeFileSync(join(root, 'a.md'), 'a2\n');
      const head = git(root, 'rev-parse', 'HEAD');
      failReadBack(n);
      const commit = withRecorder({ backlogDir: root, keepDays: 14, bl: ['bl'] }, () =>
        commitPaths(root, ['a.md'], 'm', []),
      );
      if (commits) {
        await commit;
        assert.notEqual(git(root, 'rev-parse', 'HEAD'), head);
        assert.equal(git(root, 'show', 'HEAD:a.md'), 'a2');
      } else {
        await assert.rejects(commit, { message: /^backlog commit failed: EIO/ });
        assert.equal(git(root, 'rev-parse', 'HEAD'), head);
      }
      // The index holds what HEAD holds; the file keeps what the caller wrote.
      assert.equal(git(root, 'show', ':a.md'), git(root, 'show', 'HEAD:a.md'));
      assert.equal(readFileSync(join(root, 'a.md'), 'utf8'), 'a2\n');
    });
  }
});

test('a backlog that is not a git repo of its own is an error', async () => {
  const root = mkTempDir('bl-commit-');
  writeFileSync(join(root, 'a.md'), 'a\n');
  await assert.rejects(commitPaths(root, ['a.md'], 'm', []), { message: /is not a git repo of its own/ });
});
