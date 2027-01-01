import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { syncBuiltinESMExports } from 'module';
import { tmpdir } from 'os';
import { join } from 'path';
import { withRecorder } from '../lib/command-history.js';
import { historyLineFaults } from './history.js';
import { withEnv } from '../test/helpers/env.js';
import { git, gitBefore, gitUnknownUpdate, initRepo, REAL_GIT } from '../test/helpers/git.js';
import { stderrOfAsync } from '../test/helpers/streams.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { spawnSyncFiles } from '../lib/child-stdio.js';
import { commitPaths, commitTexts } from './commit.js';

/**
 * A backlog repo with `a.md` and `b.md` committed.
 */
function backlog() {
  const root = mkTempDir('bl-commit-');
  cpSync(BUILT, root, { recursive: true });
  return root;
}

/** The repo that `backlog` copies, built once. */
const BUILT = (() => {
  const root = mkTempDir('bl-commit-built-');
  initRepo(root);
  writeFileSync(join(root, 'a.md'), 'a\n');
  writeFileSync(join(root, 'b.md'), 'b\n');
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'init');
  return root;
})();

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

/** The lock file of `main` that another git process holds: git then cannot move `main`. */
const mainLock = (/** @type {string} */ root) => join(root, '.git', 'refs', 'heads', 'main.lock');

/** Hold the lock of `main`, as another git process does while it moves `main`. */
const lockMain = (/** @type {string} */ root) => writeFileSync(mainLock(root), '');

/**
 * A fake git that commits `other` on `main` (the tree of `HEAD`) just before
 * each `git update-ref`, as another writer would.
 */
const moveMain = () =>
  gitBefore(
    'update-ref',
    `c=$(${JSON.stringify(REAL_GIT)} commit-tree 'HEAD^{tree}' -p HEAD -m other) && ` +
      `${JSON.stringify(REAL_GIT)} update-ref HEAD "$c"`,
  );

/** Run `fn` with the directory `bin` first on `PATH`, or as it is when `bin` is null. */
const withPath = (/** @type {string|null} */ bin, /** @type {() => Promise<unknown>} */ fn) =>
  bin === null ? fn() : withEnv({ PATH: `${bin}:${process.env.PATH}` }, fn);

test('commitPaths commits exactly its paths, with the message and the trailers in order', async () => {
  const root = backlog();
  writeFileSync(join(root, 'a.md'), 'a2\n');
  writeFileSync(join(root, 'b.md'), 'b2\n');
  mkdirSync(join(root, 'new'));
  writeFileSync(join(root, 'new', 'c.md'), 'c\n');
  await commitPaths(root, ['a.md', 'new/c.md'], 'chore: a change', ['Bl-Flow: f', 'Bl-Item: S-1']);
  assert.deepEqual(git(root, 'show', '--name-only', '--format=', 'HEAD').split('\n'), ['a.md', 'new/c.md']);
  assert.equal(git(root, 'log', '-1', '--format=%B'), 'chore: a change\n\nBl-Flow: f\nBl-Item: S-1');
  assert.equal(git(root, 'log', '-1', '-g', '--format=%gs'), 'commit: chore: a change');
  assert.deepEqual(status(root), [' M b.md']);
});

test('a message without trailers is cleaned up as git commit cleans it', async () => {
  const root = backlog();
  writeFileSync(join(root, 'a.md'), 'a2\n');
  await commitPaths(root, ['a.md'], 'subject  \n\n\nbody\n\n', []);
  assert.equal(git(root, 'cat-file', 'commit', 'HEAD').split('\n\n').slice(1).join('\n\n'), 'subject\n\nbody');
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

test('a commit takes a file of HEAD that is gone from the disk, also one the index still tracks', async () => {
  const root = backlog();
  rmSync(join(root, 'a.md'));
  git(root, 'rm', '-q', 'b.md');
  const checked = new Map([
    ['a.md', null],
    ['b.md', null],
  ]);
  await commitPaths(root, ['a.md', 'b.md'], 'm', [], checked);
  assert.deepEqual(git(root, 'show', '--name-status', '--format=', 'HEAD').split('\n'), ['D\ta.md', 'D\tb.md']);
  assert.deepEqual(status(root), []);
});

test('failed_commit_keeps_staged_deletion', async () => {
  /** [name, how the commit fails: `main` locked, `main` moved by another commit, or the checked texts] */
  const FAILURES = [
    ['main is locked', { locked: true }],
    ['another commit moves main just before update-ref', { moved: true }],
    ['the commit does not hold the checked text', { checked: new Map([['d/b.md', 'not this\n']]) }],
  ];
  /** [name, what the operator has in the index, the refusal when it is refused before anything is built] */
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
    // An undo once put this entry back as a staged, emptied file.
    [
      'an intent-to-add entry over a file of HEAD',
      (/** @type {string} */ r) => (git(r, 'rm', '-q', '--cached', 'd/a.md'), git(r, 'add', '-N', 'd/a.md')),
    ],
    [
      'an intent-to-add entry whose file is gone',
      (/** @type {string} */ r) => (
        writeFileSync(join(r, 'd/new.md'), 'n\n'),
        git(r, 'add', '-N', 'd/new.md'),
        fs.rmSync(join(r, 'd/new.md'))
      ),
    ],
    [
      'an intent-to-add entry over a file of HEAD whose file is gone',
      (/** @type {string} */ r) => (
        git(r, 'rm', '-q', '--cached', 'd/a.md'),
        git(r, 'add', '-N', 'd/a.md'),
        fs.rmSync(join(r, 'd/a.md'))
      ),
    ],
    [
      'a staged edit',
      (/** @type {string} */ r) => (writeFileSync(join(r, 'd/a.md'), 'staged\n'), git(r, 'add', 'd/a.md')),
    ],
    // Refused before anything is built, so with no failure too: git add would commit the conflict markers.
    [
      'an unmerged entry',
      (/** @type {string} */ r) => {
        writeFileSync(join(r, 'd/a.md'), 'stashed\n');
        git(r, 'stash', '-q');
        writeFileSync(join(r, 'd/a.md'), 'head\n');
        git(r, 'commit', '-q', '-am', 'head');
        assert.throws(() => git(r, 'stash', 'pop', '-q'));
      },
      /^backlog commit failed: d\/a\.md has a merge conflict that is not resolved$/,
    ],
    [
      'an unmerged entry whose name holds a tab',
      (/** @type {string} */ r) => {
        writeFileSync(join(r, 'd/t\tab.md'), 'head\n');
        git(r, 'add', 'd');
        git(r, 'commit', '-q', '-m', 'tab');
        writeFileSync(join(r, 'd/t\tab.md'), 'stashed\n');
        git(r, 'stash', '-q');
        writeFileSync(join(r, 'd/t\tab.md'), 'head2\n');
        git(r, 'commit', '-q', '-am', 'head');
        assert.throws(() => git(r, 'stash', 'pop', '-q'));
      },
      /^backlog commit failed: d\/t\tab\.md has a merge conflict that is not resolved$/,
    ],
  ];
  const empty = git(mkTempDir('bl-empty-'), 'hash-object', '-t', 'blob', '/dev/null');
  for (const [failure, { locked, moved, checked }] of [...FAILURES, ['nothing fails', {}]]) {
    for (const [state, set, refused] of STATES) {
      if (failure === 'nothing fails' && !refused) continue;
      const name = `${failure}, ${state}`;
      const root = backlog();
      mkdirSync(join(root, 'd'));
      writeFileSync(join(root, 'd/a.md'), 'a\n');
      writeFileSync(join(root, 'd/b.md'), 'b\n');
      git(root, 'add', 'd');
      git(root, 'commit', '-q', '-m', 'd');
      set(root);
      writeFileSync(join(root, 'd/b.md'), 'b2\n');
      if (locked) lockMain(root);
      const snapshot = (/** @type {string} */ head) => ({
        head: git(root, 'rev-parse', head),
        index: git(root, 'ls-files', '-s'),
        // An intent-to-add entry reads as absent here; a staged empty file reads as a change.
        staged: git(root, 'diff', '--cached', '--name-status', '--ita-invisible-in-index'),
        status: status(root),
      });
      const before = snapshot('HEAD');
      const message =
        refused ?? (moved ? /^backlog commit failed: main moved while bl committed$/ : /^backlog commit failed: /);
      await assert.rejects(
        withPath(moved ? moveMain() : null, () => commitPaths(root, ['d'], 'm', [], checked)),
        { message },
        name,
      );
      // A moved `main` holds the other commit on top of the one before; a refusal comes before any update-ref.
      assert.deepEqual(snapshot(moved && !refused ? 'HEAD~1' : 'HEAD'), before, name);
      if (refused) continue;
      // The operator's next plain commit commits no file of `d` empty.
      if (locked) rmSync(mainLock(root));
      git(root, 'commit', '-q', '--allow-empty', '-m', 'later');
      const blobs = git(root, 'ls-tree', '-r', 'HEAD', '--', 'd').split('\n');
      assert.equal(
        blobs.some((line) => line.includes(empty)),
        false,
        `${name}: ${blobs.join('; ')}`,
      );
    }
  }
});

/** File names that hold a tab or a newline, which `git ls-files -s -z` and `git ls-tree -z` give as they are. */
const ODD_NAMES = ['t\tab.md', 'two\ttabs\t.md', 'n\new.md'];

test('failed_commit_restores_tabbed_index_paths', async () => {
  /** [name, how the commit fails: `main` locked, or the checked texts] */
  const FAILURES = [
    ['main is locked', { locked: true }],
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
  for (const [failure, { locked, checked }] of FAILURES) {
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
        set(root, `d/${file}`);
        writeFileSync(join(root, 'd/b.md'), 'b2\n');
        if (locked) lockMain(root);
        const before = { head: git(root, 'rev-parse', 'HEAD'), index: git(root, 'ls-files', '-s', '-z') };
        await assert.rejects(commitPaths(root, ['d'], 'm', [], checked), /backlog commit failed/, name);
        const after = { head: git(root, 'rev-parse', 'HEAD'), index: git(root, 'ls-files', '-s', '-z') };
        assert.deepEqual(after, before, name);
      }
    }
  }
});

test('commit_refused_when_main_moved', async () => {
  const root = backlog();
  writeFileSync(join(root, 'a.md'), 'a2\n');
  writeFileSync(join(root, 'b.md'), 'operator\n');
  git(root, 'add', 'b.md');
  const before = { head: git(root, 'rev-parse', 'HEAD'), index: git(root, 'ls-files', '-s'), status: status(root) };
  await assert.rejects(
    withPath(moveMain(), () => commitPaths(root, ['a.md'], 'm', [], new Map([['a.md', 'a2\n']]))),
    { message: 'backlog commit failed: main moved while bl committed' },
  );
  // `main` keeps the other commit, on top of the commit before.
  assert.equal(git(root, 'log', '-1', '--format=%s'), 'other');
  assert.equal(git(root, 'rev-parse', 'HEAD~1'), before.head);
  assert.deepEqual(
    { index: git(root, 'ls-files', '-s'), status: status(root) },
    { index: before.index, status: before.status },
  );
  assert.equal(readFileSync(join(root, 'a.md'), 'utf8'), 'a2\n');
});

test('a store commit runs no git commit hook', async () => {
  const root = backlog();
  const ran = join(mkTempDir('bl-hook-'), 'ran');
  for (const hook of ['pre-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit']) {
    writeFileSync(join(root, '.git', 'hooks', hook), `#!/bin/sh\necho ${hook} >> ${JSON.stringify(ran)}\nexit 1\n`, {
      mode: 0o755,
    });
  }
  writeFileSync(join(root, 'a.md'), 'a2\n');
  assert.equal(await commitPaths(root, ['a.md'], 'm', []), git(root, 'rev-parse', 'HEAD'));
  assert.equal(git(root, 'show', 'HEAD:a.md'), 'a2');
  assert.equal(fs.existsSync(ran), false);
});

test('a reset that fails after update-ref keeps the commit and warns with the command that sets the index entries', async () => {
  const root = backlog();
  writeFileSync(join(root, 'a.md'), 'a2\n');
  const { value, chunks } = await stderrOfAsync(() =>
    withPath(gitBefore('reset', 'echo injected >&2; exit 1'), () => commitPaths(root, ['a.md'], 'm', [])),
  );
  assert.equal(value, git(root, 'rev-parse', 'HEAD'));
  assert.equal(git(root, 'show', 'HEAD:a.md'), 'a2');
  assert.deepEqual(chunks, [
    `warning: bl committed ${value}, but git could not set the index entries of its paths: injected; ` +
      `set them with: git -C ${root} reset -q -- a.md\n`,
  ]);
});

test('commit_outcome_after_main_may_have_moved_is_never_a_failure', async (t) => {
  /** Make the removal of the temporary index throw. */
  const failCleanup = () => {
    const rmSync = fs.rmSync;
    t.mock.method(fs, 'rmSync', (/** @type {any} */ path, ...rest) => {
      if (String(path).startsWith(join(tmpdir(), 'bl-index-'))) {
        throw Object.assign(new Error('EACCES: injected cleanup failure'), { code: 'EACCES' });
      }
      return rmSync(path, ...rest);
    });
    syncBuiltinESMExports();
  };
  t.afterEach(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  /**
   * [name, the text written to a.md, how it fails (it may give a fake git's directory), the end: the commit
   * is made, nothing to commit, or the error of the failure before `main` moved; the warning it gives]
   */
  const CASES = [
    ['commit_cleanup_failure_keeps_completed_result', 'a2\n', failCleanup, 'made', /could not remove its temporary/],
    ['commit_cleanup_failure_with_nothing_to_commit', 'a\n', failCleanup, null, /could not remove its temporary/],
    [
      'commit_cleanup_failure_keeps_the_error_before_main_moved',
      'a2\n',
      (root) => (failCleanup(), lockMain(root)),
      /^backlog commit failed: .*main\.lock/s,
      /could not remove its temporary/,
    ],
    [
      'commit_reset_failure_whose_warning_cannot_be_written',
      'a2\n',
      () => {
        t.mock.method(process.stderr, 'write', () => {
          throw new Error('EPIPE: broken pipe');
        });
        return gitBefore('reset', 'echo injected >&2; exit 1');
      },
      'made',
      null,
    ],
  ];
  for (const [name, text, breakIt, end, warning] of CASES) {
    await t.test(name, async () => {
      const root = backlog();
      writeFileSync(join(root, 'a.md'), text);
      const head = git(root, 'rev-parse', 'HEAD');
      const stderr = [];
      t.mock.method(process.stderr, 'write', (/** @type {string} */ line) => (stderr.push(String(line)), true));
      const bin = breakIt(root);
      const commit = withPath(typeof bin === 'string' ? bin : null, () =>
        commitPaths(root, ['a.md'], 'm', [], new Map([['a.md', text]])),
      );
      if (end instanceof RegExp) {
        await assert.rejects(commit, { message: end });
        assert.equal(git(root, 'rev-parse', 'HEAD'), head);
      } else {
        const made = await commit;
        assert.equal(git(root, 'show', 'HEAD:a.md'), text.trimEnd());
        assert.equal(made, end === 'made' ? git(root, 'rev-parse', 'HEAD') : null);
        if (end === 'made') assert.notEqual(made, head);
        // The index entry holds what HEAD holds, unless the reset failed.
        if (!name.startsWith('commit_reset_failure')) assert.equal(git(root, 'show', ':a.md'), text.trimEnd());
      }
      if (warning !== null)
        assert.ok(
          stderr.some((line) => warning.test(line)),
          stderr.join(''),
        );
      assert.equal(readFileSync(join(root, 'a.md'), 'utf8'), text);
    });
  }
});

// When update-ref fails and HEAD cannot be read, bl cannot know whether `main` moved.
// It reports neither a commit nor a failure (`EUNCERTAIN`), sets no index entry, and changes no file.
test('commit_unknown_update_result_is_never_a_completed_commit', async (t) => {
  /** [name, whether the update-ref moved `main` before it failed] */
  const CASES = [
    ['commit_unknown_update_result_and_failed_head_lookup', true],
    ['commit_unknown_update_result_without_move_is_not_success', false],
  ];
  for (const [name, moves] of CASES) {
    await t.test(name, async () => {
      const root = backlog();
      writeFileSync(join(root, 'a.md'), 'a2\n');
      const head = git(root, 'rev-parse', 'HEAD');
      const commit = withPath(gitUnknownUpdate(moves), () =>
        commitPaths(root, ['a.md'], 'm', [], new Map([['a.md', 'a2\n']])),
      );
      await assert.rejects(commit, {
        code: 'EUNCERTAIN',
        message: new RegExp(
          '^git update-ref may have moved main to [0-9a-f]{40}, and bl could not read HEAD to know: injected; ' +
            `bl leaves the files as they are\\. Check main with git -C ${root} log -1; .*` +
            `set the index entries with: git -C ${root} reset -q -- a\\.md$`,
        ),
      });
      assert.equal(git(root, 'rev-parse', moves ? 'HEAD~1' : 'HEAD'), head);
      assert.equal(git(root, 'show', ':a.md'), 'a', 'no index entry was set');
      assert.equal(readFileSync(join(root, 'a.md'), 'utf8'), 'a2\n');
    });
  }
});

test('commitPaths keeps a file name that starts with a space, also when the commit fails', async () => {
  for (const locked of [false, true]) {
    const root = backlog();
    git(root, 'rm', '-q', 'b.md');
    writeFileSync(join(root, ' a.md'), 'a\n');
    if (locked) lockMain(root);
    const before = { index: git(root, 'ls-files', '-s'), status: status(root) };
    const commit = commitPaths(root, [' a.md', 'b.md'], 'm', [], new Map([[' a.md', 'a\n']]));
    if (!locked) {
      assert.equal(await commit, git(root, 'rev-parse', 'HEAD'));
      assert.deepEqual(git(root, 'show', '--name-status', '--format=', 'HEAD').split('\n'), ['A\t a.md', 'D\tb.md']);
      continue;
    }
    await assert.rejects(commit, /backlog commit failed/);
    assert.deepEqual({ index: git(root, 'ls-files', '-s'), status: status(root) }, before, 'the index is as it was');
  }
});

test('commit_reads_listed_file_names_literally', async () => {
  // `d/key[1].md` read as a glob also matches the ignored `d/key1.md`.
  for (const [name, locked, state] of [
    ['the commit', false, () => {}],
    [
      'a failed commit of an intent-to-add file',
      true,
      (r) => git(r, '--literal-pathspecs', 'add', '-N', 'd/key[1].md'),
    ],
  ]) {
    const root = backlog();
    mkdirSync(join(root, 'd'));
    writeFileSync(join(root, 'd/a.md'), 'a\n');
    git(root, 'add', 'd');
    git(root, 'commit', '-q', '-m', 'd');
    fs.appendFileSync(join(root, '.git', 'info', 'exclude'), 'd/key1.md\n');
    writeFileSync(join(root, 'd/key1.md'), 'ignored\n');
    writeFileSync(join(root, 'd/key[1].md'), 'listed\n');
    if (locked) lockMain(root);
    state(root);
    const before = git(root, 'ls-files', '-s');
    const commit = commitPaths(root, ['d'], 'm', []);
    if (!locked) {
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
    assert.equal(git(root, 'ls-files', '-s'), before, `${name}: the index is as it was`);
  }
});

test('a check that cannot run makes no commit', async () => {
  /** [the git command of a check that fails, whether the paths hold a change] */
  const CASES = [
    ['write-tree', true],
    ['check-ignore', true],
    ['hash-object', true],
    ['check-ignore', false],
  ];
  for (const [command, changes] of CASES) {
    const name = `${command} fails, ${changes ? 'with a change' : 'with nothing to commit'}`;
    const root = backlog();
    const text = changes ? 'a2\n' : 'a\n';
    writeFileSync(join(root, 'a.md'), text);
    const head = git(root, 'rev-parse', 'HEAD');
    const bin = gitBefore(command, 'echo injected >&2; exit 3');
    await assert.rejects(
      withPath(bin, () => commitPaths(root, ['a.md'], 'm', [], new Map([['a.md', text]]))),
      { message: /^backlog commit failed: .*injected/s },
      name,
    );
    assert.equal(git(root, 'rev-parse', 'HEAD'), head, name);
    assert.equal(git(root, 'diff', '--cached', '--name-only'), '', `${name}: the index is as it was`);
    assert.equal(readFileSync(join(root, 'a.md'), 'utf8'), text, name);
  }
});

test('a path that holds only an ignored file makes no commit, and what the operator staged stays staged', async () => {
  const root = backlog();
  fs.appendFileSync(join(root, '.git', 'info', 'exclude'), 'logs/\n');
  mkdirSync(join(root, 'logs'));
  writeFileSync(join(root, 'logs/x.log'), 'x\n');
  // The operator's staged edit, which a commit of the whole index would take.
  writeFileSync(join(root, 'b.md'), 'operator\n');
  git(root, 'add', 'b.md');
  const head = git(root, 'rev-parse', 'HEAD');
  assert.equal(await commitPaths(root, ['logs'], 'm', []), null);
  assert.equal(git(root, 'rev-parse', 'HEAD'), head);
  assert.equal(git(root, 'show', ':b.md'), 'operator', 'b.md stays staged');
});

test('a git command that fails while bl builds the commit leaves main and the index as they were', async () => {
  const count = join(mkTempDir('bl-git-count-'), 'n');
  /** The shell line that fails the `n`th call whose arguments match the shell `case` pattern `args`. */
  const failCall = (/** @type {string} */ args, /** @type {number} */ n) =>
    `case "$*" in ${args}) echo x >> ${count}; [ "$(wc -l < ${count})" -eq ${n} ] && { echo injected >&2; exit 128; };; esac`;
  /** [name, the git command, the shell line before it] */
  const CASES = [
    ['the read-tree of HEAD', 'read-tree', failCall('read-tree*', 1)],
    ['the add of the files', 'add', failCall('"add -f"*', 1)],
    ['the listing of the files of HEAD that are gone', 'ls-files', failCall('"ls-files -z -c -- "*', 1)],
    ['the write-tree of the new tree', 'write-tree', failCall('write-tree', 2)],
    ['the trailers', 'interpret-trailers', failCall('interpret-trailers*', 1)],
    ['the commit-tree', 'commit-tree', failCall('commit-tree*', 1)],
    ['the update-ref', 'update-ref', failCall('update-ref*', 1)],
  ];
  for (const [name, command, before] of CASES) {
    writeFileSync(count, '');
    const root = backlog();
    writeFileSync(join(root, 'a.md'), 'a2\n');
    writeFileSync(join(root, 'b.md'), 'operator\n');
    git(root, 'add', 'b.md');
    const state = () => ({ head: git(root, 'rev-parse', 'HEAD'), index: git(root, 'ls-files', '-s') });
    const start = state();
    await assert.rejects(
      withPath(gitBefore(command, before), () => commitPaths(root, ['a.md'], 'm', [])),
      { message: /^backlog commit failed: .*injected/s },
      name,
    );
    assert.deepEqual(state(), start, name);
  }
});

test('a failed commit throws and leaves the index entries of its paths as they were', async () => {
  const root = backlog();
  lockMain(root);
  writeFileSync(join(root, 'a.md'), 'a2\n');
  writeFileSync(join(root, 'b.md'), 'b2\n');
  git(root, 'add', 'b.md');
  writeFileSync(join(root, 'b.md'), 'b3\n');
  writeFileSync(join(root, 'c.md'), 'c\n');
  const head = git(root, 'rev-parse', 'HEAD');
  await assert.rejects(commitPaths(root, ['a.md', 'b.md', 'c.md'], 'm', []), {
    message: /^backlog commit failed: .*main\.lock/s,
  });
  assert.equal(git(root, 'rev-parse', 'HEAD'), head);
  assert.deepEqual(status(root), [' M a.md', '?? c.md', 'MM b.md']);
  assert.equal(git(root, 'show', ':b.md'), 'b2');
});

test('commitPaths refuses a commit that does not hold the checked text of a file', async () => {
  // The caller checked `d/a.md` as `a2` and found no `d/new.md`; it commits the directory `d`.
  const checked = new Map([
    ['d/a.md', 'a2\n'],
    ['d/new.md', null],
  ]);
  /**
   * [name, the shell line another writer runs as git add starts (or the git command named last
   * starts), the end: made or refused, that git command]
   */
  const CASES = [
    ['a checked file changes before the add', "printf 'other\\n' > d/a.md", 'refused'],
    ['a file checked absent appears before the files are listed', "printf 'n\\n' > d/new.md", 'refused', 'ls-files'],
    // git add gets the files listed before it, so a file that appears later stays out of the commit.
    ['a file checked absent appears as git add starts', "printf 'n\\n' > d/new.md", 'made'],
    ['a checked file is deleted before the add', 'rm d/a.md', 'refused'],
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
    const index = git(root, 'ls-files', '-s');
    const commit = withPath(gitBefore(command, before), () => commitPaths(root, ['d'], 'm', [], checked));
    if (end === 'made') {
      assert.notEqual(await commit, null, name);
      assert.deepEqual(git(root, 'ls-tree', '-r', '--name-only', 'HEAD', '--', 'd').split('\n'), ['d/a.md'], name);
      continue;
    }
    await assert.rejects(
      commit,
      { message: /^backlog commit failed: d\/(a|new)\.md changed after bl checked it$/, code: 'ECHANGED' },
      name,
    );
    assert.equal(git(root, 'rev-parse', 'HEAD'), head, name);
    assert.equal(git(root, 'ls-files', '-s'), index, `${name}: the index is as it was`);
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
      const commit = withPath(bin, () => commitPaths(root, ['a.md'], 'm', [], new Map([['a.md', text]])));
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

test('commitPaths_restores_state_after_recording_failure', async (t) => {
  // The day files of today and tomorrow (UTC), so a test that runs across midnight finds its day.
  const dayFiles = (root) =>
    [0, 1].map((n) =>
      join(root, '.bl', 'history', `${new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10)}.jsonl`),
    );
  const recorder = (root) => ({ backlogDir: root, keepDays: 14, bl: ['bl'], check: historyLineFaults });
  /**
   * Make the open of the `n`th kept stdout file throw. The recorded git children of a commit are, in
   * order: 1 the read-tree, 2 the add, 3 the update-ref, 4 the reset.
   */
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

  /**
   * [name, how the recording fails (before the call; it may give a fake git's directory), the end:
   * the write commits, commits and warns that the index entries are not set, or fails with the error]
   */
  const CASES = [
    [
      'the lines of the git children cannot be appended',
      (root) => dayFiles(root).forEach((file) => mkdirSync(file, { recursive: true })),
      'commits',
    ],
    [
      'the line of the git update-ref cannot be appended',
      (root) =>
        gitBefore(
          'update-ref',
          dayFiles(root)
            .map((file) => `rm -f '${file}' && mkdir -p '${file}'`)
            .join('; '),
        ),
      'commits',
    ],
    [
      'the line cannot be appended and its warning cannot be written',
      (root) => {
        dayFiles(root).forEach((file) => mkdirSync(file, { recursive: true }));
        t.mock.method(process.stderr, 'write', () => {
          throw new Error('EPIPE: broken pipe');
        });
      },
      'commits',
    ],
    // A read-tree that did not start built nothing: its error goes up as it is.
    ['the git read-tree cannot make its output files', () => failOpen(1), /^EMFILE/],
    ['the git update-ref cannot make its output files', () => failOpen(3), /^backlog commit failed: EMFILE/],
    ['the git reset cannot make its output files', () => failOpen(4), 'warns'],
  ];
  for (const [name, breakRecording, end] of CASES) {
    await t.test(name, async () => {
      const root = backlog();
      writeFileSync(join(root, 'a.md'), 'a2\n');
      const head = git(root, 'rev-parse', 'HEAD');
      const stderr = [];
      t.mock.method(process.stderr, 'write', (/** @type {string} */ text) => (stderr.push(String(text)), true));
      const bin = breakRecording(root);
      const commit = withPath(typeof bin === 'string' ? bin : null, () =>
        withRecorder(recorder(root), () => commitPaths(root, ['a.md'], 'm', [])),
      );
      if (end instanceof RegExp) {
        await assert.rejects(commit, { message: end });
        assert.equal(git(root, 'rev-parse', 'HEAD'), head);
        assert.equal(git(root, 'show', ':a.md'), 'a');
      } else {
        await commit;
        assert.notEqual(git(root, 'rev-parse', 'HEAD'), head);
        assert.equal(git(root, 'show', 'HEAD:a.md'), 'a2');
        if (name.includes('cannot be appended') && !name.includes('warning')) {
          assert.ok(stderr.some((line) => line.startsWith('bl: the command history has no line for ')));
        }
        // The index holds what HEAD holds, unless the reset could not run; then a warning says so.
        assert.equal(git(root, 'show', ':a.md'), end === 'warns' ? 'a' : 'a2');
        assert.equal(
          stderr.some((line) => line.includes('git could not set the index entries')),
          end === 'warns',
        );
      }
      // The file keeps what the caller wrote.
      assert.equal(readFileSync(join(root, 'a.md'), 'utf8'), 'a2\n');
    });
  }
});

test('commitPaths_post_commit_output_failure_keeps_head_and_index_consistent', async (t) => {
  /** Make the read-back of the `n`th kept stdout file throw: 1 is the read-tree's, 3 the update-ref's. */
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
    // The read-tree ran on the temporary index only: its error goes up as it is, and nothing changed.
    ['the output of the git read-tree cannot be read back', 1, false],
    // The update-ref moved `main`: the commit stays, and the write succeeds.
    ['the output of the git update-ref cannot be read back', 3, true],
  ];
  for (const [name, n, commits] of CASES) {
    await t.test(name, async () => {
      const root = backlog();
      writeFileSync(join(root, 'a.md'), 'a2\n');
      const head = git(root, 'rev-parse', 'HEAD');
      failReadBack(n);
      const commit = withRecorder({ backlogDir: root, keepDays: 14, bl: ['bl'], check: historyLineFaults }, () =>
        commitPaths(root, ['a.md'], 'm', []),
      );
      if (commits) {
        await commit;
        assert.notEqual(git(root, 'rev-parse', 'HEAD'), head);
        assert.equal(git(root, 'show', 'HEAD:a.md'), 'a2');
      } else {
        await assert.rejects(commit, { message: /^EIO/ });
        assert.equal(git(root, 'rev-parse', 'HEAD'), head);
      }
      // The index holds what HEAD holds; the file keeps what the caller wrote.
      assert.equal(git(root, 'show', ':a.md'), git(root, 'show', 'HEAD:a.md'));
      assert.equal(readFileSync(join(root, 'a.md'), 'utf8'), 'a2\n');
    });
  }
});

test('a bl that SIGKILL ends during a commit leaves no lock that stops the next commit', async () => {
  const root = backlog();
  writeFileSync(join(root, 'a.md'), 'a2\n');
  // The git of the child process kills it as soon as the update-ref has moved `main`.
  const bin = gitBefore('update-ref', `${JSON.stringify(REAL_GIT)} "$@"; kill -9 "$KILL_PID"; exit 0`);
  const child = spawnSyncFiles(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { commitPaths } from ${JSON.stringify(new URL('./commit.js', import.meta.url).href)};
       process.env.KILL_PID = String(process.pid);
       await commitPaths(process.argv[1], ['a.md'], 'm', []);`,
      root,
    ],
    { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } },
  );
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  assert.equal(git(root, 'show', 'HEAD:a.md'), 'a2', 'the killed commit reached main');
  writeFileSync(join(root, 'a.md'), 'a3\n');
  const made = await commitPaths(root, ['a.md'], 'm', []);
  assert.equal(made, git(root, 'rev-parse', 'HEAD'));
  assert.equal(git(root, 'show', 'HEAD:a.md'), 'a3');
});

test('commitTexts commits the given texts over HEAD, and touches no checkout file and no index entry', async () => {
  const root = backlog();
  git(root, 'update-index', '--chmod=+x', 'a.md');
  git(root, 'commit', '-q', '-m', 'exec');
  // An edit on disk and an edit in the index, which the commit does not take.
  writeFileSync(join(root, 'a.md'), 'disk\n');
  writeFileSync(join(root, 'b.md'), 'staged\n');
  git(root, 'add', 'b.md');
  const before = { index: git(root, 'ls-files', '-s'), status: status(root) };
  const texts = new Map([
    ['a.md', 'a2\n'],
    ['new/c.md', 'c\n'],
  ]);
  const made = await commitTexts(root, texts, 'chore: texts', ['Bl-Item: S-1'], () => {});
  assert.equal(made, git(root, 'rev-parse', 'HEAD'));
  assert.deepEqual(
    git(root, 'ls-tree', '-r', 'HEAD')
      .split('\n')
      .map((line) => line.replace(/ blob \w+/, '')),
    ['100755\ta.md', '100644\tb.md', '100644\tnew/c.md'],
  );
  assert.deepEqual(
    ['a.md', 'b.md', 'new/c.md'].map((path) => git(root, 'show', `HEAD:${path}`)),
    ['a2', 'b', 'c'],
  );
  assert.match(git(root, 'log', '-1', '--format=%B'), /Bl-Item: S-1$/);
  assert.equal(readFileSync(join(root, 'a.md'), 'utf8'), 'disk\n');
  assert.equal(fs.existsSync(join(root, 'new')), false);
  assert.equal(git(root, 'ls-files', '-s'), before.index);
});

test('commitTexts calls beforeMove with the commit before main moves, and a throw leaves main', async () => {
  for (const throws of [false, true]) {
    const root = backlog();
    const head = git(root, 'rev-parse', 'HEAD');
    const seen = [];
    const commit = commitTexts(root, new Map([['a.md', 'a2\n']]), 'm', [], (made) => {
      seen.push({ type: git(root, 'cat-file', '-t', made), head: git(root, 'rev-parse', 'HEAD') });
      if (throws) throw new Error('the journal cannot be written');
    });
    if (throws) {
      await assert.rejects(commit, { message: 'the journal cannot be written' });
      assert.equal(git(root, 'rev-parse', 'HEAD'), head);
    } else {
      assert.notEqual(await commit, head);
    }
    assert.deepEqual(seen, [{ type: 'commit', head }]);
  }
});

test('commitTexts reports an unknown update-ref outcome as EUNCERTAIN, with no command for the index', async () => {
  const root = backlog();
  const index = git(root, 'ls-files', '-s');
  const seen = [];
  const commit = withPath(gitUnknownUpdate(true), () =>
    commitTexts(root, new Map([['a.md', 'a2\n']]), 'm', [], (made) => seen.push(made)),
  );
  await assert.rejects(commit, (error) => {
    assert.equal(error.code, 'EUNCERTAIN');
    assert.match(error.message, new RegExp(`may have moved main to ${seen[0]}, .* log -1$`));
    return true;
  });
  assert.equal(seen.length, 1);
  assert.equal(git(root, 'ls-files', '-s'), index);
});

test('commitTexts of the texts of HEAD makes no commit, gives null and still calls beforeMove with HEAD', async () => {
  const root = backlog();
  const head = git(root, 'rev-parse', 'HEAD');
  const seen = [];
  assert.equal(await commitTexts(root, new Map([['a.md', 'a\n']]), 'm', [], (made) => seen.push(made)), null);
  assert.equal(git(root, 'rev-parse', 'HEAD'), head);
  assert.deepEqual(seen, [head]);
});

test('commitTexts on a detached HEAD, as in a rebase that nobody ended, commits nothing and names git status', async () => {
  const root = backlog();
  git(root, 'checkout', '-q', '--detach');
  const before = { head: git(root, 'rev-parse', 'HEAD'), main: git(root, 'rev-parse', 'main'), status: status(root) };
  const seen = [];
  await assert.rejects(
    commitTexts(root, new Map([['a.md', 'a2\n']]), 'm', [], (made) => seen.push(made)),
    (error) => {
      assert.ok(error.message.includes(root), error.message);
      assert.match(error.message, /no branch/);
      assert.match(error.message, /git -C \S+ status/);
      return true;
    },
  );
  assert.deepEqual(seen, []);
  assert.deepEqual(
    { head: git(root, 'rev-parse', 'HEAD'), main: git(root, 'rev-parse', 'main'), status: status(root) },
    before,
  );
  assert.equal(readFileSync(join(root, 'a.md'), 'utf8'), 'a\n');
});

test('a HEAD that a person detaches while bl commits does not take the commit off the branch', async () => {
  const root = backlog();
  const made = await commitTexts(root, new Map([['a.md', 'a2\n']]), 'm', [], () =>
    git(root, 'checkout', '-q', '--detach'),
  );
  assert.equal(git(root, 'rev-parse', 'main'), made);
  assert.equal(git(root, 'show', 'main:a.md'), 'a2');
});

test('a backlog that is not a git repo of its own is an error', async () => {
  const root = mkTempDir('bl-commit-');
  writeFileSync(join(root, 'a.md'), 'a\n');
  await assert.rejects(commitPaths(root, ['a.md'], 'm', []), { message: /is not a git repo of its own/ });
});
