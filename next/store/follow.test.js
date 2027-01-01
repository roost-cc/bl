import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import { _hooks } from '../lib/atomic-write.js';
import { mainSyncLockPath } from '../lib/main-sync.js';
import { withEnv } from '../test/helpers/env.js';
import { git, gitBefore, initRepo } from '../test/helpers/git.js';
import { holdLock } from '../test/helpers/hold-lock.js';
import { stderrOfAsync } from '../test/helpers/streams.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import {
  finishJournal,
  follow,
  JOURNAL,
  journalAdd,
  journalSettle,
  readJournal,
  underBacklogLock,
  writeJournal,
} from './follow.js';
import { digest } from './signatures.js';

/** The files of the old commit, and of the new one: `null` for none, `{ link }` for a link. */
const OLD = {
  'same.md': 's\n',
  'a.md': 'a1\n',
  'b.md': 'b1\n',
  'gone/deep/x.md': 'x\n',
  'pic.png': Buffer.from('89504e470d0a1a0afffe01', 'hex'),
  'was/x.md': 'x\n',
  'flat.md': 'f\n',
  '*.md': 'star1\n',
};
const NEW = {
  'same.md': 's\n',
  'a.md': 'a2\n',
  'b.md': 'b2\n',
  'new/dir/c.sh': '#!/bin/sh\n',
  'link.md': { link: 'a.md' },
  'pic.png': Buffer.from('89504e470d0a1a0ac32802', 'hex'),
  'new.png': Buffer.from('89504e470d0a1a0ac32802', 'hex'),
  // A directory that becomes a file, and a file that becomes a directory.
  was: 'w\n',
  'flat.md/x.md': 'f\n',
  // A name that git reads as a glob when it is not a literal pathspec.
  '*.md': 'star2\n',
};

/** Each path of the new commit's change, with the hash of the old text or null, as a writer notes it. */
const NOTED = Object.fromEntries(
  [...new Set([...Object.keys(OLD), ...Object.keys(NEW)])].map((p) => [
    p,
    OLD[p] === undefined ? null : digest(OLD[p]),
  ]),
);

/**
 * A backlog whose `main` has moved to the new commit while its checkout and its
 * index still hold the old one, as a `bl` killed after it moved `main` leaves
 * it. Built once; each test works on its own copy (`backlog`).
 */
const FIXTURE = (() => {
  const root = mkTempDir('bl-follow-fixture-');
  initRepo(root);
  writeFileSync(join(root, '.gitignore'), '.bl/\n');
  const put = (files) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(root, path, '..'), { recursive: true });
      if (typeof text === 'string' || Buffer.isBuffer(text)) writeFileSync(join(root, path), text);
      else symlinkSync(text.link, join(root, path));
    }
  };
  put(OLD);
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'old');
  const old = git(root, 'rev-parse', 'HEAD');
  git(root, 'rm', '-q', '-r', 'gone', 'was', 'flat.md');
  put(NEW);
  git(root, 'add', '-A');
  git(root, 'update-index', '--chmod=+x', 'new/dir/c.sh');
  git(root, 'commit', '-q', '-m', 'new');
  const commit = git(root, 'rev-parse', 'HEAD');
  git(root, 'reset', '-q', '--hard', old);
  git(root, 'update-ref', 'HEAD', commit);
  return { root, commit };
})();

/** A copy of the fixture: `{ root, commit }`. */
function backlog() {
  const root = mkTempDir('bl-follow-');
  cpSync(FIXTURE.root, root, { recursive: true, verbatimSymlinks: true });
  return { root, commit: FIXTURE.commit };
}

/** The paths whose index entries differ from `HEAD`'s. */
const staged = (root) => git(root, 'diff', '--cached', '--name-only').split('\n').filter(Boolean).sort();

/** The text of the backlog file `path`, `'<dir>'` for a directory, or null when nothing is there. */
const text = (root, path) => {
  const abs = join(root, path);
  if (!existsSync(abs)) return null;
  return statSync(abs).isDirectory() ? '<dir>' : readFileSync(abs, 'utf8');
};

test('follow: a file that holds what the commit holds is done', () => {
  const { root, commit } = backlog();
  assert.deepEqual(follow(root, commit, { 'same.md': digest('other\n') }), []);
  assert.equal(text(root, 'same.md'), 's\n');
});

test('follow: a file that holds the noted text gets the commit text, and its index entry is that of HEAD', () => {
  const { root, commit } = backlog();
  assert.deepEqual(follow(root, commit, { 'a.md': NOTED['a.md'] }), []);
  assert.equal(text(root, 'a.md'), 'a2\n');
  assert.ok(!staged(root).includes('a.md'));
});

test('follow: an absent file noted null is made with its new directories and the mode of the commit', () => {
  const { root, commit } = backlog();
  assert.deepEqual(follow(root, commit, { 'new/dir/c.sh': null }), []);
  assert.equal(text(root, 'new/dir/c.sh'), '#!/bin/sh\n');
  assert.equal(statSync(join(root, 'new/dir/c.sh')).mode & 0o777, 0o755);
});

test('follow: a file that the commit does not have goes, with each directory that this leaves empty', () => {
  const { root, commit } = backlog();
  assert.deepEqual(follow(root, commit, { 'gone/deep/x.md': NOTED['gone/deep/x.md'] }), []);
  assert.equal(existsSync(join(root, 'gone')), false);
  assert.ok(!staged(root).includes('gone/deep/x.md'));
});

test('follow: a file is compared and written by its bytes, also bytes that are not UTF-8', () => {
  const { root, commit } = backlog();
  assert.deepEqual(follow(root, commit, { 'pic.png': NOTED['pic.png'], 'new.png': null }), []);
  for (const path of ['pic.png', 'new.png']) assert.ok(readFileSync(join(root, path)).equals(NEW[path]), path);
  assert.equal(git(root, 'status', '--porcelain', '--', 'pic.png', 'new.png'), '');
});

test('follow: a directory in the checkout is held and stays', () => {
  const { root, commit } = backlog();
  mkdirSync(join(root, 'new.png'));
  assert.deepEqual(follow(root, commit, { 'new.png': null }), ['new.png']);
  assert.ok(statSync(join(root, 'new.png')).isDirectory());
});

test('follow: a file with another text is held and keeps it', () => {
  const { root, commit } = backlog();
  writeFileSync(join(root, 'b.md'), 'hand\n');
  assert.deepEqual(follow(root, commit, { 'b.md': NOTED['b.md'] }), ['b.md']);
  assert.equal(text(root, 'b.md'), 'hand\n');
});

test('follow: an entry of the commit that is not a regular file is held', () => {
  const { root, commit } = backlog();
  assert.deepEqual(follow(root, commit, { 'link.md': null }), ['link.md']);
  assert.equal(existsSync(join(root, 'link.md')), false);
});

test('follow: a hand save between the compare and the rename is kept, and the path is held', () => {
  const { root, commit } = backlog();
  _hooks.beforeRename = () => writeFileSync(join(root, 'a.md'), 'hand\n');
  try {
    assert.deepEqual(follow(root, commit, { 'a.md': NOTED['a.md'] }), ['a.md']);
  } finally {
    _hooks.beforeRename = null;
  }
  assert.equal(text(root, 'a.md'), 'hand\n');
});

test('follow: run again after it was cut short, it gives the end state of one run', () => {
  const once = backlog();
  const twice = backlog();
  for (const { root } of [once, twice]) writeFileSync(join(root, 'b.md'), 'hand\n');
  const held = follow(once.root, once.commit, NOTED);
  // Cut short: some files followed, and their index entries not set yet.
  follow(twice.root, twice.commit, { 'a.md': NOTED['a.md'], 'gone/deep/x.md': NOTED['gone/deep/x.md'] });
  git(twice.root, 'read-tree', 'HEAD~1');
  assert.deepEqual(follow(twice.root, twice.commit, NOTED), held);
  for (const path of Object.keys(NOTED)) assert.equal(text(twice.root, path), text(once.root, path), path);
  assert.equal(existsSync(join(twice.root, 'gone')), existsSync(join(once.root, 'gone')));
  assert.deepEqual(staged(twice.root), staged(once.root));
});

test('follow: run again after a kill cut short a file that becomes a directory, or back, it reaches the end of one run', async (t) => {
  const files = {
    'was/x.md': NOTED['was/x.md'],
    was: null,
    'flat.md': NOTED['flat.md'],
    'flat.md/x.md': null,
  };
  /** The checkout as a kill left it in the first run. */
  const CUTS = {
    'after was/x.md went, before its directory': (/** @type {string} */ root) => unlinkSync(join(root, 'was/x.md')),
    'after was was written': (/** @type {string} */ root) => {
      rmSync(join(root, 'was'), { recursive: true });
      writeFileSync(join(root, 'was'), NEW.was);
    },
    'after flat.md/x.md was written': (/** @type {string} */ root) => {
      rmSync(join(root, 'flat.md'));
      mkdirSync(join(root, 'flat.md'));
      writeFileSync(join(root, 'flat.md/x.md'), NEW['flat.md/x.md']);
    },
  };
  for (const [name, cut] of Object.entries(CUTS)) {
    await t.test(name, () => {
      const { root, commit } = backlog();
      cut(root);
      assert.deepEqual(follow(root, commit, files), []);
      assert.equal(text(root, 'was'), 'w\n');
      assert.equal(text(root, 'flat.md/x.md'), 'f\n');
    });
  }
});

test('follow: a path of given gets its text and its mode, with no read of the commit; no mode gives the mode of a new file', () => {
  const { root, commit } = backlog();
  writeFileSync(join(root, 'fresh'), '');
  // The given texts differ from the commit's: only a follow that reads no text from git writes them.
  const given = new Map([
    ['a.md', { text: 'given a\n', mode: 0o600 }],
    ['new/dir/c.sh', { text: 'given c\n', mode: undefined }],
  ]);
  assert.deepEqual(follow(root, commit, { 'a.md': NOTED['a.md'], 'new/dir/c.sh': null }, given), []);
  assert.equal(text(root, 'a.md'), 'given a\n');
  assert.equal(statSync(join(root, 'a.md')).mode & 0o777, 0o600);
  assert.equal(text(root, 'new/dir/c.sh'), 'given c\n');
  assert.equal(statSync(join(root, 'new/dir/c.sh')).mode & 0o777, statSync(join(root, 'fresh')).mode & 0o777);
});

test('journalAdd adds an entry at the end; journalSettle drops the entry of its commit and holds its paths with one warning each', async () => {
  const { root, commit } = backlog();
  const other = git(root, 'rev-parse', 'HEAD~1');
  journalAdd(root, { commit: other, files: { 'b.md': null } });
  journalAdd(root, { commit, files: { 'a.md': NOTED['a.md'] } });
  assert.deepEqual(
    readJournal(root).entries.map((entry) => entry.commit),
    [other, commit],
  );
  writeFileSync(join(root, 'a.md'), 'hand\n');
  const { chunks } = await stderrOfAsync(async () => journalSettle(root, commit, ['a.md']));
  assert.deepEqual(readJournal(root), {
    entries: [{ commit: other, files: { 'b.md': null } }],
    held: { 'a.md': commit },
  });
  const warnings = chunks.join('').split('\n').filter(Boolean);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes('a.md') && warnings[0].includes(commit), warnings[0]);
  journalSettle(root, other, []);
  assert.deepEqual(readJournal(root), { entries: [], held: { 'a.md': commit } });
});

test('journalSettle holds a path whose name is a key of a plain object, and warns for it', async () => {
  const { root, commit } = backlog();
  const { chunks } = await stderrOfAsync(async () => journalSettle(root, commit, ['constructor', '__proto__']));
  assert.deepEqual(Object.keys(readJournal(root).held).sort(), ['__proto__', 'constructor']);
  assert.equal(chunks.join('').split('\n').filter(Boolean).length, 2);
});

test('readJournal reads back what writeJournal wrote, and an empty journal removes the file', () => {
  const { root, commit } = backlog();
  assert.deepEqual(readJournal(root), { entries: [], held: {} });
  const journal = { entries: [{ commit, files: { 'a.md': NOTED['a.md'], 'n.md': null } }], held: { 'b.md': commit } };
  writeJournal(root, journal);
  assert.deepEqual(readJournal(root), journal);
  writeJournal(root, { entries: [], held: {} });
  assert.equal(existsSync(join(root, JOURNAL)), false);
});

test('readJournal: a journal that fails its schema is an error that names the file, and the file stays', () => {
  const { root } = backlog();
  mkdirSync(join(root, '.bl'), { recursive: true });
  writeFileSync(join(root, JOURNAL), '{"entries": [{"commit": "x"}], "held": {}}\n');
  assert.throws(
    () => readJournal(root),
    (e) => e.message.includes(join(root, JOURNAL)),
  );
  assert.ok(existsSync(join(root, JOURNAL)));
});

test('finishJournal throws unless this process holds the backlog lock', async () => {
  const { root } = backlog();
  await assert.rejects(finishJournal(root), /does not hold the backlog lock/);
});

test('finishing the journal drops an entry whose commit never reached main, and touches no file', async () => {
  const { root } = backlog();
  const orphan = git(root, 'commit-tree', 'HEAD^{tree}', '-m', 'never on main');
  writeJournal(root, { entries: [{ commit: orphan, files: { 'a.md': NOTED['a.md'] } }], held: {} });
  await underBacklogLock(root, () => {});
  assert.equal(text(root, 'a.md'), 'a1\n');
  assert.equal(existsSync(join(root, JOURNAL)), false);
});

test('finishing the journal keeps it, and touches no file, when git fails to read the branch, whether main holds a commit or what it holds', async (t) => {
  /** The git command that fails, and the shell test of its arguments. */
  const FAILS = [
    ['symbolic-ref', 'true'],
    ['merge-base', 'true'],
    ['cat-file', '[ "$2" = --filters ]'],
  ];
  for (const [command, when] of FAILS) {
    await t.test(command, async () => {
      const { root, commit } = backlog();
      const journal = { entries: [{ commit, files: { 'a.md': NOTED['a.md'] } }], held: {} };
      writeJournal(root, journal);
      const failing = gitBefore(command, `if ${when}; then echo "fatal: injected" >&2; exit 128; fi`);
      await withEnv({ PATH: `${failing}:${process.env.PATH}` }, () =>
        assert.rejects(
          underBacklogLock(root, () => {}),
          /injected/,
        ),
      );
      assert.equal(text(root, 'a.md'), 'a1\n');
      assert.deepEqual(readJournal(root), journal);
      await underBacklogLock(root, () => {});
      assert.equal(text(root, 'a.md'), 'a2\n');
    });
  }
});

test('a journal that bl cannot read, such as a directory at its path, fails the take of the backlog lock before the callback, and stays', async () => {
  const { root } = backlog();
  mkdirSync(join(root, JOURNAL), { recursive: true });
  let ran = false;
  await assert.rejects(
    underBacklogLock(root, () => {
      ran = true;
    }),
    { code: 'EISDIR' },
  );
  assert.equal(ran, false);
  assert.equal(text(root, JOURNAL), '<dir>');
});

test('finishing the journal keeps it, and the held paths, when git fails to say whether a held path holds what HEAD holds', async (t) => {
  /** The git command that fails, the shell test of its arguments, and the held path that it checks. */
  const FAILS = [
    ['ls-tree', 'true', 'a.md'],
    ['cat-file', '[ "$2" = --filters ]', 'a.md'],
    ['diff', 'true', 'link.md'],
  ];
  for (const [command, when, path] of FAILS) {
    await t.test(`${command}, for ${path}`, async () => {
      const { root, commit } = backlog();
      // The checkout of the held path holds what HEAD holds, so a check that works clears it.
      git(root, 'checkout', 'HEAD', '--', path);
      const journal = { entries: [], held: { [path]: commit } };
      writeJournal(root, journal);
      const failing = gitBefore(command, `if ${when}; then echo "fatal: injected" >&2; exit 128; fi`);
      await withEnv({ PATH: `${failing}:${process.env.PATH}` }, () =>
        assert.rejects(
          underBacklogLock(root, () => {}),
          /injected/,
        ),
      );
      assert.deepEqual(readJournal(root), journal);
      await underBacklogLock(root, () => {});
      assert.equal(existsSync(join(root, JOURNAL)), false);
    });
  }
});

test('finishing the journal does nothing while HEAD is detached', async () => {
  const { root, commit } = backlog();
  git(root, 'update-ref', '--no-deref', 'HEAD', commit);
  const journal = { entries: [{ commit, files: { 'a.md': NOTED['a.md'] } }], held: {} };
  writeJournal(root, journal);
  await underBacklogLock(root, () => {});
  assert.equal(text(root, 'a.md'), 'a1\n');
  assert.deepEqual(readJournal(root), journal);
});

test('finishing the journal throws an error that names the journal when the main sync lock stays taken', async () => {
  const { root, commit } = backlog();
  const holder = holdLock(mainSyncLockPath(root));
  try {
    await underBacklogLock(root, async () => {
      writeJournal(root, { entries: [{ commit, files: { 'a.md': NOTED['a.md'] } }], held: {} });
      await assert.rejects(finishJournal(root, { lockTimeoutMs: 50 }), (e) => e.message.includes(join(root, JOURNAL)));
    });
  } finally {
    holder.release();
  }
  assert.equal(text(root, 'a.md'), 'a1\n');
});

test('finishing the journal follows an entry of main before the callback, holds an edited file and warns once', async () => {
  const { root, commit } = backlog();
  writeFileSync(join(root, 'b.md'), 'hand\n');
  writeJournal(root, { entries: [{ commit, files: { 'a.md': NOTED['a.md'], 'b.md': NOTED['b.md'] } }], held: {} });
  const { value, chunks } = await stderrOfAsync(() => underBacklogLock(root, () => text(root, 'a.md')));
  assert.equal(value, 'a2\n');
  assert.deepEqual(readJournal(root), { entries: [], held: { 'b.md': commit } });
  const warnings = chunks.join('').split('\n').filter(Boolean);
  assert.equal(warnings.length, 1);
  for (const part of ['b.md', commit, 'checkout HEAD --', 'bl sync --commit'])
    assert.ok(warnings[0].includes(part), part);
  // A later take of the lock warns no more for the path that stays held.
  const again = await stderrOfAsync(() => underBacklogLock(root, () => {}));
  assert.deepEqual(again.chunks, []);
});

test('the warning of each kind of held path names why, and a drop command that settles it', async () => {
  const { root, commit } = backlog();
  writeFileSync(join(root, 'gone/deep/x.md'), 'hand\n');
  mkdirSync(join(root, 'new.png'));
  const files = { 'gone/deep/x.md': NOTED['gone/deep/x.md'], 'new.png': null, 'link.md': null };
  writeJournal(root, { entries: [{ commit, files }], held: {} });
  const { chunks } = await stderrOfAsync(() => underBacklogLock(root, () => {}));
  const warnings = chunks.join('').split('\n').filter(Boolean);
  assert.deepEqual(Object.keys(readJournal(root).held).sort(), Object.keys(files).sort());
  const why = { 'gone/deep/x.md': 'holds an edit', 'new.png': 'is a directory', 'link.md': 'not a regular file' };
  for (const [path, words] of Object.entries(why)) {
    const warning = warnings.find((w) => w.startsWith(`warning: ${path} `));
    assert.ok(warning?.includes(words), path);
    execFileSync('sh', ['-c', /; to drop it: (.*); to keep it:/.exec(warning)[1]], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }
  await underBacklogLock(root, () => {});
  assert.equal(existsSync(join(root, JOURNAL)), false);
  assert.deepEqual(
    staged(root).filter((path) => path in files),
    [],
  );
});

test('the two commands of a held path act on that path only, also when its name is a glob', async () => {
  const { root, commit } = backlog();
  writeFileSync(join(root, '*.md'), 'hand\n');
  writeFileSync(join(root, 'same.md'), 'other edit\n');
  writeJournal(root, { entries: [{ commit, files: { '*.md': NOTED['*.md'] } }], held: {} });
  const { chunks } = await stderrOfAsync(() => underBacklogLock(root, () => {}));
  const [, drop, keep] = /; to drop it: (.*); to keep it: (.*)$/m.exec(chunks.join('')) ?? [];
  execFileSync('sh', ['-c', keep.replace('<message>', 'kept')], { stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(git(root, 'show', 'HEAD:*.md'), 'hand');
  assert.deepEqual(git(root, 'show', '--name-only', '--format=', 'HEAD'), '*.md');
  writeFileSync(join(root, '*.md'), 'hand again\n');
  execFileSync('sh', ['-c', drop], { stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(text(root, '*.md'), 'hand\n');
  assert.equal(text(root, 'same.md'), 'other edit\n');
});

test('finishing the journal clears a held path whose bytes are what HEAD holds, and keeps one whose bytes are not, whatever the index says', async () => {
  const { root, commit } = backlog();
  writeFileSync(join(root, 'a.md'), 'a2\n');
  // The index has no entry for a.md, and hides the edit of b.md from git diff.
  git(root, 'rm', '-q', '-f', '--cached', 'a.md');
  git(root, 'reset', '-q', '--', 'b.md');
  git(root, 'update-index', '--assume-unchanged', 'b.md');
  writeJournal(root, { entries: [], held: { 'a.md': commit, 'b.md': commit } });
  await underBacklogLock(root, () => {});
  assert.deepEqual(readJournal(root).held, { 'b.md': commit });
  writeFileSync(join(root, 'b.md'), 'b2\n');
  await underBacklogLock(root, () => {});
  assert.equal(existsSync(join(root, JOURNAL)), false);
});
