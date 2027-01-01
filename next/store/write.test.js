import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, cpSync, existsSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { spawn } from 'child_process';
import { once } from 'events';
import { setTimeout as delay } from 'timers/promises';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { fixture, itemStatusLines, OPEN_CLOSED_LINES, storeContext } from '../test/helpers/config-fixture.js';
import { copyBacklog, createItems, engineBacklog } from '../test/helpers/engine-backlog.js';
import { spawnSyncFiles } from '../lib/child-stdio.js';
import { withEnv } from '../test/helpers/env.js';
import { assertPushHoldsNoBacklogLock } from '../test/helpers/fake-ssh.js';
import {
  git,
  gitBefore,
  gitUnknownUpdate,
  holdPushes,
  initRepo,
  pushedToOrigin,
  REAL_GIT,
  withOrigin,
} from '../test/helpers/git.js';
import { commandLines, readHistory, recording } from '../test/helpers/recording.js';
import { waitUntil } from '../test/helpers/wait-until.js';
import { inBox } from '../lib/command-history.js';
import { holdLock } from '../test/helpers/hold-lock.js';
import { stderrOfAsync } from '../test/helpers/streams.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { LOCK_FILE } from '../lib/lock.js';
import { parseDocument } from './document.js';
import { taskList } from './task-list.js';
import { attachEdge, listingView } from './graphs.js';
import { backlogText, itemDir, nextNumber, readView } from './items.js';
import { JOURNAL, readJournal, underBacklogLock } from './follow.js';
import { digest } from './signatures.js';
import { pushIfAhead } from './sync.js';
import { StoreCheckError, checkItem, stagedView, storeWrite } from './write.js';

const STORY = [
  'dir: stories',
  itemStatusLines('story').trimEnd(),
  'sections:',
  '  - name: Summary',
  '    required: true',
  '  - name: Acceptance Criteria',
  '  - name: Notes',
  '    initial: None.',
  'attributes:',
  '  - name: category',
  '    schema: { enum: [feature, bug, chore] }',
  '    required: true',
  '',
].join('\n');

const doc = (title) =>
  `# ${title}\n\n## Summary\n\nFirst.\n\n## Acceptance Criteria\n\n- [ ] a\n- [ ] b\n\n## Notes\n\nNone.\n`;

const S1 = 'stories/S1-one/index.md';
const S2 = 'stories/S2-two/index.md';

/**
 * The four files of a story in `dir` that passes every check: its document
 * titled `title`, a draft `state.json`, a category, and a `created` entry.
 * @param {string} dir  backlog-relative
 * @param {string} title
 */
const storyFiles = (dir, title) => ({
  [`${dir}/index.md`]: doc(title),
  [`${dir}/state.json`]: '{ "status": "draft", "run": "idle" }\n',
  [`${dir}/attributes.json`]: '{ "category": "feature" }\n',
  [`${dir}/log.jsonl`]: '{"at":"2026-11-14T13:08:57Z","event":"created","by":"operator"}\n',
});

/** The home of each backlog that `backlog` built, by its files: each call works on a copy. */
const BUILT = new Map();

/**
 * A backlog git repo with the type story, the items S-1 and S-2, and `files`,
 * all committed. Each set of files is built once; each call gets a copy of its own.
 * @param {Record<string, string|null>} [files]  path under the backlog → text; null leaves the file out
 */
function backlog(files = {}) {
  const all = {
    'backlog.yaml': 'color_scheme: mocha\nlanguage: en\nrepos: {}\nid_prefixes:\n  S: story\n  T: task\n',
    'config/items/story.yaml': STORY,
    'config/items/task.yaml': `dir: tasks\n${itemStatusLines('task')}`,
    '.gitignore': '.bl/\n',
    ...storyFiles('stories/S1-one', 'One'),
    ...storyFiles('stories/S2-two', 'Two'),
    'notes.md': 'notes\n',
    ...files,
  };
  const key = JSON.stringify(all);
  if (!BUILT.has(key)) {
    const dirs = fixture(
      Object.fromEntries(
        Object.entries(all)
          .filter(([, text]) => text !== null)
          .map(([path, text]) => [`backlog/${path}`, text]),
      ),
    );
    initRepo(dirs.backlogDir);
    git(dirs.backlogDir, 'add', '.');
    git(dirs.backlogDir, 'commit', '-q', '-m', 'init');
    BUILT.set(key, dirs.home);
  }
  const home = mkTempDir('bl-write-');
  cpSync(BUILT.get(key), home, { recursive: true, verbatimSymlinks: true });
  return storeContext({ home, backlogDir: join(home, 'backlog'), operatorDir: join(home, '.config', 'bl') });
}

const read = (ctx, path) => readFileSync(join(ctx.backlogDir, path), 'utf8');
const head = (ctx) => git(ctx.backlogDir, 'rev-parse', 'HEAD');
const changedIn = (ctx, rev) => git(ctx.backlogDir, 'show', '--name-only', '--format=', rev).split('\n');

/** The repo's `git status --porcelain` lines, sorted (the branch line keeps the trim off the first). */
const status = (ctx) =>
  git(ctx.backlogDir, 'status', '--porcelain', '--branch')
    .split('\n')
    .filter((line) => line && !line.startsWith('##'))
    .sort();

/** Make every commit in the backlog fail: another git process holds the lock of `main`. */
function failCommits(ctx) {
  writeFileSync(join(ctx.backlogDir, '.git', 'refs', 'heads', 'main.lock'), '');
}

test("a section write commits only the item's index.md, with the caller's message, then its trailers, then Bl-Item", async () => {
  const ctx = backlog();
  writeFileSync(join(ctx.backlogDir, 'notes.md'), 'an uncommitted edit\n');
  writeFileSync(join(ctx.backlogDir, 'loose.md'), 'untracked\n');
  const result = await storeWrite(ctx, { message: 'chore: summary', trailers: ['Bl-Flow: story'] }, (w) => {
    w.set('s1', 'Summary', 'Second.');
    w.check('S-1', 'Acceptance Criteria', 2);
    return 'done';
  });
  assert.equal(result, 'done');
  assert.deepEqual(changedIn(ctx, 'HEAD'), [S1]);
  assert.equal(git(ctx.backlogDir, 'rev-list', '--count', 'HEAD'), '2');
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%B'), 'chore: summary\n\nBl-Flow: story\nBl-Item: S-1');
  assert.equal(
    read(ctx, S1),
    '# One\n\n## Summary\n\nSecond.\n\n## Acceptance Criteria\n\n- [ ] a\n- [x] b\n\n## Notes\n\nNone.\n',
  );
  assert.deepEqual(status(ctx), [' M notes.md', '?? loose.md']);
});

test('w.checkboxText sets the text of the 2nd checkbox, and w.check of the same write ticks it', async () => {
  const ctx = backlog();
  await storeWrite(ctx, { message: 'chore: triage' }, (w) => {
    w.checkboxText('S-1', 'Acceptance Criteria', 2, '~~b~~ dropped: too small');
    w.check('S-1', 'Acceptance Criteria', 2);
  });
  assert.deepEqual(changedIn(ctx, 'HEAD'), [S1]);
  assert.equal(read(ctx, S1), doc('One').replace('- [ ] b', '- [x] ~~b~~ dropped: too small'));
});

test('a staged view reads what its operations stage, and every other file as the backlog holds it; it writes nothing', () => {
  const ctx = backlog();
  const before = head(ctx);
  const view = stagedView(ctx, (w) => {
    w.set('S-1', 'Summary', 'Staged.');
    w.check('S-1', 'Acceptance Criteria', 1);
  });
  assert.equal(
    backlogText(view, S1),
    '# One\n\n## Summary\n\nStaged.\n\n## Acceptance Criteria\n\n- [x] a\n- [ ] b\n\n## Notes\n\nNone.\n',
  );
  assert.equal(backlogText(view, S2), read(ctx, S2));
  assert.equal(backlogText(ctx, S1), doc('One'));
  assert.equal(read(ctx, S1), doc('One'));
  assert.equal(head(ctx), before);
  assert.deepEqual(status(ctx), []);
});

test('a store write on a read view fails with ECHANGED and the paths before its callback runs when a noted file changed, and commits nothing', async () => {
  const ctx = backlog();
  const view = readView(ctx);
  backlogText(view, S2);
  backlogText(view, 'notes.md');
  await storeWrite(ctx, { message: 'other writer' }, (w) => w.set('S-2', 'Notes', 'Other.'));
  const before = head(ctx);
  let ran = false;
  await assert.rejects(
    storeWrite(view, { message: 'box' }, (w) => {
      ran = true;
      w.set('S-1', 'Summary', 'Second.');
    }),
    (error) => {
      assert.equal(error.code, 'ECHANGED');
      assert.deepEqual(error.paths, [S2]);
      assert.match(error.message, /stories\/S2-two\/index\.md changed while bl ran; run it again/);
      return true;
    },
  );
  assert.equal(ran, false);
  assert.equal(head(ctx), before);
  assert.deepEqual(status(ctx), []);
});

test('a store write on a read view whose notes hold commits, and its callback gets a context with no notes and no staged texts', async () => {
  const ctx = backlog();
  const view = stagedView(readView(ctx), (w) => w.set('S-1', 'Summary', 'Staged.'));
  backlogText(view, S2);
  await storeWrite(view, { message: 'box' }, (w, locked) => {
    assert.equal(locked.reads, undefined);
    assert.equal(locked.staged, undefined);
    w.set('S-1', 'Summary', 'Staged.');
  });
  assert.deepEqual(changedIn(ctx, 'HEAD'), [S1]);
  assert.equal(read(ctx, S1), doc('One').replace('First.', 'Staged.'));
});

test('a staged view of a read view notes the base of each file that it stages', async () => {
  const ctx = backlog();
  const view = stagedView(readView(ctx), (w) => w.set('S-1', 'Summary', 'Staged.'));
  assert.deepEqual(view.reads?.get(S1), { size: Buffer.byteLength(doc('One')), hash: digest(doc('One')) });
  // Another writer changes the staged file: the store write that gets the view refuses it.
  await storeWrite(ctx, { message: 'other writer' }, (w) => w.set('S-1', 'Notes', 'Other.'));
  await assert.rejects(
    storeWrite(view, { message: 'box' }, (w) => w.set('S-1', 'Summary', 'Staged.')),
    { code: 'ECHANGED', paths: [S1] },
  );
});

test('a file that another writer changes before the follow keeps its text and is held: the write warns and gives its result, and a later write of the file fails until it holds what HEAD holds', async () => {
  const ctx = backlog();
  const byHand = doc('One').replace('First.', 'By hand.');
  const saved = join(mkdtempSync(join(tmpdir(), 'bl-saved-')), 'index.md');
  writeFileSync(saved, byHand);
  // The other writer saves the file after bl read it, as main moves.
  const bin = gitBefore('update-ref', `cp ${JSON.stringify(saved)} ${JSON.stringify(join(ctx.backlogDir, S1))}`);
  const { value, chunks } = await stderrOfAsync(() =>
    withEnv({ PATH: `${bin}:${process.env.PATH}` }, () =>
      storeWrite(ctx, { message: 'm' }, (w) => {
        w.set('S-1', 'Summary', 'Second.');
        w.set('S-2', 'Summary', 'Second.');
        return 'done';
      }),
    ),
  );
  assert.equal(value, 'done');
  const commit = head(ctx);
  assert.equal(read(ctx, S1), byHand, "the other writer's text stays");
  assert.match(git(ctx.backlogDir, 'show', `HEAD:${S1}`), /Second\./);
  assert.match(read(ctx, S2), /Second\./);
  const warning = chunks.join('');
  assert.ok(warning.includes(S1) && warning.includes(commit), warning);
  const later = (/** @type {any} */ w) => w.set('S-1', 'Notes', 'Later.');
  await assert.rejects(storeWrite(ctx, { message: 'later' }, later), (error) => {
    for (const part of [S1, `checkout HEAD -- ':(literal)${S1}'`, 'bl sync --commit'])
      assert.ok(error.message.includes(part), part);
    return true;
  });
  assert.equal(head(ctx), commit);
  git(ctx.backlogDir, 'checkout', 'HEAD', '--', S1);
  await storeWrite(ctx, { message: 'later' }, later);
  assert.match(read(ctx, S1), /Second\.[^]*Later\./);
  assert.equal(existsSync(join(ctx.backlogDir, JOURNAL)), false);
});

test('a file whose bytes are not valid UTF-8 follows the commit of a store write, unless a hand save changes its bytes', async (t) => {
  /** A backlog whose S-1 document ends with the byte 0xE9, which is not UTF-8. */
  const invalid = () => {
    const ctx = backlog();
    writeFileSync(join(ctx.backlogDir, S1), Buffer.concat([Buffer.from(doc('One')), Buffer.from([0xe9, 0x0a])]));
    git(ctx.backlogDir, 'commit', '-q', '-am', 'invalid byte');
    return ctx;
  };
  await t.test('no other writer: the file follows, and nothing is held', async () => {
    const ctx = invalid();
    await storeWrite(ctx, { message: 'm' }, (w) => w.set('S-1', 'Summary', 'Second.'));
    assert.match(read(ctx, S1), /Second\./);
    assert.deepEqual(status(ctx), []);
    assert.equal(existsSync(join(ctx.backlogDir, JOURNAL)), false);
  });
  await t.test(
    'a hand save of 0xFE, which decodes to the same text, after the read: the file keeps it, and is held',
    async () => {
      const ctx = invalid();
      const file = join(ctx.backlogDir, S1);
      const saved = Buffer.from(readFileSync(file).map((byte) => (byte === 0xe9 ? 0xfe : byte)));
      await stderrOfAsync(() =>
        storeWrite(ctx, { message: 'm' }, (w) => {
          w.set('S-1', 'Summary', 'Second.');
          writeFileSync(file, saved);
        }),
      );
      assert.ok(readFileSync(file).equals(saved));
      assert.deepEqual(Object.keys(readJournal(ctx.backlogDir).held), [S1]);
    },
  );
});

test('the Bl-Item trailers name each changed item once, in id order', async () => {
  const ctx = backlog(storyFiles('stories/S10-ten', 'Ten'));
  await storeWrite(ctx, { message: 'm' }, (w) => {
    w.append('S-10', 'Notes', 'a');
    w.append('S-2', 'Notes', 'b');
    w.append('S-2', 'Notes', 'c');
    w.reset('S-1', 'Notes');
  });
  assert.deepEqual(changedIn(ctx, 'HEAD'), ['stories/S10-ten/index.md', S2]);
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%B'), 'm\n\nBl-Item: S-2\nBl-Item: S-10');
  assert.match(read(ctx, S2), /## Notes\n\nb\nc\n$/);
});

test('inside the recorder, the git lines of the commit name the items the write commits', async () => {
  const ctx = backlog();
  const { lines } = await recording(() =>
    storeWrite(ctx, { message: 'm' }, (w) => {
      w.append('S-2', 'Notes', 'b');
      w.append('S-1', 'Notes', 'a');
    }),
  );
  const forms = lines.map(({ argv, items }) => ({ command: argv.slice(1, 2), items }));
  assert.deepEqual(forms, [
    { command: ['read-tree'], items: ['S-1', 'S-2'] },
    { command: ['update-index'], items: ['S-1', 'S-2'] },
    { command: ['update-ref'], items: ['S-1', 'S-2'] },
    { command: ['reset'], items: ['S-1', 'S-2'] },
  ]);
});

test("inside a box, the commit of a store write is bl's bookkeeping, and bl-push records its push with no box and no item", async () => {
  const ctx = backlog();
  withOrigin(ctx.backlogDir);
  const box = { run: '2026-12-16T10:00:00.000Z-1-00', item: 'S-1', box: 'merge_unit/merge' };
  const { records } = await recording(() =>
    inBox(box, () => storeWrite(ctx, { message: 'm' }, (w) => w.set('S-1', 'Summary', 'Second.'))),
  );
  const starts = records.filter(({ kind }) => kind === 'command_start');
  assert.deepEqual(
    starts.map(({ argv }) => /** @type {string[]} */ (argv)[1]),
    ['read-tree', 'update-index', 'update-ref', 'reset'],
  );
  assert.deepEqual(
    starts.filter((r) => 'box' in r || 'run' in r),
    [],
  );
  // bl-push got keep_days from the recorder, and records in the history of the backlog that it pushes.
  await pushedToOrigin(ctx.backlogDir);
  const push = await waitUntil(
    () => commandLines(ctx.backlogDir).find(({ argv }) => argv[1] === 'push'),
    "the end line of bl-push's git push",
  );
  assert.deepEqual(push.bl, ['bl-push', ctx.backlogDir, '14']);
  assert.equal('items' in push, false);
  const pushStarts = readHistory(ctx.backlogDir).filter((r) => 'kind' in r && r.kind === 'command_start');
  assert.deepEqual(
    pushStarts.filter((r) => 'box' in r || 'run' in r),
    [],
  );
});

test('inside a box, the wait of a store write for the backlog lock gives no progress message', async () => {
  const ctx = backlog();
  const box = { run: '2026-12-16T10:00:00.000Z-1-00', item: 'S-1', box: 'merge_unit/merge' };
  const other = holdLock(join(ctx.backlogDir, LOCK_FILE));
  setTimeout(other.release, 100);
  const { chunks, value } = await stderrOfAsync(() =>
    recording(() => inBox(box, () => storeWrite(ctx, { message: 'm' }, (w) => w.set('S-1', 'Summary', 'Second.')))),
  );
  assert.match(chunks.join(''), /Waiting for lock/, 'the write waited for the lock');
  assert.deepEqual(
    value.records.filter(({ kind }) => kind === 'message'),
    [],
  );
});

test('a store write returns before its push ends, prints nothing, and bl-push then pushes its commit', async () => {
  const ctx = backlog();
  const { origin } = withOrigin(ctx.backlogDir);
  const before = head(ctx);
  const hold = holdPushes(origin);
  const { chunks } = await stderrOfAsync(() =>
    storeWrite(ctx, { message: 'm' }, (w) => w.set('S-1', 'Summary', 'Second.')),
  );
  assert.equal(hold.timedOut(), false, 'the write did not wait for its push');
  assert.deepEqual(changedIn(ctx, 'HEAD'), [S1]);
  assert.deepEqual(chunks, []);
  assert.equal(git(origin, 'rev-parse', 'main'), before, 'the push has not ended');
  hold.release();
  assert.equal(await pushedToOrigin(ctx.backlogDir), head(ctx));
});

test('when the push of a store write fails, the write prints nothing and the commit stays; pushIfAhead prints one warning', async () => {
  const ctx = backlog();
  const { origin } = withOrigin(ctx.backlogDir);
  writeFileSync(join(origin, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const before = head(ctx);
  const { value, chunks } = await stderrOfAsync(() =>
    storeWrite(ctx, { message: 'm' }, (w) => {
      w.set('S-1', 'Summary', 'Second.');
      return 'done';
    }),
  );
  assert.equal(value, 'done');
  assert.deepEqual(chunks, []);
  assert.equal(git(ctx.backlogDir, 'rev-parse', 'HEAD~1'), before);
  assert.deepEqual(changedIn(ctx, 'HEAD'), [S1]);
  // The write's bl-push and this push run in either order: the second one waits for the push lock.
  const pushed = await stderrOfAsync(() => pushIfAhead(ctx.backlogDir));
  assert.equal(pushed.value?.pushed, false);
  assert.equal(git(origin, 'rev-parse', 'main'), before);
  const warnings = pushed.chunks
    .join('')
    .split('\n')
    .filter((l) => /not pushed/.test(l));
  assert.equal(warnings.length, 1, pushed.chunks.join(''));
  assert.match(warnings[0], /^warning: backlog commit not pushed \(.*\[remote rejected\].*\); .*push it now: git -C /);
});

test('a store write in a backlog with no origin remote, and one that makes no commit, start no bl-push', async () => {
  // A git first on PATH logs the PID of its parent: a git that bl-push runs has a parent other than this process.
  const bin = mkdtempSync(join(tmpdir(), 'bl-git-parent-'));
  const log = join(bin, 'parents');
  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh\necho "$PPID" >> ${JSON.stringify(log)}\nexec ${JSON.stringify(REAL_GIT)} "$@"\n`,
    { mode: 0o755 },
  );
  const others = () =>
    (existsSync(log) ? readFileSync(log, 'utf8') : '')
      .split('\n')
      .filter((pid) => pid !== '' && pid !== String(process.pid));
  const lone = backlog();
  const ctx = backlog();
  const { origin } = withOrigin(ctx.backlogDir);
  const pushed = head(ctx);
  // A commit of the operator's that is not pushed yet: a push would carry it.
  writeFileSync(join(ctx.backlogDir, 'notes.md'), 'by hand\n');
  git(ctx.backlogDir, 'commit', '-q', '-am', 'by hand');
  await withEnv({ PATH: `${bin}:${process.env.PATH}` }, async () => {
    const { chunks } = await stderrOfAsync(() =>
      storeWrite(lone, { message: 'm' }, (w) => w.set('S-1', 'Summary', 'Second.')),
    );
    assert.deepEqual(chunks, []);
    await storeWrite(ctx, { message: 'm' }, () => {});
    await storeWrite(ctx, { message: 'm' }, (w) => w.set('S-1', 'Summary', 'First.'));
    // bl-push starts in about 0.1 s and runs git at once.
    await delay(1000);
    assert.deepEqual(others(), [], 'no bl-push ran git');
    assert.equal(git(origin, 'rev-parse', 'main'), pushed);
    // The check sees a bl-push: a write that commits starts one.
    await storeWrite(ctx, { message: 'm' }, (w) => w.set('S-1', 'Summary', 'Third.'));
    await waitUntil(() => (others().length > 0 ? true : undefined), 'a git of bl-push');
  });
  await pushedToOrigin(ctx.backlogDir);
});

test('while bl-push pushes, the backlog lock and the main sync lock are free', async () => {
  const ctx = backlog();
  const { origin } = withOrigin(ctx.backlogDir);
  await assertPushHoldsNoBacklogLock(ctx.backlogDir, origin, () =>
    storeWrite(ctx, { message: 'm' }, (w) => w.set('S-1', 'Summary', 'Second.')),
  );
});

test('a file with uncommitted edits is committed as the write leaves it, edits included', async () => {
  const ctx = backlog();
  writeFileSync(join(ctx.backlogDir, S1), doc('One').replace('First.', 'Edited.'));
  await storeWrite(ctx, { message: 'm' }, (w) => {
    w.check('S-1', 'Acceptance Criteria', 1);
    w.uncheck('S-1', 'Acceptance Criteria', 2);
  });
  assert.match(git(ctx.backlogDir, 'show', `HEAD:${S1}`), /Edited\.[^]*- \[x\] a\n- \[ \] b/);
  assert.deepEqual(status(ctx), []);
});

test('a write that undoes an uncommitted edit leaves the file as HEAD holds it, with no commit', async () => {
  const ctx = backlog();
  writeFileSync(join(ctx.backlogDir, S1), doc('One').replace('- [ ] a', '- [x] a'));
  const before = head(ctx);
  await storeWrite(ctx, { message: 'm' }, (w) => w.uncheck('S-1', 'Acceptance Criteria', 1));
  assert.equal(read(ctx, S1), doc('One'));
  assert.equal(head(ctx), before);
  assert.deepEqual(status(ctx), []);
});

test('an edit that adds a fault of the document check throws a StoreCheckError that names only that fault, writes no file and makes no commit', async () => {
  const broken = doc('One').replace('## Notes', '## Old\n\nx\n\n## Notes');
  const ctx = backlog({ [S1]: broken });
  const before = head(ctx);
  await assert.rejects(
    storeWrite({ ...ctx, edit: true }, { message: 'm' }, (w) => {
      w.set('S-2', 'Summary', 'Fine.');
      w.set('S-1', 'Summary', 'Changed.\n\n## Extra\n\nx');
    }),
    (error) => {
      assert.ok(error instanceof StoreCheckError);
      assert.deepEqual(error.findings, [{ item: 'S-1', file: 'index.md', rule: 'unknown-section', section: 'Extra' }]);
      assert.match(error.message, /S-1 index\.md: unknown-section \(Extra\)/);
      return true;
    },
  );
  assert.equal(read(ctx, S1), broken);
  assert.equal(read(ctx, S2), doc('Two'));
  assert.equal(head(ctx), before);
  assert.deepEqual(status(ctx), []);
});

test('when main does not move, the write throws, changes no file and leaves no journal entry', async () => {
  /** [name, what makes the move of main fail, the error] */
  const CASES = [
    ['another git process holds the lock of main', (ctx) => failCommits(ctx), /^backlog commit failed: .*main\.lock/s],
    [
      'another process moved main',
      (ctx) =>
        gitBefore(
          'update-ref',
          `${JSON.stringify(REAL_GIT)} -C ${JSON.stringify(ctx.backlogDir)} commit -q --allow-empty -m other`,
        ),
      /main moved while bl committed/,
    ],
  ];
  for (const [name, fail, message] of CASES) {
    const ctx = backlog();
    const edited = doc('Two').replace('First.', 'Uncommitted.');
    writeFileSync(join(ctx.backlogDir, S2), edited);
    const bin = fail(ctx);
    const path = typeof bin === 'string' ? `${bin}:${process.env.PATH}` : process.env.PATH;
    await assert.rejects(
      withEnv({ PATH: path }, () =>
        storeWrite(ctx, { message: 'm' }, (w) => {
          w.set('S-1', 'Summary', 'Changed.');
          w.set('S-2', 'Notes', 'Changed.');
        }),
      ),
      { message },
      name,
    );
    assert.equal(read(ctx, S1), doc('One'), name);
    assert.equal(read(ctx, S2), edited, name);
    assert.deepEqual(status(ctx), [` M ${S2}`], name);
    assert.equal(existsSync(join(ctx.backlogDir, JOURNAL)), false, name);
  }
});

test('a store write of a file whose merge conflict the index holds commits nothing and keeps the conflict', async () => {
  const ctx = backlog();
  const blob = git(ctx.backlogDir, 'hash-object', '-w', S1);
  const stages = [1, 2, 3].map((stage) => `100644 ${blob} ${stage}\t${S1}\n`).join('');
  const staged = spawnSyncFiles(REAL_GIT, ['update-index', '--index-info'], { cwd: ctx.backlogDir, input: stages });
  assert.equal(staged.status, 0, String(staged.stderr));
  const before = git(ctx.backlogDir, 'rev-parse', 'HEAD');
  await assert.rejects(
    storeWrite(ctx, { message: 'm' }, (w) => w.set('S-1', 'Summary', 'Changed.')),
    (e) => e.message.includes(S1) && e.message.includes('merge conflict'),
  );
  assert.equal(git(ctx.backlogDir, 'rev-parse', 'HEAD'), before);
  assert.equal(git(ctx.backlogDir, 'ls-files', '-u').split('\n').length, 3);
});

test(
  'an error after main moved, of the follow or of the journal, throws that main holds the commit and keeps the journal entry; the next take of the backlog lock finishes the checkout',
  { skip: process.getuid?.() === 0 },
  async () => {
    /** [name, the directory that turns read-only, the git that makes it so or undefined for now] */
    const CASES = [
      ['the follow cannot write a file', (ctx) => join(ctx.backlogDir, 'stories', 'S2-two'), () => undefined],
      [
        'the journal cannot drop the entry',
        (ctx) => join(ctx.backlogDir, '.bl'),
        (dir) => gitBefore('reset', `chmod 555 ${JSON.stringify(dir)}`),
      ],
    ];
    for (const [name, dirOf, gitOf] of CASES) {
      const ctx = backlog();
      const dir = dirOf(ctx);
      const bin = gitOf(dir);
      if (bin === undefined) chmodSync(dir, 0o555);
      const path = bin === undefined ? process.env.PATH : `${bin}:${process.env.PATH}`;
      let error;
      try {
        error = await withEnv({ PATH: path }, () =>
          storeWrite(ctx, { message: 'm' }, (w) => {
            w.set('S-1', 'Summary', 'Changed.');
            w.set('S-2', 'Summary', 'Changed.');
          }),
        ).then(
          () => assert.fail(`${name}: the store write did not fail`),
          (e) => e,
        );
      } finally {
        chmodSync(dir, 0o755);
      }
      const commit = head(ctx);
      assert.match(error.message, /the next bl command finishes the checkout/, name);
      assert.ok(error.message.includes(`main holds commit ${commit}`), `${name}: ${error.message}`);
      assert.deepEqual(
        readJournal(ctx.backlogDir).entries.map((entry) => entry.commit),
        [commit],
        name,
      );
      await underBacklogLock(ctx.backlogDir, () => {});
      assert.match(read(ctx, S1), /Changed\./, name);
      assert.match(read(ctx, S2), /Changed\./, name);
      assert.deepEqual(status(ctx), [], name);
      assert.equal(existsSync(join(ctx.backlogDir, JOURNAL)), false, name);
    }
  },
);

test('an fn that stages nothing, or only what the files hold, writes and commits nothing', async () => {
  const ctx = backlog();
  const before = head(ctx);
  assert.equal(await storeWrite(ctx, { message: 'm' }, () => 7), 7);
  await storeWrite(ctx, { message: 'm' }, (w) => w.set('S-1', 'Summary', 'First.'));
  assert.equal(head(ctx), before);
  assert.deepEqual(status(ctx), []);
});

test('an error in fn, such as an unknown item or section, ends the write before any file is written', async () => {
  const ctx = backlog();
  await assert.rejects(
    storeWrite(ctx, { message: 'm' }, (w) => {
      w.set('S-1', 'Summary', 'Changed.');
      w.set('S-3', 'Summary', 'x');
    }),
    { message: /no item S-3 in the backlog/ },
  );
  await assert.rejects(
    storeWrite(ctx, { message: 'm' }, (w) => w.set('S-1', 'Deferred', 'x')),
    { message: /unknown section "Deferred"/ },
  );
  assert.equal(read(ctx, S1), doc('One'));
  assert.deepEqual(status(ctx), []);
});

test('w.state and w.attributes that pass their checks commit the files, as two-space JSON', async () => {
  const ctx = backlog({ 'stories/S1-one/state.json': '{ "status": "draft", "run": "idle" }\n' });
  await storeWrite(ctx, { message: 'm' }, (w) => {
    w.state('S-1', { status: 'in_review', run: 'active: review', counters: { rounds: { value: 1, threshold: 3 } } });
    w.attributes('S-1', { category: 'bug' });
    w.attributes('S-2', { category: 'chore' });
  });
  assert.deepEqual(changedIn(ctx, 'HEAD').sort(), [
    'stories/S1-one/attributes.json',
    'stories/S1-one/state.json',
    'stories/S2-two/attributes.json',
  ]);
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%B'), 'm\n\nBl-Item: S-1\nBl-Item: S-2');
  assert.deepEqual(JSON.parse(read(ctx, 'stories/S1-one/state.json')), {
    status: 'in_review',
    run: 'active: review',
    counters: { rounds: { value: 1, threshold: 3 } },
  });
  assert.equal(read(ctx, 'stories/S1-one/attributes.json'), '{\n  "category": "bug"\n}\n');
  assert.deepEqual(status(ctx), []);
});

test('a w.state or w.attributes that fails its check changes no file and makes no commit', async () => {
  const state = '{ "status": "draft", "run": "idle" }\n';
  const ctx = backlog({ 'stories/S1-one/state.json': state });
  const before = head(ctx);
  await assert.rejects(
    storeWrite(ctx, { message: 'm' }, (w) => {
      w.set('S-1', 'Summary', 'Changed.');
      w.state('S-1', { status: 'in_review', run: 'interrupted: review' });
      w.attributes('S-2', { category: 'fix', owner: 'alice' });
    }),
    (error) => {
      assert.ok(error instanceof StoreCheckError);
      assert.deepEqual(
        error.findings.map(({ item, file, rule, path }) => [item, file, rule, path]),
        [
          ['S-1', 'state.json', 'pattern', '/run'],
          ['S-2', 'attributes.json', 'additionalProperties', '/owner'],
          ['S-2', 'attributes.json', 'enum', '/category'],
        ],
      );
      assert.match(error.message, /S-1 state\.json: pattern at \/run: must match pattern/);
      return true;
    },
  );
  assert.equal(read(ctx, S1), doc('One'));
  assert.equal(read(ctx, 'stories/S1-one/state.json'), state);
  assert.equal(head(ctx), before);
  assert.deepEqual(status(ctx), []);
});

test("a w.state whose status is not one of the type's statuses is a status finding, and changes no file", async () => {
  const state = '{ "status": "draft", "run": "idle" }\n';
  const ctx = backlog({ 'stories/S1-one/state.json': state });
  const before = head(ctx);
  await assert.rejects(
    storeWrite(ctx, { message: 'm' }, (w) => w.state('S-1', { status: 'finished', run: 'idle' })),
    (error) => {
      assert.ok(error instanceof StoreCheckError);
      assert.deepEqual(error.findings, [
        {
          item: 'S-1',
          file: 'state.json',
          rule: 'status',
          path: '/status',
          message: "'finished' is not a status of the item type 'story'",
        },
      ]);
      return true;
    },
  );
  assert.equal(read(ctx, 'stories/S1-one/state.json'), state);
  assert.equal(head(ctx), before);
  assert.deepEqual(status(ctx), []);
});

test("a section write checks the item's JSON files as they are: one that is not JSON fails it", async () => {
  const ctx = backlog({ 'stories/S1-one/attributes.json': '{ "category": \n' });
  await assert.rejects(
    storeWrite(ctx, { message: 'm' }, (w) => w.set('S-1', 'Summary', 'Changed.')),
    (error) => {
      assert.ok(error instanceof StoreCheckError);
      assert.deepEqual(
        error.findings.map(({ item, file, rule, path }) => [item, file, rule, path]),
        [['S-1', 'attributes.json', 'json', '']],
      );
      return true;
    },
  );
  assert.equal(read(ctx, S1), doc('One'));
});

const DRAFT = { status: 'draft', run: 'idle' };
const AT = '2026-11-14T13:08:57Z';
const CREATED = { at: AT, event: 'created', by: 'operator' };
const START = { at: AT, event: 'flow_start', entry: 'refine', status: 'draft', by: 'operator' };
const USAGE = { at: AT, step: 'implement', agent: 'headless', input: 1, output: 2, cache_creation: 3, cache_read: 4 };
const line = (entry) => `${JSON.stringify(entry)}\n`;

/** The item, file, line, rule and path of each finding of a StoreCheckError. */
const findingsOf = (error) => {
  assert.ok(error instanceof StoreCheckError);
  return error.findings.map(({ item, file, line, rule, path }) => [item, file, line, rule, path]);
};

test('an attribute schema that ajv does not compile fails the write that creates an item with a schema finding, and not an edit of an item that had it', async () => {
  const SCHEMAS = [
    ['{ type: string, format: date }', /unknown format "date"/],
    ['{ type: string, colour: red }', /unknown keyword: "colour"/],
  ];
  for (const [schema, message] of SCHEMAS) {
    const ctx = backlog({ 'config/items/story.yaml': `${STORY}  - name: due\n    schema: ${schema}\n` });
    const before = head(ctx);
    const create = (w) => w.create('story', 'New', { state: DRAFT, attributes: { category: 'bug' }, by: 'operator' });
    await assert.rejects(storeWrite(ctx, { message: 'm' }, create), (error) => {
      assert.deepEqual(findingsOf(error), [['S-3', 'attributes.json', undefined, 'schema', '']]);
      assert.match(error.message, new RegExp(`S-3 attributes\\.json: schema: .*${message.source}`));
      return true;
    });
    assert.equal(head(ctx), before);
    assert.deepEqual(status(ctx), []);
    // S-1 had the fault before the edit, as each item of the type has it.
    const edit = { ...ctx, edit: true };
    await storeWrite(edit, { message: 'm' }, (w) => w.set('S-1', 'Summary', 'Changed.'));
    await storeWrite(edit, { message: 'm' }, (w) => w.attributes('S-1', { category: 'bug', due: '2026-01-01' }));
  }
});

/** S-1's document with a section `Old` that the story type does not define. */
const OLD_SECTION = doc('One').replace('## Notes', '## Old\n\nx\n\n## Notes');
const S1_STATE = 'stories/S1-one/state.json';
const DONE = '{ "status": "done", "run": "idle" }\n';

test('a write that creates an item without a required attribute is refused; an item with a section the type does not define has the finding with nothing before it', async () => {
  const ctx = backlog();
  await assert.rejects(
    storeWrite(ctx, { message: 'm' }, (w) => w.create('story', 'New', { state: DRAFT, by: 'operator' })),
    (error) => {
      assert.deepEqual(findingsOf(error), [['S-3', 'attributes.json', undefined, 'required', '/category']]);
      return true;
    },
  );
  // A created item has no files before the write: its base gives null for each one.
  const item = { id: 'S-1', type: 'story', number: 1, path: 'stories/S1-one' };
  const read = (/** @type {string} */ path) => (path === S1 ? OLD_SECTION : backlogText(ctx, path));
  assert.deepEqual(
    checkItem(
      ctx,
      item,
      read,
      () => null,
      () => true,
    ),
    [{ item: 'S-1', file: 'index.md', rule: 'unknown-section', section: 'Old' }],
  );
});

/** The finding of S-1's section `name`, which the story type does not define. */
const unknownSection = (/** @type {string} */ name) => ({
  item: 'S-1',
  file: 'index.md',
  rule: 'unknown-section',
  section: name,
});

/** S-1's `category` that the story type does not allow, and its finding. */
const FIX = { 'stories/S1-one/attributes.json': '{ "category": "fix" }\n' };
const FIX_FINDING = ['S-1', 'attributes.json', undefined, 'enum', '/category'];

/**
 * Assert that the store write of `fn` on `ctx` is refused with the findings `expected` (`findingsOf`),
 * and makes no commit.
 * @param {any} ctx
 * @param {(w: any) => void} fn
 * @param {unknown[]} expected
 */
async function refusedWith(ctx, fn, expected) {
  const before = head(ctx);
  await assert.rejects(storeWrite(ctx, { message: 'm' }, fn), (error) => {
    assert.deepEqual(findingsOf(error), expected);
    return true;
  });
  assert.equal(head(ctx), before);
}

test('an edit of an open item that had a definition fault passes, and one that adds another names only the new one', async () => {
  const ctx = { ...backlog({ [S1]: OLD_SECTION }), edit: true };
  await storeWrite(ctx, { message: 'm' }, (w) => w.set('S-1', 'Summary', 'Changed.'));
  await assert.rejects(
    storeWrite(ctx, { message: 'm' }, (w) => w.set('S-1', 'Summary', 'Again.\n\n## Extra\n\ny')),
    (error) => {
      assert.deepEqual(error.findings, [unknownSection('Extra')]);
      return true;
    },
  );
});

test('work that changes a file of an open item that differs is refused with every definition fault, also one that the item had', async () => {
  const ctx = backlog({ [S1]: OLD_SECTION, ...FIX });
  const all = [['S-1', 'index.md', undefined, 'unknown-section', undefined], FIX_FINDING];
  await refusedWith(ctx, (w) => w.set('S-1', 'Summary', 'Changed.'), all);
  await refusedWith(ctx, (w) => w.usage('S-1', USAGE), all);
});

test('a write that closes an open item that differs is refused, also an edit; an edit check of it gives every definition fault', async () => {
  const ctx = backlog({ [S1]: OLD_SECTION, ...FIX });
  const all = [['S-1', 'index.md', undefined, 'unknown-section', undefined], FIX_FINDING];
  for (const edit of [false, true]) {
    await refusedWith({ ...ctx, edit }, (w) => w.state('S-1', { status: 'done', run: 'idle' }), all);
  }
  // The open item before the change, the closed one after it, as `bl sync --commit` checks a hand edit of state.json.
  const item = { id: 'S-1', type: 'story', number: 1, path: 'stories/S1-one' };
  const read = (/** @type {string} */ path) => (path === S1_STATE ? DONE : backlogText(ctx, path));
  const base = (/** @type {string} */ path) => backlogText(ctx, path);
  assert.deepEqual(
    checkItem({ ...ctx, edit: true }, item, read, base, () => true).map(({ rule }) => rule),
    ['unknown-section', 'enum'],
  );
});

test('a write to an item that stays closed gets no definition finding, also work that adds one; a reopen of it is refused until it is fixed', async () => {
  const ctx = backlog({ [S1]: OLD_SECTION, ...FIX, [S1_STATE]: DONE });
  await storeWrite(ctx, { message: 'm' }, (w) => w.set('S-1', 'Summary', 'Closed.\n\n## Extra\n\ny'));
  await storeWrite(ctx, { message: 'm' }, (w) => w.usage('S-1', USAGE));
  const all = [
    ['S-1', 'index.md', undefined, 'unknown-section', undefined],
    ['S-1', 'index.md', undefined, 'unknown-section', undefined],
    FIX_FINDING,
  ];
  for (const edit of [false, true]) await refusedWith({ ...ctx, edit }, (w) => w.state('S-1', DRAFT), all);
  // Fixed while closed, it reopens.
  writeFileSync(join(ctx.backlogDir, S1), doc('One'));
  await storeWrite(ctx, { message: 'm' }, (w) => {
    w.attributes('S-1', { category: 'bug' });
    w.state('S-1', DRAFT);
  });
  assert.deepEqual(JSON.parse(read(ctx, S1_STATE)), DRAFT);
});

test('a fault of a rule that is not a definition rule refuses a write to an item that had it, open or closed', async () => {
  for (const state of [null, DONE]) {
    const files = state === null ? {} : { [S1_STATE]: state };
    const CASES = [
      [{ 'stories/S1-one/log.jsonl': null }, ['S-1', 'log.jsonl', undefined, 'missing-file', undefined]],
      [{ [S1_STATE]: '{ "status": "done", "run": "later" }\n' }, ['S-1', 'state.json', undefined, 'pattern', '/run']],
    ];
    for (const [broken, expected] of CASES) {
      const ctx = backlog({ ...files, ...broken });
      await assert.rejects(
        storeWrite(ctx, { message: 'm' }, (w) => w.set('S-1', 'Summary', 'Changed.')),
        (error) => {
          assert.deepEqual(findingsOf(error), [expected]);
          return true;
        },
      );
    }
  }
});

/** A finding of `findings.json` with id `id`. */
const finding = (id, state = 'open') => ({ id, round: 1, category: 'Nit', text: `text ${id}`, file: 'a.js', state });
const FINDINGS = 'stories/S1-one/findings.json';
const CHANGE = 'stories/S1-one/change.md';

test("w.findings gives edit [] with no file, and two calls of one write see each other's change", async () => {
  const ctx = backlog();
  /** @type {unknown[]} */
  const seen = [];
  await storeWrite(ctx, { message: 'm' }, (w) => {
    w.findings('S-1', (findings) => {
      seen.push(findings);
      return [...findings, finding('R1-1')];
    });
    w.findings('s1', (findings) => {
      seen.push(findings);
      return [...findings.map((f) => ({ ...f, state: 'fixed' })), finding('R1-2')];
    });
  });
  assert.deepEqual(seen, [[], [finding('R1-1')]]);
  assert.deepEqual(changedIn(ctx, 'HEAD'), [FINDINGS]);
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%B'), 'm\n\nBl-Item: S-1');
  assert.equal(read(ctx, FINDINGS), `${JSON.stringify([finding('R1-1', 'fixed'), finding('R1-2')], null, 2)}\n`);
  await storeWrite(ctx, { message: 'm' }, (w) => {
    w.findings('S-1', (findings) => {
      seen.push(findings);
      return findings.slice(1);
    });
  });
  assert.deepEqual(seen.at(-1), [finding('R1-1', 'fixed'), finding('R1-2')]);
  assert.deepEqual(JSON.parse(read(ctx, FINDINGS)), [finding('R1-2')]);
  assert.deepEqual(status(ctx), []);
});

test('a write that leaves findings.json invalid throws a StoreCheckError for findings.json and writes no file', async () => {
  const ctx = backlog();
  const before = head(ctx);
  await assert.rejects(
    storeWrite(ctx, { message: 'm' }, (w) => {
      w.change('S-1', '## Round 1');
      w.findings('S-1', () => [finding('R1-1'), { ...finding('R0-2'), state: '' }]);
    }),
    (error) => {
      assert.deepEqual(findingsOf(error), [
        ['S-1', 'findings.json', undefined, 'pattern', '/1/id'],
        ['S-1', 'findings.json', undefined, 'minLength', '/1/state'],
      ]);
      return true;
    },
  );
  assert.equal(existsSync(join(ctx.backlogDir, FINDINGS)), false);
  assert.equal(existsSync(join(ctx.backlogDir, CHANGE)), false);
  assert.equal(head(ctx), before);
  assert.deepEqual(status(ctx), []);
});

test('a write that leaves findings.json with a repeated id, or an id of another round, throws a StoreCheckError and writes no file', async () => {
  for (const [findings, path] of [
    [[finding('R1-1'), finding('R1-1')], '/1/id'],
    [[finding('R1-1'), { ...finding('R1-2'), round: 2 }], '/1/id'],
  ]) {
    const ctx = backlog();
    const before = head(ctx);
    await assert.rejects(
      storeWrite(ctx, { message: 'm' }, (w) => w.findings('S-1', () => findings)),
      (error) => {
        assert.deepEqual(findingsOf(error), [['S-1', 'findings.json', undefined, 'findings', path]]);
        return true;
      },
    );
    assert.equal(head(ctx), before);
    assert.equal(existsSync(join(ctx.backlogDir, FINDINGS)), false);
  }
});

test("a section write checks the item's findings.json as it is: one that fails its schema, or is not JSON, fails it", async () => {
  const ctx = backlog({ 'stories/S1-one/findings.json': '[{ "id": "R1-1" }]\n' });
  await assert.rejects(
    storeWrite(ctx, { message: 'm' }, (w) => w.set('S-1', 'Summary', 'Changed.')),
    (error) => {
      assert.deepEqual(
        findingsOf(error).map(([item, file, , rule]) => [item, file, rule]),
        Array(5).fill(['S-1', 'findings.json', 'required']),
      );
      return true;
    },
  );
  assert.equal(read(ctx, S1), doc('One'));
  const broken = backlog({ 'stories/S1-one/findings.json': '[\n' });
  await assert.rejects(
    storeWrite(broken, { message: 'm' }, (w) => w.findings('S-1', (findings) => findings)),
    { message: /^stories\/S1-one\/findings\.json: json: / },
  );
});

test('w.change makes change.md, then adds each block after a blank line and keeps every earlier byte', async () => {
  const ctx = backlog();
  await storeWrite(ctx, { message: 'm' }, (w) => {
    w.change('S-1', '## Round 1: deliver/self_review\n\n### Nit\n\n- R1-1 `a.js`: text R1-1.\n');
    w.change('S-1', '## deliver/fix: answers\n\n- R1-1 → fixed: done.');
  });
  assert.equal(
    read(ctx, CHANGE),
    '## Round 1: deliver/self_review\n\n### Nit\n\n- R1-1 `a.js`: text R1-1.\n\n## deliver/fix: answers\n\n- R1-1 → fixed: done.\n',
  );
  assert.deepEqual(changedIn(ctx, 'HEAD'), [CHANGE]);
  for (const earlier of ['# Change\n\nNo newline at the end', '# Change\n\nTwo newlines.\n\n']) {
    const other = backlog({ 'stories/S1-one/change.md': earlier });
    await storeWrite(other, { message: 'm' }, (w) => w.change('S-1', '## bl defer\n'));
    const text = read(other, CHANGE);
    assert.ok(text.startsWith(earlier), JSON.stringify(text));
    assert.match(text.slice(earlier.length), /^\n{1,2}## bl defer\n$/);
    assert.match(text, /\n\n## bl defer\n$/);
  }
});

test('w.release commits releases/<name>.json as two-space JSON, a file of no item, with no Bl-Item trailer', async () => {
  const ctx = backlog();
  const manifest = { release: 'F-1', title: 'One', date: '2026-12-05', change: 'f/change.md', repos: { web: 'a' } };
  await storeWrite(ctx, { message: 'm', trailers: ['Bl-Flow: feature'] }, (w) => w.release('F-1', manifest));
  assert.deepEqual(changedIn(ctx, 'HEAD'), ['releases/F-1.json']);
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%B'), 'm\n\nBl-Flow: feature');
  assert.equal(read(ctx, 'releases/F-1.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  // With an item's change in the same write, only that item gets a trailer.
  await storeWrite(ctx, { message: 'n' }, (w) => {
    w.release('F-1', { ...manifest, repos: { web: 'b' } });
    w.set('S-1', 'Summary', 'Second.');
  });
  assert.deepEqual(changedIn(ctx, 'HEAD').sort(), ['releases/F-1.json', S1]);
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%B'), 'n\n\nBl-Item: S-1');
});

test('w.create makes the item directory with its four files in one commit, and gives the id', async () => {
  const ctx = backlog();
  writeFileSync(join(ctx.backlogDir, 'notes.md'), 'an uncommitted edit\n');
  const id = await storeWrite(ctx, { message: 'chore: new' }, (w) =>
    w.create('story', 'A new: story!', { state: DRAFT, attributes: { category: 'bug' }, by: 'operator' }),
  );
  assert.equal(id, 'S-3');
  const dir = 'stories/S3-a-new-story';
  assert.deepEqual(changedIn(ctx, 'HEAD').sort(), [
    `${dir}/attributes.json`,
    `${dir}/index.md`,
    `${dir}/log.jsonl`,
    `${dir}/state.json`,
  ]);
  assert.equal(git(ctx.backlogDir, 'rev-list', '--count', 'HEAD'), '2');
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%B'), 'chore: new\n\nBl-Item: S-3');
  assert.equal(
    read(ctx, `${dir}/index.md`),
    '# A new: story!\n\n## Summary\n\n## Acceptance Criteria\n\n## Notes\n\nNone.\n',
  );
  assert.equal(read(ctx, `${dir}/state.json`), '{\n  "status": "draft",\n  "run": "idle"\n}\n');
  assert.equal(read(ctx, `${dir}/attributes.json`), '{\n  "category": "bug"\n}\n');
  const log = read(ctx, `${dir}/log.jsonl`);
  assert.match(log, /^\{"at":"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ","event":"created","by":"operator"\}\n$/);
  assert.deepEqual(status(ctx), [' M notes.md']);
});

test('a store write on a listing view is an error before fn runs, whether the view has read a directory or not', async () => {
  const ctx = backlog();
  const create = (/** @type {any} */ on, /** @type {string} */ title) =>
    storeWrite(on, { message: 'm' }, (w) =>
      w.create('story', title, { state: DRAFT, attributes: { category: 'bug' }, by: 'operator' }),
    );
  const before = head(ctx);
  const refused = { message: 'a store write cannot run on a listing view' };
  const view = await listingView(ctx);
  await assert.rejects(create(view, 'First'), refused);
  // The view has read `stories`: its next number stays 3 after a write that makes S-3.
  assert.equal(nextNumber(view, 'story'), 3);
  assert.equal(await create(ctx, 'First'), 'S-3');
  assert.equal(nextNumber(view, 'story'), 3);
  await assert.rejects(create(view, 'Second'), refused);
  // A write that creates nothing is refused too, and fn does not run.
  let ran = false;
  await assert.rejects(
    storeWrite(view, { message: 'm' }, () => void (ran = true)),
    refused,
  );
  assert.equal(ran, false);
  assert.equal(git(ctx.backlogDir, 'rev-list', '--count', `${before}..HEAD`), '1');
  assert.deepEqual(status(ctx), []);
  // The context that the view was made from still writes.
  assert.equal(await create(ctx, 'Second'), 'S-4');
});

test('the other operations of a write see the items it created; two creates take the next two numbers', async () => {
  const ctx = backlog();
  const ids = await storeWrite(ctx, { message: 'm' }, (w) => {
    const first = w.create('story', 'First', { state: DRAFT, attributes: { category: 'bug' }, by: 'operator' });
    const second = w.create('story', 'Second', {
      state: DRAFT,
      attributes: { category: 'chore' },
      by: 'operator',
      items: { found_by: first },
    });
    w.set(second, 'Summary', 'Found while doing S-3.');
    const task = w.create('task', 'Do it', { state: DRAFT, by: 'S-4' });
    w.usage(task, USAGE);
    return [first, second, task];
  });
  assert.deepEqual(ids, ['S-3', 'S-4', 'T-1']);
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%B'), 'm\n\nBl-Item: S-3\nBl-Item: S-4\nBl-Item: T-1');
  assert.match(read(ctx, 'stories/S4-second/index.md'), /## Summary\n\nFound while doing S-3\.\n/);
  assert.match(read(ctx, 'stories/S4-second/log.jsonl'), /"items":\{"found_by":"S-3"\}\}\n$/);
  assert.equal(read(ctx, 'tasks/T1-do-it/index.md'), '# Do it\n');
  assert.equal(read(ctx, 'tasks/T1-do-it/attributes.json'), '{}\n');
  assert.equal(read(ctx, 'tasks/T1-do-it/usage.jsonl'), line(USAGE));
  assert.deepEqual(status(ctx), []);
});

test('a w.create whose commit fails leaves no file and no directory behind', async () => {
  const ctx = backlog();
  failCommits(ctx);
  await assert.rejects(
    storeWrite(ctx, { message: 'm' }, (w) => {
      w.create('story', 'Gone', { state: DRAFT, attributes: { category: 'bug' }, by: 'operator' });
      w.create('task', 'Gone too', { state: DRAFT, by: 'operator' });
    }),
    { message: /backlog commit failed/ },
  );
  assert.equal(existsSync(join(ctx.backlogDir, 'stories', 'S3-gone')), false);
  assert.equal(existsSync(join(ctx.backlogDir, 'tasks')), false);
  assert.deepEqual(status(ctx), []);
});

test('a w.create that fails a check, such as a missing required attribute, changes no file', async () => {
  const ctx = backlog();
  await assert.rejects(
    storeWrite(ctx, { message: 'm' }, (w) => w.create('story', 'Bad', { state: { status: 'draft' }, by: 'operator' })),
    (error) => {
      assert.deepEqual(findingsOf(error), [
        ['S-3', 'state.json', undefined, 'required', '/run'],
        ['S-3', 'attributes.json', undefined, 'required', '/category'],
      ]);
      return true;
    },
  );
  assert.equal(existsSync(join(ctx.backlogDir, 'stories', 'S3-bad')), false);
  assert.deepEqual(status(ctx), []);
});

test('create_refuses_empty_multiline_and_overlong_titles', async () => {
  const noTitle = (error) => {
    assert.deepEqual(findingsOf(error), [['S-3', 'index.md', undefined, 'no-title', undefined]]);
    return true;
  };
  const lineBreak = (title) => ({ message: `a title is one line: ${JSON.stringify(title)} holds a line break` });
  const TITLES = [
    ['', noTitle],
    ['   ', noTitle],
    ['\t', noTitle],
    ['#', noTitle],
    ['a\n## Summary\n\nINJECTED', lineBreak('a\n## Summary\n\nINJECTED')],
    ['a\n- [x] boxed', lineBreak('a\n- [x] boxed')],
    ['a\r\nb', lineBreak('a\r\nb')],
    ['a\rb', lineBreak('a\rb')],
    ['\n', lineBreak('\n')],
    ['a'.repeat(253), { message: /^the title "a{253}" makes a directory name of 256 bytes, over 255$/ }],
  ];
  const ctx = backlog();
  const before = head(ctx);
  for (const [title, refused] of TITLES) {
    await assert.rejects(
      storeWrite(ctx, { message: 'm' }, (w) =>
        w.create('story', title, { state: DRAFT, attributes: { category: 'bug' }, by: 'operator' }),
      ),
      refused,
      JSON.stringify(title),
    );
    assert.equal(head(ctx), before, JSON.stringify(title));
    assert.deepEqual(status(ctx), [], JSON.stringify(title));
  }
  const longest = 'a'.repeat(252);
  await storeWrite(ctx, { message: 'm' }, (w) =>
    w.create('story', longest, { state: DRAFT, attributes: { category: 'bug' }, by: 'operator' }),
  );
  assert.equal(read(ctx, `stories/S3-${longest}/index.md`).split('\n')[0], `# ${longest}`);
});

test('w.log and w.state that agree by the status and log rule commit both files', async () => {
  const ctx = backlog({
    'stories/S1-one/state.json': `${JSON.stringify(DRAFT)}\n`,
    'stories/S1-one/log.jsonl': line(CREATED),
  });
  await storeWrite(ctx, { message: 'm' }, (w) => {
    w.state('S-1', { status: 'draft', run: 'active: refine/draft' });
    w.log('S-1', START);
  });
  assert.deepEqual(changedIn(ctx, 'HEAD').sort(), ['stories/S1-one/log.jsonl', 'stories/S1-one/state.json']);
  assert.equal(read(ctx, 'stories/S1-one/log.jsonl'), line(CREATED) + line(START));
});

test('a w.log that breaks the status and log rule changes no file and makes no commit', async () => {
  const ctx = backlog({
    'stories/S1-one/state.json': `${JSON.stringify(DRAFT)}\n`,
    'stories/S1-one/log.jsonl': line(CREATED),
  });
  const before = head(ctx);
  await assert.rejects(
    storeWrite(ctx, { message: 'm' }, (w) => w.log('S-1', START)),
    (error) => {
      assert.deepEqual(findingsOf(error), [['S-1', 'state.json', undefined, 'status-and-log', '/run']]);
      assert.match(
        error.message,
        /S-1 state\.json: status-and-log at \/run: after the newest state entry, a flow_start/,
      );
      return true;
    },
  );
  assert.equal(read(ctx, 'stories/S1-one/log.jsonl'), line(CREATED));
  assert.equal(head(ctx), before);
  assert.deepEqual(status(ctx), []);
});

test('a signature appended after a flow_end leaves the status and log rule on the flow_end', async () => {
  const GATED = { status: 'draft', run: 'gated before: implement' };
  const END = { at: AT, event: 'flow_end', ended: 'gated before: implement', status: 'draft', commits: [] };
  const SIGNATURE = {
    at: AT,
    event: 'signature',
    section: 'Summary',
    principal: 'senior-eng',
    sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    sig: '-----BEGIN SSH SIGNATURE-----\nU1NIU0lHAAAAAQ==\n-----END SSH SIGNATURE-----\n',
  };
  const gated = backlog({
    'stories/S1-one/state.json': `${JSON.stringify(GATED)}\n`,
    'stories/S1-one/log.jsonl': line(CREATED) + line(END),
  });
  await storeWrite(gated, { message: 'm' }, (w) => w.log('S-1', SIGNATURE));
  assert.equal(read(gated, 'stories/S1-one/log.jsonl'), line(CREATED) + line(END) + line(SIGNATURE));

  const idle = backlog({
    'stories/S1-one/state.json': `${JSON.stringify(DRAFT)}\n`,
    'stories/S1-one/log.jsonl': line(CREATED) + line(END),
  });
  const before = head(idle);
  await assert.rejects(
    storeWrite(idle, { message: 'm' }, (w) => w.log('S-1', SIGNATURE)),
    (error) => {
      assert.deepEqual(findingsOf(error), [['S-1', 'state.json', undefined, 'status-and-log', '/run']]);
      assert.match(error.message, /after the newest state entry, a flow_end with ended "gated before: implement"/);
      return true;
    },
  );
  assert.equal(head(idle), before);
});

test('a log line that is not JSON, an entry that fails its schema and an unknown item each name the file and the line', async () => {
  const ctx = backlog({ 'stories/S1-one/log.jsonl': `${line(CREATED)}{ "at": \n` });
  await assert.rejects(
    storeWrite(ctx, { message: 'm' }, (w) => {
      w.log('S-1', { ...CREATED, items: { found_by: 'S-9' } });
      w.log('S-2', { ...CREATED, by: undefined });
      w.usage('S-2', { ...USAGE, input: -5 });
    }),
    (error) => {
      assert.deepEqual(findingsOf(error), [
        ['S-1', 'log.jsonl', 2, 'json', ''],
        ['S-1', 'log.jsonl', 3, 'no-item', '/items/found_by'],
        ['S-2', 'log.jsonl', 2, 'required', '/by'],
        ['S-2', 'usage.jsonl', 1, 'minimum', '/input'],
      ]);
      assert.match(error.message, /S-1 log\.jsonl line 2: json: /);
      assert.match(error.message, /S-1 log\.jsonl line 3: no-item at \/items\/found_by: no item S-9 in the backlog/);
      return true;
    },
  );
  assert.deepEqual(status(ctx), []);
});

test('a write checks the items of only the log lines it appends; checkItem with no base checks every line', async () => {
  const DANGLING = { ...CREATED, items: { found_by: 'S-9' } };
  const ctx = backlog({ 'stories/S1-one/log.jsonl': line(CREATED) + line(DANGLING) });
  await storeWrite(ctx, { message: 'm' }, (w) => {
    w.set('S-1', 'Summary', 'Changed.');
    w.log('S-1', { ...CREATED, items: { found_by: 'S-2' } });
  });
  assert.deepEqual(status(ctx), []);
  const before = head(ctx);
  await assert.rejects(
    storeWrite(ctx, { message: 'm' }, (w) => w.log('S-1', { ...CREATED, items: { blocked_by: 'S-8' } })),
    (error) => {
      assert.deepEqual(findingsOf(error), [['S-1', 'log.jsonl', 4, 'no-item', '/items/blocked_by']]);
      return true;
    },
  );
  assert.equal(head(ctx), before);

  const item = { id: 'S-1', type: 'story', number: 1, path: 'stories/S1-one' };
  const fromDisk = (/** @type {string} */ path) => backlogText(ctx, path);
  const exists = (/** @type {string} */ id) => ['S-1', 'S-2'].includes(id);
  const all = checkItem(ctx, item, fromDisk, () => null, exists);
  assert.deepEqual(
    all.map(({ line, rule, path }) => [line, rule, path]),
    [[2, 'no-item', '/items/found_by']],
  );
  assert.deepEqual(checkItem(ctx, item, fromDisk, fromDisk, exists), []);
});

test('an inserted log line is checked and an old one is not', () => {
  const ctx = backlog({});
  const item = { id: 'S-1', type: 'story', number: 1, path: 'stories/S1-one' };
  const path = `${item.path}/log.jsonl`;
  const named = (/** @type {string} */ id) => line({ ...CREATED, items: { found_by: id } });
  const [ok, old, other] = [line(CREATED), named('S-98'), named('S-97')];
  // Each case: the base, the text now, and the lines whose items are checked (each names no item).
  for (const [what, base, now, checked] of [
    ['no base: every line', null, ok + old, [2]],
    ['appended', ok + old, ok + old + named('S-99'), [3]],
    ['inserted before the end', ok + old, named('S-99') + ok + old, [1]],
    ['replaced', ok + old + other, ok + named('S-99') + other, [2]],
    ['kept lines in another order', ok + old + other, other + ok + old, []],
    ['a kept line and an added copy of it', ok + old, ok + old + old, [3]],
  ]) {
    const read = (/** @type {string} */ p) => (p === path ? now : backlogText(ctx, p));
    const findings = checkItem(
      ctx,
      item,
      read,
      (p) => (p === path ? base : null),
      () => false,
    );
    assert.deepEqual(
      findings.filter(({ file }) => file === 'log.jsonl').map(({ line: at, rule }) => [at, rule]),
      checked.map((at) => [at, 'no-item']),
      what,
    );
  }
});

test('a write that sets a repos attribute with a name backlog.yaml has no repo entry for is refused', async () => {
  const ctx = backlog({
    'backlog.yaml':
      'color_scheme: mocha\nlanguage: en\nrepos: { web: { path: ../web, deployable: false } }\nid_prefixes:\n  S: story\n  T: task\n',
    'config/items/story.yaml': `${STORY}  - name: repos\n    schema: { type: array, items: { type: string } }\n`,
  });
  await storeWrite(ctx, { message: 'm' }, (w) => w.attributes('S-1', { category: 'bug', repos: ['web'] }));
  const before = head(ctx);
  await assert.rejects(
    storeWrite(ctx, { message: 'm' }, (w) => w.attributes('S-1', { category: 'bug', repos: ['web', 'api'] })),
    (error) => {
      assert.deepEqual(findingsOf(error), [['S-1', 'attributes.json', undefined, 'repo', '/repos/1']]);
      assert.match(error.message, /backlog\.yaml has no repo api/);
      return true;
    },
  );
  // Another fault of the file does not hide it.
  await assert.rejects(
    storeWrite(ctx, { message: 'm' }, (w) => w.attributes('S-1', { category: 'nope', repos: ['api'] })),
    (error) => {
      assert.deepEqual(
        findingsOf(error).map(([, , , rule, path]) => [rule, path]),
        [
          ['enum', '/category'],
          ['repo', '/repos/0'],
        ],
      );
      return true;
    },
  );
  assert.equal(head(ctx), before);
});

test('a store write to an item file that links outside the backlog throws and leaves the target as it was', async () => {
  const ctx = backlog({ 'stories/S1-one/state.json': null });
  const outside = join(mkdtempSync(join(tmpdir(), 'bl-outside-')), 'state.json');
  writeFileSync(outside, 'outside\n');
  symlinkSync(outside, join(ctx.backlogDir, 'stories/S1-one/state.json'));
  await assert.rejects(
    storeWrite(ctx, { message: 'm' }, (w) => w.state('S-1', { status: 'draft', run: 'idle' })),
    { message: /stories\/S1-one\/state\.json is not inside the backlog/ },
  );
  assert.equal(readFileSync(outside, 'utf8'), 'outside\n');
});

test('a store write to an item file that links inside the backlog throws and changes no file', async () => {
  const real = 'stories/S1-one/real-state.json';
  const ctx = backlog({ 'stories/S1-one/state.json': null, [real]: '{ "status": "draft", "run": "idle" }\n' });
  symlinkSync('real-state.json', join(ctx.backlogDir, 'stories/S1-one/state.json'));
  git(ctx.backlogDir, 'add', '.');
  git(ctx.backlogDir, 'commit', '-q', '-m', 'link');
  const before = head(ctx);
  await assert.rejects(
    storeWrite(ctx, { message: 'm' }, (w) => w.state('S-1', { status: 'draft', run: 'idle', counters: {} })),
    { message: 'a store write does not write through a link: stories/S1-one/state.json' },
  );
  assert.equal(read(ctx, real), '{ "status": "draft", "run": "idle" }\n');
  assert.equal(head(ctx), before);
  assert.deepEqual(status(ctx), []);
});

test('a file keeps its mode through a store write, and a new file gets the mode of a new file', async () => {
  const modeOf = (ctx, path) => statSync(join(ctx.backlogDir, path)).mode & 0o777;
  const kept = backlog();
  chmodSync(join(kept.backlogDir, S1), 0o600);
  await storeWrite(kept, { message: 'm' }, (w) => w.set('S-1', 'Summary', 'Changed.'));
  assert.match(read(kept, S1), /Changed\./);
  assert.equal(modeOf(kept, S1), 0o600);
  const ctx = backlog();
  writeFileSync(join(ctx.backlogDir, 'new-file'), '');
  await storeWrite(ctx, { message: 'm' }, (w) =>
    w.create('story', 'Three', { state: DRAFT, attributes: { category: 'bug' }, by: 'operator' }),
  );
  assert.equal(modeOf(ctx, 'stories/S3-three/index.md'), modeOf(ctx, 'new-file'));
});

test('a w.create whose next number is above the safe range throws and changes no file', async () => {
  const max = Number.MAX_SAFE_INTEGER;
  const ctx = backlog(storyFiles(`stories/S${max - 1}-last`, 'Last'));
  const create = (w) => w.create('story', 'Over', { state: DRAFT, attributes: { category: 'bug' }, by: 'operator' });
  const over = { message: new RegExp(`no item id can have the number ${max + 1}`) };
  await assert.rejects(
    storeWrite(ctx, { message: 'm' }, (w) => [create(w), create(w)]),
    over,
  );
  assert.deepEqual(status(ctx), []);
  assert.equal(await storeWrite(ctx, { message: 'm' }, create), `S-${max}`);
  await assert.rejects(storeWrite(ctx, { message: 'm' }, create), over);
  assert.deepEqual(status(ctx), []);
});

test('storeWrite_serializes_same_process_callers', async (t) => {
  await t.test('a second write of the process waits for the first, and reads what it left', async () => {
    const ctx = backlog();
    let entered;
    const inFirst = new Promise((resolve) => (entered = resolve));
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    const first = storeWrite(ctx, { message: 'first' }, async (w) => {
      w.set('S-1', 'Summary', 'Alice.');
      entered();
      await gate;
    });
    await inFirst;
    let secondRan = false;
    const second = storeWrite(ctx, { message: 'second' }, (w) => {
      secondRan = true;
      w.append('S-1', 'Summary', 'Bob.');
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(secondRan, false);
    release();
    await Promise.all([first, second]);
    assert.match(read(ctx, S1), /## Summary\n\nAlice\.\nBob\.\n/);
    assert.equal(git(ctx.backlogDir, 'log', '-2', '--format=%s'), 'second\nfirst');
    assert.deepEqual(status(ctx), []);
  });

  await t.test('a write that fails does not stop the next one', async () => {
    const ctx = backlog();
    const bad = storeWrite(ctx, { message: 'm' }, () => {
      throw new Error('bad fn');
    });
    const good = storeWrite(ctx, { message: 'good' }, (w) => w.set('S-1', 'Summary', 'Good.'));
    await assert.rejects(bad, { message: 'bad fn' });
    await good;
    assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%s'), 'good');
  });

  await t.test('a write that starts inside another to the same backlog is an error', async () => {
    const ctx = backlog();
    const before = head(ctx);
    await assert.rejects(
      storeWrite(ctx, { message: 'outer' }, async (w) => {
        w.set('S-1', 'Summary', 'Outer.');
        await storeWrite(ctx, { message: 'inner' }, (inner) => inner.set('S-2', 'Summary', 'Inner.'));
      }),
      { message: /cannot start inside another store write/ },
    );
    assert.equal(head(ctx), before);
    assert.deepEqual(status(ctx), []);
  });
});

// A commit whose outcome bl cannot know fails the write and keeps its journal entry: the next take
// of the backlog lock follows the commit when main holds it, and drops the entry when it does not.
test('store_write_with_unknown_commit_outcome_keeps_its_journal_entry', async (t) => {
  for (const moves of [true, false]) {
    await t.test(moves ? 'update-ref moved main' : 'update-ref did not move main', async () => {
      const ctx = backlog();
      const before = head(ctx);
      await assert.rejects(
        withEnv({ PATH: `${gitUnknownUpdate(moves)}:${process.env.PATH}` }, () =>
          storeWrite(ctx, { message: 'm' }, (w) => w.set('S-1', 'Summary', 'Changed.')),
        ),
        { code: 'EUNCERTAIN', message: /^git update-ref may have moved main to [0-9a-f]{40}/ },
      );
      assert.equal(readJournal(ctx.backlogDir).entries.length, 1);
      assert.equal(read(ctx, S1), doc('One'));
      await underBacklogLock(ctx.backlogDir, () => {});
      assert.equal(git(ctx.backlogDir, 'rev-parse', moves ? 'HEAD~1' : 'HEAD'), before);
      assert.equal(read(ctx, S1).includes('Changed.'), moves);
      assert.deepEqual(status(ctx), []);
      assert.equal(existsSync(join(ctx.backlogDir, JOURNAL)), false);
    });
  }
});

test('a store write runs no commit hook', async () => {
  const ctx = backlog();
  for (const hook of ['pre-commit', 'post-commit']) {
    writeFileSync(join(ctx.backlogDir, '.git', 'hooks', hook), `#!/bin/sh\nprintf 'bad content\\n' > ${S1}\n`, {
      mode: 0o755,
    });
  }
  const before = head(ctx);
  await storeWrite(ctx, { message: 'm' }, (w) => w.set('S-1', 'Summary', 'Changed.'));
  assert.equal(git(ctx.backlogDir, 'rev-parse', 'HEAD~1'), before);
  assert.match(read(ctx, S1), /Changed\./);
  assert.equal(git(ctx.backlogDir, 'show', `HEAD:${S1}`), read(ctx, S1).trimEnd());
  assert.deepEqual(status(ctx), []);
});

test('failed_commit_rollback_cannot_be_pushed', async () => {
  // Under the old commit, the hook changed a written file after the commit, and its lock of `main`
  // stopped the undo: the rejected commit stayed on `main`, and the push published it.
  const ctx = backlog();
  const { origin } = withOrigin(ctx.backlogDir);
  const ran = join(mkdtempSync(join(tmpdir(), 'bl-hook-')), 'ran');
  writeFileSync(
    join(ctx.backlogDir, '.git', 'hooks', 'post-commit'),
    `#!/bin/sh\ntouch ${JSON.stringify(ran)}\nprintf 'hook\\n' >> ${S1}\n: > .git/refs/heads/main.lock\n`,
    { mode: 0o755 },
  );
  const base = head(ctx);
  const failed = await storeWrite(ctx, { message: 'm' }, (w) => w.set('S-1', 'Summary', 'Checked.')).then(
    () => null,
    (/** @type {Error} */ e) => e.message,
  );
  const written = read(ctx, S1);
  await pushIfAhead(ctx.backlogDir);
  assert.equal(existsSync(ran), false, 'the hook did not run');
  assert.equal(failed, null);
  assert.equal(git(origin, 'rev-parse', 'main'), head(ctx));
  const published = git(origin, 'rev-list', `${base}..main`).split('\n');
  assert.equal(published.length, 1);
  for (const commit of published) assert.equal(git(origin, 'show', `${commit}:${S1}`), written.trimEnd(), commit);
  assert.match(written, /Checked\./);
});

/** One store write operation on S-1, with the item file it writes. */
const OPERATIONS = [
  ['set', 'index.md', (w) => w.set('S-1', 'Summary', 'Changed.')],
  ['append', 'index.md', (w) => w.append('S-1', 'Notes', 'More.')],
  ['reset', 'index.md', (w) => w.reset('S-1', 'Summary')],
  ['check', 'index.md', (w) => w.check('S-1', 'Acceptance Criteria', 1)],
  [
    'uncheck',
    'index.md',
    (w) => {
      w.check('S-1', 'Acceptance Criteria', 1);
      w.check('S-1', 'Acceptance Criteria', 2);
      w.uncheck('S-1', 'Acceptance Criteria', 1);
    },
  ],
  ['state', 'state.json', (w) => w.state('S-1', { status: 'draft', run: 'idle', counters: {} })],
  ['attributes', 'attributes.json', (w) => w.attributes('S-1', { category: 'bug' })],
  ['log', 'log.jsonl', (w) => w.log('S-1', CREATED)],
  ['usage', 'usage.jsonl', (w) => w.usage('S-1', USAGE)],
];

test('storeWrite_rejects_missing_required_item_files', async () => {
  for (const missing of ['index.md', 'state.json', 'attributes.json', 'log.jsonl']) {
    const ctx = backlog({ [`stories/S1-one/${missing}`]: null });
    const before = head(ctx);
    for (const [name, , operation] of OPERATIONS.filter(([, file]) => file !== missing)) {
      await assert.rejects(
        storeWrite(ctx, { message: 'm' }, operation),
        (error) => {
          assert.deepEqual(findingsOf(error), [['S-1', missing, undefined, 'missing-file', undefined]], name);
          assert.ok(error.message.includes(`S-1 ${missing}: missing-file`), error.message);
          return true;
        },
        `${name} with no ${missing}`,
      );
    }
    assert.equal(existsSync(join(ctx.backlogDir, 'stories/S1-one', missing)), false);
    assert.equal(head(ctx), before);
    assert.deepEqual(status(ctx), []);
  }
});

// ---------------------------------------------------------------------------
// the task-list check
// ---------------------------------------------------------------------------

const T1 = 'tasks/T1-deploy/index.md';
const FENCE = '```';

/**
 * A backlog whose task type has the section `Task List`, with the task T-1, and its store
 * context, whose `taskLists` names that section for the type task.
 */
function taskBacklog() {
  const ctx = backlog({
    'config/items/task.yaml': `dir: tasks\n${itemStatusLines('task')}sections:\n  - name: Task List\n`,
    [T1]: '# Deploy\n\n## Task List\n\n- [ ] `true`\n',
    'tasks/T1-deploy/state.json': '{ "status": "draft", "run": "idle" }\n',
    'tasks/T1-deploy/attributes.json': '{}\n',
    'tasks/T1-deploy/log.jsonl': '{"at":"2026-11-14T13:08:57Z","event":"created","by":"operator"}\n',
  });
  return { ...ctx, taskLists: { task: ['Task List'] } };
}

test('a store write that leaves a malformed task list throws a StoreCheckError with one task-list finding per fault, and writes no file', async () => {
  const CASES = [
    // [what, the section's content, the fault messages]
    ['no list', 'Nothing to run.', ['a paragraph before the list', 'the section has no list']],
    ['a fence at column 0', `- [ ] Migrate\n\n${FENCE}sh\nmigrate\n${FENCE}`, ['a code block after the list']],
    ['an empty box', '- [ ] `true`\n- [ ]', ['item 2: has no checkbox']],
    ['a nested list', '- [ ] `true`\n- [ ] Two\n  - [ ] `inner`', ['item 2: has a nested list']],
    [
      'a block before the list that is not sh',
      `${FENCE}bash\nset -u\n${FENCE}\n\n- [ ] \`true\``,
      ['a code block before the list is "bash", not "sh"'],
    ],
  ];
  for (const [what, content, messages] of CASES) await assertTaskListRefused(what, content, messages);
});

/**
 * A store write that sets T-1's `Task List` to `content` throws a StoreCheckError with one
 * task-list finding for each of `messages`, and writes no file.
 * @param {string} what  the case, for the assertion messages
 * @param {string} content
 * @param {string[]} messages
 */
async function assertTaskListRefused(what, content, messages) {
  const ctx = taskBacklog();
  const before = head(ctx);
  const text = read(ctx, T1);
  await assert.rejects(
    storeWrite(ctx, { message: 'm' }, (w) => w.set('T-1', 'Task List', content)),
    (error) => {
      assert.ok(error instanceof StoreCheckError, what);
      const expected = messages.map((message) => ({
        item: 'T-1',
        file: 'index.md',
        rule: 'task-list',
        section: 'Task List',
        message,
      }));
      assert.deepEqual(error.findings, expected, what);
      assert.ok(error.message.includes(`T-1 index.md: task-list (Task List): ${messages[0]}`), error.message);
      return true;
    },
    what,
  );
  assert.equal(read(ctx, T1), text, what);
  assert.equal(head(ctx), before, what);
  assert.deepEqual(status(ctx), [], what);
}

test('task_list_rejects_shapes_outside_D90_syntax: a list marker other than "-" and a code block without a fence', async () => {
  const CASES = [
    // [what, the section's content, the fault messages]
    ['an ordered list', '1. [ ] `echo yes`', ['item 1: starts with a number, not "-"']],
    ['an ordered list with ")"', '1) [ ] `echo yes`', ['item 1: starts with a number, not "-"']],
    ['a "*" list', '* [ ] `echo yes`', ['item 1: starts with "*", not "-"']],
    ['a "+" list', '+ [ ] `echo yes`', ['item 1: starts with "+", not "-"']],
    ['an indented item code block', '- [ ] Run it\n\n      echo yes', ['item 1: has a code block that is not fenced']],
    ['an indented setup block', '    X=1\n\n- [ ] `true`', ['a code block before the list is not fenced']],
  ];
  for (const [what, content, messages] of CASES) {
    await assertTaskListRefused(what, content, messages);
    // The step reads a direct edit through the same checker (`run_task_list`).
    const section = parseDocument(`# T\n\n## Task List\n\n${content}\n`).sections[0];
    assert.deepEqual(
      taskList(section).faults.map((f) => f.message),
      messages,
      what,
    );
  }
  // A tilde fence is a fence too.
  const ctx = taskBacklog();
  await storeWrite(ctx, { message: 'm' }, (w) =>
    w.set('T-1', 'Task List', '~~~sh\nexport A=1\n~~~\n\n- [ ] Migrate\n\n  ~~~sh\n  migrate\n  ~~~'),
  );
});

test('task_list_rejects_an_item_with_no_code: an empty or blank code block or inline command', async () => {
  const CASES = [
    // [what, the section's content, the fault messages]
    ['an empty fenced block', `- [ ] Run\n\n  ${FENCE}sh\n  ${FENCE}`, ['item 1: has no code']],
    ['a fenced block of only white space', `- [ ] Run\n\n  ${FENCE}sh\n     \n  ${FENCE}`, ['item 1: has no code']],
    ['an inline command of only white space', '- [ ] `true`\n- [ ] `   `', ['item 2: has no code']],
  ];
  for (const [what, content, messages] of CASES) await assertTaskListRefused(what, content, messages);
});

test('a well-formed task list with a setup block and a command, a script and a label item commits', async () => {
  const ctx = taskBacklog();
  const list = [
    `${FENCE}sh\nexport A=1\n${FENCE}`,
    '',
    '- [ ] `true`',
    '- [ ] Migrate',
    '',
    `  ${FENCE}sh\n  migrate\n  ${FENCE}`,
    '',
    '- [x] Tell the team',
  ].join('\n');
  await storeWrite(ctx, { message: 'm' }, (w) => w.set('T-1', 'Task List', list));
  assert.deepEqual(changedIn(ctx, 'HEAD'), [T1]);
  assert.equal(read(ctx, T1), `# Deploy\n\n## Task List\n\n${list}\n`);
});

test('a task whose document has no task-list section gets no task-list finding: a task of the engine fixture writes', async () => {
  // The engine fixture's task type has no sections, and its flow set names `Task List`.
  const ctx = engineBacklog();
  assert.deepEqual(ctx.taskLists, { task: ['Task List'] });
  const [id] = await createItems(ctx, [{ type: 'task', state: { status: 'draft', run: 'idle' } }]);
  const before = head(ctx);
  await storeWrite(ctx, { message: 'm' }, (w) => w.change(id, 'a note'));
  assert.notEqual(head(ctx), before);
});

test('a store write with a context that has no taskLists throws an error that names the field, and writes no file', async () => {
  const { taskLists, ...ctx } = taskBacklog();
  const before = head(ctx);
  await assert.rejects(
    storeWrite(ctx, { message: 'm' }, (w) => w.set('T-1', 'Task List', '- [ ] `false`')),
    /the store context has no taskLists/,
  );
  assert.equal(head(ctx), before);
  assert.deepEqual(status(ctx), []);
});

/**
 * The files of a backlog with the types feature and epic, the items F-1, F-2,
 * E-1, E-2 and T-1 (each only its document: no write here changes them), and
 * one graph of each engine. Features and stories are work types. A
 * story has a `unit` slot of one feature and an `epics` slot of up to two
 * epics.
 */
const GRAPH_FILES = {
  'backlog.yaml': [
    'color_scheme: mocha',
    'language: en',
    'repos: {}',
    'id_prefixes:',
    '  S: story',
    '  T: task',
    '  F: feature',
    '  E: epic',
    'work_types: [feature, story]',
    'graphs:',
    '  - { name: containment, engine: containment, nodes: [story, feature, epic] }',
    '  - { name: dependency, engine: dependency, nodes: [story, feature] }',
    '  - { name: rank, engine: rank, nodes: [story, feature] }',
    '',
  ].join('\n'),
  'config/items/story.yaml': `${STORY}${[
    'parents:',
    '  - { name: unit, types: [feature], min: 0, max: 1 }',
    '  - { name: epics, types: [epic], min: 0, max: 2 }',
    '',
  ].join('\n')}`,
  'config/items/feature.yaml': `dir: features\n${itemStatusLines('feature')}`,
  'config/items/epic.yaml': `dir: epics\n${OPEN_CLOSED_LINES}`,
  'features/F1-one/index.md': '# One\n',
  'features/F2-two/index.md': '# Two\n',
  'epics/E1-one/index.md': '# One\n',
  'epics/E2-two/index.md': '# Two\n',
  'tasks/T1-one/index.md': '# One\n',
  'tasks/T1-one/state.json': '{ "status": "draft", "run": "idle" }\n',
  'tasks/T1-one/attributes.json': '{}\n',
  'tasks/T1-one/log.jsonl': '{"at":"2026-11-14T13:08:57Z","event":"created","by":"operator"}\n',
};

const CONTAINMENT = 'graphs/containment.json';

test('w.graph writes the graph file in canonical form and commits it with a Bl-Item for the key', async () => {
  const ctx = backlog(GRAPH_FILES);
  await storeWrite(ctx, { message: 'm' }, (w) => w.graph('containment', (g) => ({ ...g, 'S-2': { unit: 'F-1' } })));
  assert.equal(read(ctx, CONTAINMENT), '{\n  "S-2": {\n    "unit": "F-1"\n  }\n}\n');
  assert.deepEqual(changedIn(ctx, 'HEAD'), ['.gitattributes', CONTAINMENT]);
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%B'), 'm\n\nBl-Item: S-2');
  assert.deepEqual(status(ctx), []);

  await storeWrite(ctx, { message: 'n' }, (w) =>
    w.graph('containment', (g) => ({ 'S-1': { epics: ['E-2', 'E-1', 'E-2'], empty: [] }, ...g })),
  );
  assert.equal(read(ctx, CONTAINMENT), jsonOf({ 'S-1': { epics: ['E-1', 'E-2'] }, 'S-2': { unit: 'F-1' } }));
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%B'), 'n\n\nBl-Item: S-1');
});

/** `value` as the store writes JSON. */
const jsonOf = (value) => `${JSON.stringify(value, null, 2)}\n`;

test("two w.graph calls of one write see each other's change, from the engine's empty", async () => {
  const ctx = backlog({ ...GRAPH_FILES, ...storyFiles('stories/S10-ten', 'Ten') });
  /** @type {unknown[]} */
  const seen = [];
  await storeWrite(ctx, { message: 'm' }, (w) => {
    w.graph('rank', (g) => {
      seen.push(structuredClone(g));
      return [...g, 'S-2'];
    });
    w.graph('rank', (g) => {
      seen.push(structuredClone(g));
      return [...g, 'S-1'];
    });
    w.graph('dependency', (g) => {
      seen.push(structuredClone(g));
      return { 'S-10': { in_progress: [{ 'S-2': 'status == "done"' }] } };
    });
    w.set('S-1', 'Summary', 'Changed.');
  });
  assert.deepEqual(seen, [[], ['S-2'], {}]);
  assert.equal(read(ctx, 'graphs/rank.json'), jsonOf(['S-2', 'S-1']));
  assert.deepEqual(changedIn(ctx, 'HEAD').sort(), ['.gitattributes', 'graphs/dependency.json', 'graphs/rank.json', S1]);
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%B'), 'm\n\nBl-Item: S-1\nBl-Item: S-2\nBl-Item: S-10');
  assert.deepEqual(status(ctx), []);
});

test('a rank write names each node added, removed or with another predecessor; an unchanged graph makes no commit', async () => {
  const ctx = backlog({
    ...GRAPH_FILES,
    ...storyFiles('stories/S3-three', 'Three'),
    'graphs/rank.json': jsonOf(['F-1', 'S-1', 'S-2', 'F-2']),
  });
  const before = head(ctx);
  await storeWrite(ctx, { message: 'm' }, (w) => w.graph('rank', (g) => g));
  assert.equal(head(ctx), before);
  await storeWrite(ctx, { message: 'm' }, (w) => w.graph('rank', () => ['F-1', 'S-2', 'F-2', 'S-3']));
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%B'), 'm\n\nBl-Item: S-1\nBl-Item: S-2\nBl-Item: S-3');
});

test('a graph value that fails the schema throws a StoreCheckError with rule schema, and writes no file', async () => {
  const ctx = backlog(GRAPH_FILES);
  const before = head(ctx);
  await assert.rejects(
    storeWrite(ctx, { message: 'm' }, (w) => {
      w.set('S-1', 'Summary', 'Changed.');
      w.graph('containment', () => ({ 'S-2': { unit: 5 } }));
      w.graph('rank', () => 'S-1');
    }),
    (error) => {
      assert.ok(error instanceof StoreCheckError);
      assert.deepEqual(
        error.findings.map(({ item, file, rule, path }) => ({ item, file, rule, path })),
        [
          ...Array(3).fill({ item: 'S-2', file: CONTAINMENT, rule: 'schema', path: '/S-2/unit' }),
          { item: null, file: 'graphs/rank.json', rule: 'schema', path: '' },
        ],
      );
      assert.match(error.message, /\n {2}S-2 graphs\/containment\.json: schema at \/S-2\/unit: must be string\n/);
      assert.match(error.message, /\n {2}graphs\/rank\.json: schema: must be array$/);
      return true;
    },
  );
  assert.equal(existsSync(join(ctx.backlogDir, 'graphs')), false);
  assert.equal(read(ctx, S1), doc('One'));
  assert.equal(head(ctx), before);
  assert.deepEqual(status(ctx), []);
});

test('when the commit fails, the write makes no graph file and no graphs directory', async () => {
  const ctx = backlog(GRAPH_FILES);
  failCommits(ctx);
  await assert.rejects(
    storeWrite(ctx, { message: 'm' }, (w) => w.graph('rank', () => ['S-1'])),
    { message: /backlog commit failed/ },
  );
  assert.equal(existsSync(join(ctx.backlogDir, 'graphs')), false);
  assert.deepEqual(status(ctx), []);
});

test('a graph write adds each missing graph line to .gitattributes in its commit, and keeps every other line', async () => {
  const ATTRIBUTES = '*.md text\n/graphs/rank.json merge=bl-graph-rank \n# the end';
  const ctx = backlog({ ...GRAPH_FILES, '.gitattributes': ATTRIBUTES });
  await storeWrite(ctx, { message: 'm' }, (w) => w.set('S-1', 'Summary', 'Changed.'));
  assert.equal(read(ctx, '.gitattributes'), ATTRIBUTES);
  assert.deepEqual(changedIn(ctx, 'HEAD'), [S1]);

  await storeWrite(ctx, { message: 'm' }, (w) => w.graph('containment', () => ({ 'S-1': { unit: 'F-1' } })));
  assert.equal(
    read(ctx, '.gitattributes'),
    `${ATTRIBUTES}\n/graphs/containment.json merge=bl-graph-containment\n/graphs/dependency.json merge=bl-graph-dependency\n`,
  );
  assert.deepEqual(changedIn(ctx, 'HEAD'), ['.gitattributes', CONTAINMENT]);
  assert.deepEqual(status(ctx), []);

  await storeWrite(ctx, { message: 'm' }, (w) => w.graph('rank', () => ['F-1']));
  assert.deepEqual(changedIn(ctx, 'HEAD'), ['graphs/rank.json']);
});

test('graph_name_stays_in_graphs_and_has_merge_attribute', async () => {
  const withRank = (name) => ({
    ...GRAPH_FILES,
    'backlog.yaml': GRAPH_FILES['backlog.yaml'].replace('name: rank,', `name: ${JSON.stringify(name)},`),
  });
  for (const name of ['../escape', 'nested/rank', '/abs', 'bad\n*.json merge=evil', 'foo bar', 'Rank', '-rank', '']) {
    assert.throws(() => backlog(withRank(name)), /backlog\.yaml: \/graphs\/2\/name: pattern/, JSON.stringify(name));
  }
  for (const name of ['rank', 'rank-2', 'r2']) {
    const ctx = backlog(withRank(name));
    await storeWrite(ctx, { message: 'm' }, (w) => w.graph(name, () => ['F-1']));
    assert.equal(read(ctx, `graphs/${name}.json`), jsonOf(['F-1']));
    assert.equal(
      git(ctx.backlogDir, 'check-attr', 'merge', '--', `graphs/${name}.json`),
      `graphs/${name}.json: merge: bl-graph-rank`,
    );
    assert.deepEqual(status(ctx), []);
  }
});

test('a graph write names next/bin/bl-merge-driver as the merge driver of each engine in the git config', async () => {
  const DRIVER = fileURLToPath(new URL('../bin/bl-merge-driver', import.meta.url));
  const ctx = backlog(GRAPH_FILES);
  const driver = (engine) => git(ctx.backlogDir, 'config', `merge.bl-graph-${engine}.driver`);
  await storeWrite(ctx, { message: 'm' }, (w) => w.set('S-1', 'Summary', 'Changed.'));
  assert.throws(() => driver('rank'), /git config merge\.bl-graph-rank\.driver/);

  await storeWrite(ctx, { message: 'm' }, (w) => w.graph('rank', () => ['F-1']));
  for (const engine of ['containment', 'dependency', 'rank']) {
    const line = driver(engine);
    assert.ok(line.startsWith(process.execPath) && line.includes(DRIVER), line);
    assert.ok(line.endsWith(`bl-merge-driver ${engine} %O %A %B`), line);
    assert.match(git(ctx.backlogDir, 'config', `merge.bl-graph-${engine}.name`), /bl-merge-driver/);
  }
});

test('a graph file that fails its schema, or a graph that backlog.yaml does not give, ends the write in fn', async () => {
  const ctx = backlog({ ...GRAPH_FILES, 'graphs/rank.json': '{}\n' });
  await assert.rejects(
    storeWrite(ctx, { message: 'm' }, (w) => w.graph('rank', (g) => g)),
    { message: 'graphs/rank.json: type: must be array' },
  );
  await assert.rejects(
    storeWrite(ctx, { message: 'm' }, (w) => w.graph('blockers', (g) => g)),
    { message: 'backlog.yaml gives no graph named blockers' },
  );
  assert.deepEqual(status(ctx), []);
});

/**
 * GRAPH_FILES with the containment rules to break: a feature has
 * an `epic` slot and holds at most one story, and an epic has a `within`
 * slot that needs one feature.
 */
const RULE_FILES = {
  ...GRAPH_FILES,
  'config/items/feature.yaml': [
    'dir: features',
    itemStatusLines('feature').trimEnd(),
    'parents:',
    '  - { name: epic, types: [epic], min: 0, max: 1 }',
    'child_limits:',
    '  - { types: [story], max: 1 }',
    '',
  ].join('\n'),
  'config/items/epic.yaml': `dir: epics\n${OPEN_CLOSED_LINES}parents:\n  - { name: within, types: [feature], min: 1, max: 1 }\n`,
};

/**
 * Run `write` on a backlog of RULE_FILES and `files`, and assert that it
 * throws a StoreCheckError with exactly the `expected` findings (each
 * `[item, rule]` in the containment file, or `[item, rule, file]`), writes no
 * file and makes no commit. It gives the error's message.
 * @param {Record<string, string>} files
 * @param {(w: any) => unknown} write
 * @param {Array<[string, string] | [string, string, string]>} expected
 * @returns {Promise<string>}
 */
async function refused(files, write, expected) {
  const ctx = backlog({ ...RULE_FILES, ...files });
  const before = head(ctx);
  const containment = () => (existsSync(join(ctx.backlogDir, CONTAINMENT)) ? read(ctx, CONTAINMENT) : null);
  const text = containment();
  let message = '';
  await assert.rejects(storeWrite(ctx, { message: 'm' }, write), (error) => {
    assert.ok(error instanceof StoreCheckError);
    message = error.message;
    assert.deepEqual(
      error.findings.map(({ item, file, rule }) => ({ item, file, rule })),
      expected.map(([item, rule, file = CONTAINMENT]) => ({ item, file, rule })),
      JSON.stringify(expected),
    );
    for (const [item, rule, file = CONTAINMENT] of expected) {
      assert.ok(error.message.includes(`${item} ${file}: ${rule}`), error.message);
    }
    return true;
  });
  assert.equal(containment(), text);
  assert.equal(head(ctx), before);
  assert.deepEqual(status(ctx), []);
  return message;
}

/** A write whose one operation adds `entries` to the containment graph. */
const contain = (entries) => (w) => w.graph('containment', (g) => ({ ...g, ...entries }));

test('a write that makes a containment cycle throws a StoreCheckError with rule cycle, the file and the key', async () => {
  await refused({}, contain({ 'E-1': { within: 'F-1' }, 'F-1': { epic: 'E-1' } }), [['E-1', 'cycle']]);
});

test('a containment write that breaks a per-item rule is refused with that rule', async () => {
  const ON_DISK = { [CONTAINMENT]: jsonOf({ 'E-2': { within: 'F-2' }, 'S-1': { unit: 'F-1' } }) };
  const without = (key) => (w) =>
    w.graph('containment', (g) => Object.fromEntries(Object.entries(g).filter(([k]) => k !== key)));
  const CASES = [
    [contain({ 'S-2': { unit: 'F-9' } }), [['S-2', 'no-item']]],
    [contain({ 'S-2': { unit: 'f1' } }), [['S-2', 'no-item']]],
    [contain({ 'S-9': { unit: 'F-2' } }), [['S-9', 'no-item']]],
    [contain({ 'T-1': { unit: 'F-2' } }), [['T-1', 'node-type']]],
    [contain({ 'S-2': { owner: 'F-2' } }), [['S-2', 'slot']]],
    [contain({ 'S-2': { unit: 'E-1' } }), [['S-2', 'parent-type']]],
    [contain({ 'S-2': { epics: 'E-1' } }), [['S-2', 'slot-shape']]],
    [
      contain({ 'S-2': { unit: ['F-1', 'F-2'] } }),
      [
        ['S-2', 'slot-shape'],
        ['S-2', 'slot-count'],
        ['S-2', 'child-limit'],
      ],
    ],
    [without('E-2'), [['E-2', 'slot-count']]],
    [contain({ 'S-2': { unit: 'F-1' } }), [['S-2', 'child-limit']]],
  ];
  for (const [write, expected] of CASES) await refused(ON_DISK, write, expected);
});

test('containment entries that keep every rule pass, with a Bl-Item for each key', async () => {
  const ctx = backlog({ ...RULE_FILES, [CONTAINMENT]: jsonOf({ 'S-1': { unit: 'F-1' } }) });
  await storeWrite(
    ctx,
    { message: 'm' },
    contain({ 'S-2': { unit: 'F-2', epics: ['E-1', 'E-2'] }, 'E-1': { within: 'F-2' }, 'F-2': { epic: 'E-2' } }),
  );
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%B'), 'm\n\nBl-Item: E-1\nBl-Item: F-2\nBl-Item: S-2');
  assert.deepEqual(status(ctx), []);
});

test('a w.create of a type with a min: 1 slot is refused unless the same write sets that slot', async () => {
  const create = (w) => w.create('epic', 'Three', { state: { status: 'open', run: 'idle' }, by: 'operator' });
  await refused({}, create, [['E-3', 'slot-count']]);
  const ctx = backlog(RULE_FILES);
  const id = await storeWrite(ctx, { message: 'm' }, (w) => {
    const epic = create(w);
    w.graph('containment', (g) => ({ ...g, [epic]: { within: 'F-1' } }));
    return epic;
  });
  assert.equal(id, 'E-3');
  assert.equal(read(ctx, CONTAINMENT), jsonOf({ 'E-3': { within: 'F-1' } }));
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%B'), 'm\n\nBl-Item: E-3');
  assert.deepEqual(status(ctx), []);
});

test('a fault in a containment entry that the write did not touch does not refuse the write', async () => {
  const broken = { 'S-2': { owner: 'X-9', unit: ['F-1', 'F-2'] }, 'T-1': { unit: 'E-1' } };
  const ctx = backlog({ ...RULE_FILES, [CONTAINMENT]: jsonOf(broken) });
  await storeWrite(ctx, { message: 'm' }, (w) => w.set('S-1', 'Summary', 'Changed.'));
  await storeWrite(ctx, { message: 'n' }, contain({ 'S-1': { epics: ['E-2'] } }));
  assert.deepEqual(JSON.parse(read(ctx, CONTAINMENT)), { ...broken, 'S-1': { epics: ['E-2'] } });
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%B'), 'n\n\nBl-Item: S-1');
  assert.deepEqual(status(ctx), []);
});

test('a cycle that a changed containment file already held refuses the write: it is a fault of the whole file', async () => {
  const cycle = { 'E-1': { within: 'F-1' }, 'F-1': { epic: 'E-1' } };
  await refused({ [CONTAINMENT]: jsonOf(cycle) }, contain({ 'S-1': { epics: ['E-2'] } }), [['E-1', 'cycle']]);
});

/**
 * The files of a feature in `dir` that passes every check, with `status` in its `state.json`.
 * @param {string} dir  backlog-relative
 * @param {string} status
 */
const featureFiles = (dir, status) => ({
  [`${dir}/index.md`]: '# Feature\n',
  [`${dir}/state.json`]: `${JSON.stringify({ status, run: 'idle' })}\n`,
  [`${dir}/attributes.json`]: '{}\n',
  [`${dir}/log.jsonl`]: line(CREATED),
});

/**
 * Files on RULE_FILES for the closed-parent rule: a feature holds any
 * number of stories; F-1 is open (`in_progress`) and holds the open stories
 * S-1 and S-2; F-2 is closed (`done`).
 */
const CLOSED_PARENT = {
  'config/items/feature.yaml': GRAPH_FILES['config/items/feature.yaml'],
  ...featureFiles('features/F1-one', 'in_progress'),
  ...featureFiles('features/F2-two', 'done'),
  [CONTAINMENT]: jsonOf({ 'S-1': { unit: 'F-1' }, 'S-2': { unit: 'F-1' } }),
};

/** A state.json of `status`, idle. */
const stateOf = (/** @type {string} */ status) => ({ status, run: 'idle' });

test('a write that closes an item with open children is refused and names each open child', async () => {
  const message = await refused(CLOSED_PARENT, (w) => w.state('F-1', stateOf('done')), [
    ['F-1', 'closed-parent'],
    ['F-1', 'closed-parent'],
  ]);
  assert.match(
    message,
    /F-1 graphs\/containment\.json: closed-parent at \/S-1\/unit: the open item S-1 \(draft\) has the closed parent F-1 \(done\)/,
  );
  assert.match(
    message,
    /F-1 graphs\/containment\.json: closed-parent at \/S-2\/unit: the open item S-2 \(draft\) has the closed parent F-1 \(done\)/,
  );
  // With its children closed in the same write, the parent closes.
  const ctx = backlog({ ...RULE_FILES, ...CLOSED_PARENT });
  await storeWrite(ctx, { message: 'm' }, (w) => {
    for (const id of ['S-1', 'S-2', 'F-1']) w.state(id, stateOf('done'));
  });
  assert.equal(read(ctx, 'features/F1-one/state.json'), jsonOf(stateOf('done')));
});

test('a write that opens an item under a closed parent is refused and names the parent', async () => {
  const files = {
    ...CLOSED_PARENT,
    'stories/S2-two/state.json': jsonOf(stateOf('done')),
    [CONTAINMENT]: jsonOf({ 'S-1': { unit: 'F-1' }, 'S-2': { unit: 'F-2' } }),
  };
  const message = await refused(files, (w) => w.state('S-2', stateOf('draft')), [['S-2', 'closed-parent']]);
  assert.match(
    message,
    /S-2 graphs\/containment\.json: closed-parent at \/S-2\/unit: the open item S-2 \(draft\) has the closed parent F-2 \(done\)/,
  );
});

test('a write that adds or moves a parent edge of an open item to a closed item is refused and names it', async () => {
  const files = { ...CLOSED_PARENT, [CONTAINMENT]: jsonOf({ 'S-1': { unit: 'F-1' } }) };
  const moved = await refused(files, contain({ 'S-1': { unit: 'F-2' } }), [['S-1', 'closed-parent']]);
  assert.match(moved, /closed-parent at \/S-1\/unit: the open item S-1 \(draft\) has the closed parent F-2 \(done\)/);
  const added = await refused(files, contain({ 'S-2': { unit: 'F-2' } }), [['S-2', 'closed-parent']]);
  assert.match(added, /the open item S-2 \(draft\) has the closed parent F-2 \(done\)/);
  // A new item takes its type's initial status, an open one.
  const create = (w) => {
    const id = w.create('story', 'Three', { state: DRAFT, attributes: { category: 'bug' }, by: 'operator' });
    w.graph('containment', (g) => ({ ...g, [id]: { unit: 'F-2' } }));
  };
  await refused(files, create, [['S-3', 'closed-parent']]);
});

test('a closed item under a closed parent passes, and a write to it succeeds', async () => {
  const FORCE = {
    at: AT,
    event: 'force',
    path: '/status',
    from: 'draft',
    to: 'done',
    status: 'done',
    by: 'operator',
    note: 'x',
  };
  // The edge from the closed S-2 to the closed F-2 is there already.
  const ctx = backlog({
    ...RULE_FILES,
    ...CLOSED_PARENT,
    'stories/S2-two/state.json': jsonOf(stateOf('done')),
    [CONTAINMENT]: jsonOf({ 'S-1': { unit: 'F-1' }, 'S-2': { unit: 'F-2' } }),
  });
  await storeWrite(ctx, { message: 'n' }, (w) => w.log('S-2', FORCE));
  assert.equal(read(ctx, 'stories/S2-two/log.jsonl'), line(CREATED) + line(FORCE));
  assert.deepEqual(status(ctx), []);
});

test('a write that adds an edge from a closed child to a closed parent is refused', async () => {
  // S-2 is closed. Each case: the containment file on disk, and the write.
  const cases = [
    ['add an edge', { 'S-1': { unit: 'F-1' } }, contain({ 'S-2': { unit: 'F-2' } })],
    ['move an edge', { 'S-1': { unit: 'F-1' }, 'S-2': { unit: 'F-1' } }, contain({ 'S-2': { unit: 'F-2' } })],
    [
      'attach a closed item',
      { 'S-1': { unit: 'F-1' } },
      (/** @type {any} */ w, /** @type {any} */ ctx) => attachEdge(ctx, w, 'S-2', 'F-2'),
    ],
  ];
  for (const [what, onDisk, write] of cases) {
    const files = {
      ...CLOSED_PARENT,
      'stories/S2-two/state.json': jsonOf(stateOf('done')),
      [CONTAINMENT]: jsonOf(onDisk),
    };
    const ctx = backlog({ ...RULE_FILES, ...files });
    const before = head(ctx);
    await assert.rejects(
      storeWrite(ctx, { message: 'm' }, (w) => /** @type {any} */ (write)(w, ctx)),
      (error) => {
        assert.deepEqual(findingsOf(error), [
          ['S-2', 'graphs/containment.json', undefined, 'closed-parent', '/S-2/unit'],
        ]);
        assert.match(String(error.message), /the edge from S-2 to the closed item F-2 \(done\) is new/);
        return true;
      },
      what,
    );
    assert.equal(head(ctx), before, what);
  }
});

const DEPENDENCY = 'graphs/dependency.json';
const RANK = 'graphs/rank.json';

test('graph_reformat_checks_kind_without_changed_keys', async () => {
  /** [graph, its file, a value on disk that breaks the kind rule, the expected finding] */
  const CASES = [
    ['rank', RANK, ['F-1', 'F-1'], ['F-1', 'repeat', RANK]],
    ['containment', CONTAINMENT, { 'E-1': { within: 'F-1' }, 'F-1': { epic: 'E-1' } }, ['E-1', 'cycle']],
    [
      'dependency',
      DEPENDENCY,
      { 'S-1': { done: [{ 'S-2': 'true' }] }, 'S-2': { done: [{ 'S-1': 'true' }] } },
      ['S-1', 'cycle', DEPENDENCY],
    ],
  ];
  for (const [name, file, value, finding] of CASES) {
    // One line of JSON, so the write's canonical text differs and no key changes.
    const onDisk = { [file]: `${JSON.stringify(value)}\n` };
    await refused(onDisk, (w) => w.graph(name, (g) => g), [finding]);
    // A write that does not change the graph file leaves its kind rule to bl-validate.
    const ctx = backlog({ ...RULE_FILES, ...onDisk });
    await storeWrite(ctx, { message: 'm' }, (w) => w.set('S-1', 'Summary', 'Changed.'));
    assert.equal(read(ctx, file), onDisk[file]);
  }
  // A reformat of a file that keeps the kind rule is committed.
  const ctx = backlog({ ...RULE_FILES, [RANK]: '["F-1","F-2"]\n' });
  await storeWrite(ctx, { message: 'm' }, (w) => w.graph('rank', (g) => g));
  assert.equal(read(ctx, RANK), jsonOf(['F-1', 'F-2']));
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%B'), 'm');
});

test('a dependency write is refused for an expression that is not bool CEL, and for a cycle', async () => {
  const depend = (value) => (w) => w.graph('dependency', () => value);
  await refused({}, depend({ 'S-1': { in_progress: [{ 'S-2': 'status ==' }] } }), [['S-1', 'cel', DEPENDENCY]]);
  await refused({}, depend({ 'S-1': { in_progress: [{ 'S-2': '"done"' }] } }), [['S-1', 'cel', DEPENDENCY]]);
  await refused(
    {},
    depend({
      'S-1': { in_progress: [{ 'S-2': 'true' }] },
      'S-2': { done: [{ 'F-1': 'true' }] },
      'F-1': { done: [{ 'S-1': 'true' }] },
    }),
    [['F-1', 'cycle', DEPENDENCY]],
  );
});

test('a dependency write with a self-entry passes: a self-entry is no edge', async () => {
  const ctx = backlog(RULE_FILES);
  const value = {
    'S-2': {
      in_progress: [{ 'S-1': 'status == "done"' }],
      refined: [{ 'S-2': 'now > timestamp("2026-12-24T00:00:00Z")' }],
    },
  };
  await storeWrite(ctx, { message: 'm' }, (w) => w.graph('dependency', () => value));
  assert.deepEqual(JSON.parse(read(ctx, DEPENDENCY)), value);
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%B'), 'm\n\nBl-Item: S-2');
});

test('a rank write is refused for a repeat, and for a node that is not a work unit', async () => {
  const IN_F1 = { [CONTAINMENT]: jsonOf({ 'S-1': { unit: 'F-1' } }) };
  const rank = (chain) => (w) => w.graph('rank', () => chain);
  await refused({}, rank(['F-1', 'S-2', 'F-1']), [['F-1', 'repeat', RANK]]);
  await refused(IN_F1, rank(['F-1', 'S-1']), [['S-1', 'not-work-unit', RANK]]);
  const ctx = backlog({ ...RULE_FILES, ...IN_F1 });
  await storeWrite(ctx, { message: 'm' }, rank(['F-1', 'S-2']));
  assert.equal(read(ctx, RANK), jsonOf(['F-1', 'S-2']));
});

test('a containment write that puts a ranked loose story in a feature is refused with not-work-unit', async () => {
  const RANKED = { [RANK]: jsonOf(['F-2', 'S-1']) };
  await refused(RANKED, contain({ 'S-1': { unit: 'F-1' } }), [['S-1', 'not-work-unit', RANK]]);
  const ctx = backlog({ ...RULE_FILES, ...RANKED });
  await storeWrite(ctx, { message: 'm' }, contain({ 'S-2': { unit: 'F-2' } }));
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%B'), 'm\n\nBl-Item: S-2');
});

test('a write that touches no node of an unchanged graph does not read its file', async () => {
  const ctx = backlog({ ...RULE_FILES, 'graphs/rank.json': '{}\n' });
  await storeWrite(ctx, { message: 'm' }, (w) => w.usage('T-1', USAGE));
  await assert.rejects(
    storeWrite(ctx, { message: 'm' }, (w) => w.set('S-1', 'Summary', 'Changed.')),
    { message: 'graphs/rank.json: type: must be array' },
  );
});

/** The child that makes a store write and ends itself with SIGKILL at a point of it. */
const KILLED_WRITE = fileURLToPath(new URL('../test/helpers/paused-write-child.js', import.meta.url));

test('after a SIGKILL at any point of a store write of two items and one more take of the backlog lock, main and the checkout hold the whole write or none of it', async (t) => {
  const base = engineBacklog();
  await createItems(base, [
    { type: 'feature', state: DRAFT },
    { type: 'story', state: DRAFT },
  ]);
  /** [the point of the kill, whether main holds the write after it] */
  const POINTS = [
    ['journal', false],
    ['update-ref', false],
    ['first-file', true],
    ['second-file', true],
  ];
  /**
   * Kill the child at `point`; for `update-ref-child`, kill it while its `git update-ref` waits, and check
   * that the backlog lock stays taken until that git ends.
   * @param {any} ctx
   * @param {string} point
   */
  const killAt = async (ctx, point) => {
    if (point !== 'update-ref-child') {
      const killed = spawnSyncFiles(process.execPath, [KILLED_WRITE, JSON.stringify(ctx.dirs), 'kill', point], {
        encoding: 'utf8',
      });
      assert.equal(killed.signal, 'SIGKILL', killed.stderr);
      return;
    }
    const marks = mkdtempSync(join(tmpdir(), 'bl-update-ref-'));
    const [started, go] = [join(marks, 'started'), join(marks, 'go')];
    const bin = gitBefore('update-ref', `: > ${started}; while [ ! -e ${go} ]; do sleep 0.01; done`);
    const child = spawn(process.execPath, [KILLED_WRITE, JSON.stringify(ctx.dirs), 'kill', 'none'], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      stdio: 'ignore',
    });
    const exited = once(child, 'exit');
    await waitUntil(() => existsSync(started) || undefined, 'the git update-ref of the store write');
    child.kill('SIGKILL');
    await exited;
    const refused = () => {
      throw new Error('the backlog lock is taken');
    };
    await assert.rejects(
      underBacklogLock(ctx.backlogDir, () => {}, { timeoutMs: 50, exit: refused, error: () => {} }),
      /the backlog lock is taken/,
    );
    writeFileSync(go, '');
  };
  for (const [point, whole] of [...POINTS, ['update-ref-child', true]]) {
    await t.test(String(point), async () => {
      const ctx = copyBacklog(base);
      const before = git(ctx.backlogDir, 'rev-parse', 'HEAD');
      await killAt(ctx, String(point));
      await underBacklogLock(ctx.backlogDir, () => {});
      assert.equal(git(ctx.backlogDir, 'rev-parse', whole ? 'HEAD~1' : 'HEAD'), before);
      assert.equal(git(ctx.backlogDir, 'status', '--porcelain'), '');
      assert.equal(existsSync(join(ctx.backlogDir, JOURNAL)), false);
      const readNow = (/** @type {string} */ path) => backlogText(ctx, path);
      for (const id of ['F-1', 'S-1']) {
        const item = /** @type {any} */ (itemDir(ctx, id));
        assert.deepEqual(
          checkItem(ctx, item, readNow, readNow, () => true),
          [],
          id,
        );
        assert.equal(JSON.parse(read(ctx, `${item.path}/state.json`)).status, whole ? 'refined' : 'draft', id);
      }
    });
  }
});
