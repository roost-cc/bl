import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { parse } from 'yaml';
import { dirLockPath } from '../lib/lock.js';
import { git, initRepo, withOrigin } from '../test/helpers/git.js';
import { holdLock } from '../test/helpers/hold-lock.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { SHOP_FILES } from './shop-files.js';
import { applyMigration, finishSteps } from './txn.js';

const STORY = (id, status) => `---\nstory_id: ${id}\ntitle: t\nstatus: ${status}\n---\n\n# ${id} · t\n`;

/**
 * A backlog of today's `bl` in a temp git repo with a bare `origin`, holding
 * `files` (path → text) in one commit, and `.bl/` ignored.
 */
function backlog(files = {}) {
  const root = mkTempDir('bl-migrate-');
  initRepo(root);
  const all = { '.gitignore': '.bl/\n', 'backlog.json': '{}\n', ...files };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'start');
  const { origin } = withOrigin(root);
  return { root, origin, head: git(root, 'rev-parse', 'HEAD') };
}

/** The backlog's work tree is as `head` left it. */
function unchanged(root, head) {
  assert.equal(git(root, 'rev-parse', 'HEAD'), head);
  assert.equal(git(root, 'status', '--porcelain', '--untracked-files=all'), '');
}

/** Two steps: the second reads what the first wrote, and moves a directory. */
const STEPS = [
  {
    name: 'first',
    run: ({ root, ops }) => ops.write(join(root, 'new', 'a.md'), 'a\n'),
  },
  {
    name: 'second',
    run: ({ root, ops, items }) => {
      const a = readFileSync(join(root, 'new', 'a.md'), 'utf8');
      ops.write(join(root, 'new', 'b.md'), `${a}${items.map((i) => i.id).join(',')}\n`);
      ops.move(join(root, 'stories', 'S1-a'), join(root, 'stories', 'S1-b'));
      ops.remove(join(root, 'backlog.json'));
    },
  },
];

test('applyMigration runs the steps in order and commits all they changed in one commit, then pushes it', async () => {
  const { root, origin, head } = backlog({ 'stories/S1-a/index.md': STORY('S-1', 'draft') });
  const { commit, changes, push } = await applyMigration(root, { steps: STEPS, message: 'migrate' });
  assert.deepEqual(changes, []);
  assert.equal(git(root, 'rev-parse', 'HEAD'), commit);
  assert.equal(git(root, 'rev-parse', 'HEAD^'), head);
  assert.equal(git(origin, 'rev-parse', 'main'), commit);
  assert.deepEqual(push, { pushed: true });
  assert.equal(git(root, 'log', '-1', '--format=%s'), 'migrate');
  assert.equal(
    git(root, 'show', '--name-status', '--format=', 'HEAD'),
    ['D\tbacklog.json', 'A\tnew/a.md', 'A\tnew/b.md', 'R100\tstories/S1-a/index.md\tstories/S1-b/index.md'].join('\n'),
  );
  assert.equal(readFileSync(join(root, 'new', 'b.md'), 'utf8'), 'a\nS-1\n');
  assert.equal(git(root, 'status', '--porcelain', '--untracked-files=all'), '');
});

test('applyMigration with no step makes no commit', async () => {
  const { root, head } = backlog();
  assert.deepEqual(await applyMigration(root, { steps: [], message: 'migrate' }), {
    commit: null,
    changes: [],
    unfinished: [],
  });
  unchanged(root, head);
});

test('applyMigration puts the backlog back when a step fails, and names the step', async () => {
  const { root, head } = backlog({ 'stories/S1-a/index.md': STORY('S-1', 'draft') });
  const failing = [...STEPS, { name: 'third', run: () => assert.fail('broken') }];
  await assert.rejects(
    applyMigration(root, { steps: failing, message: 'migrate' }),
    /^Error: migration failed: step third: broken; backlog restored; fix the cause and rerun$/,
  );
  unchanged(root, head);
  assert.ok(!existsSync(join(root, 'new')));
  assert.ok(existsSync(join(root, 'stories', 'S1-a', 'index.md')));
});

test('failedMigrationRestoresOperatorPermissions: permissions.yaml is written only once the commit landed', async (t) => {
  const xdgBefore = process.env.XDG_CONFIG_HOME;
  t.after(() => {
    if (xdgBefore === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = xdgBefore;
  });
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  const fail = (/** @type {(ctx: any) => void} */ run) => ({ name: 'later', run });
  // Each failure point after SHOP_FILES.run, and what applyMigration says.
  const CASES = [
    ['a later step fails', fail(() => assert.fail('broken')), /step later: broken; backlog restored/],
    ['the commit fails', fail(({ root, ops }) => ops.write(join(root, '.bl', 'x'), 'x\n')), /git ignores \.bl\/x/],
    [
      'the restore fails',
      fail(({ root }) => {
        writeFileSync(join(root, '.git', 'index.lock'), '');
        assert.fail('broken');
      }),
      /step later: broken; could not restore the backlog/,
    ],
    [
      'an interrupt',
      fail(() => {
        process.emit('SIGINT', 'SIGINT');
        assert.fail('interrupted');
      }),
      /step later: interrupted$/,
    ],
  ];
  for (const [name, step, error] of CASES) {
    process.env.XDG_CONFIG_HOME = mkTempDir('bl-migrate-xdg-');
    const permissions = join(process.env.XDG_CONFIG_HOME, 'bl', 'permissions.yaml');
    const { root, head } = backlog({ '.gitignore': '.bl/\nallowed-tools.local.json\n' });
    writeFileSync(join(root, 'allowed-tools.local.json'), '{"extra":["WebFetch"]}\n');
    await assert.rejects(applyMigration(root, { steps: [SHOP_FILES, step], message: 'migrate' }), error, name);
    assert.equal(existsSync(permissions), false, name);
    if (name !== 'the restore fails') unchanged(root, head);
  }
  // The commit landed: the file is written, also when the push then fails.
  for (const pushFails of [false, true]) {
    process.env.XDG_CONFIG_HOME = mkTempDir('bl-migrate-xdg-');
    const permissions = join(process.env.XDG_CONFIG_HOME, 'bl', 'permissions.yaml');
    const { root } = backlog({ '.gitignore': '.bl/\nallowed-tools.local.json\n' });
    writeFileSync(join(root, 'allowed-tools.local.json'), '{"extra":["WebFetch"]}\n');
    if (pushFails) git(root, 'remote', 'set-url', '--push', 'origin', join(root, 'no-such-origin'));
    const { commit, push } = await applyMigration(root, { steps: [SHOP_FILES], message: 'migrate' });
    assert.equal(git(root, 'rev-parse', 'HEAD'), commit);
    assert.equal(push?.pushed, !pushFails);
    assert.match(readFileSync(permissions, 'utf8'), /WebFetch: true/);
  }
});

test('postCommitPermissionFailureCanRecover: a failed write after the commit keeps the push, and --finish completes it', async (t) => {
  const xdgBefore = process.env.XDG_CONFIG_HOME;
  t.after(() => {
    if (xdgBefore === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = xdgBefore;
  });
  t.mock.method(console, 'log', () => {});
  const errors = t.mock.method(console, 'error', () => {});
  /** A step before SHOP_FILES whose `afterCommit` runs `before` on the operator directory. */
  const first = (/** @type {(dir: string) => void} */ before) => ({
    name: 'first',
    run: () => {},
    afterCommit: async () => before(join(process.env.XDG_CONFIG_HOME ?? '', 'bl')),
  });
  // Each failure point after the commit landed: the step before, what the migration
  // reports, and the fix of the cause before `bl-migrate --finish`.
  const CASES = [
    [
      'createOperatorFile fails',
      first((dir) => writeFileSync(dir, 'not a directory\n')),
      /^step shop-files: /,
      (/** @type {string} */ dir) => rmSync(dir),
    ],
    [
      'bl allow made the file, and addOperatorEntries fails',
      first((dir) => {
        mkdirSync(dir);
        writeFileSync(join(dir, 'permissions.yaml'), 'allow: []\n');
      }),
      /^step shop-files: .*must be a mapping/,
      (/** @type {string} */ dir) => writeFileSync(join(dir, 'permissions.yaml'), 'allow:\n  Bash(ls:*): true\n'),
    ],
    ['an interrupt', first(() => process.emit('SIGINT', 'SIGINT')), null, () => {}],
  ];
  for (const [name, step, failure, fix] of CASES) {
    errors.mock.resetCalls();
    process.env.XDG_CONFIG_HOME = mkTempDir('bl-migrate-xdg-');
    const dir = join(process.env.XDG_CONFIG_HOME, 'bl');
    const permissions = join(dir, 'permissions.yaml');
    const { root, origin } = backlog({ '.gitignore': '.bl/\nallowed-tools.local.json\n' });
    writeFileSync(join(root, 'allowed-tools.local.json'), '{"extra":["WebFetch"]}\n');
    const steps = [step, SHOP_FILES];
    const { commit, push, unfinished } = await applyMigration(root, { steps, message: 'migrate' });
    // The commit landed and was pushed, so the backlog needs no rerun.
    assert.equal(git(root, 'rev-parse', 'HEAD'), commit, name);
    assert.equal(git(origin, 'rev-parse', 'main'), commit, name);
    assert.deepEqual(push, { pushed: true }, name);
    if (failure === null) {
      assert.deepEqual(unfinished, [], name);
      const said = errors.mock.calls.map((c) => c.arguments.join(' ')).join('\n');
      assert.match(said, /the commit landed: push it .*, then run bl-migrate --finish --backlog/, name);
    } else {
      assert.equal(unfinished.length, 1, name);
      assert.match(unfinished[0], failure, name);
      assert.doesNotMatch(existsSync(permissions) ? readFileSync(permissions, 'utf8') : '', /WebFetch/, name);
    }
    fix(dir);
    // `bl-migrate --finish` completes the write, and a second one changes nothing.
    for (const time of ['first', 'second']) {
      assert.deepEqual(await finishSteps(root, [SHOP_FILES]), [], `${name}, ${time} --finish`);
      assert.equal(parse(readFileSync(permissions, 'utf8')).allow.WebFetch, true, `${name}, ${time} --finish`);
    }
    assert.equal(git(root, 'status', '--porcelain', '--untracked-files=all'), '', name);
  }
});

test('a dry run gives the changes of the steps and changes nothing', async () => {
  const { root, origin, head } = backlog({ 'stories/S1-a/index.md': STORY('S-1', 'draft') });
  const { commit, changes } = await applyMigration(root, { steps: STEPS, message: 'migrate', dryRun: true });
  assert.equal(commit, null);
  assert.deepEqual(changes, [
    'D  backlog.json',
    'A  new/a.md',
    'A  new/b.md',
    'R  stories/S1-a/index.md -> stories/S1-b/index.md',
  ]);
  unchanged(root, head);
  assert.equal(git(origin, 'rev-parse', 'main'), head);
});

test('applyMigration refuses while an item has a started status, lists each, and changes nothing', async () => {
  const { root, head } = backlog({
    'stories/S1-a/index.md': STORY('S-1', 'in_progress'),
    'stories/S2-a/index.md': STORY('S-2', 'in_refinement'),
    'features/F3-a/index.md': '---\nfeature_id: F-3\ntitle: t\ntransitions:\n  - at: x\n    to: escalated\n---\n',
  });
  for (const dryRun of [false, true]) {
    await assert.rejects(applyMigration(root, { steps: STEPS, message: 'migrate', dryRun }), (e) => {
      assert.match(e.message, /^migration refused: work is live:\n/);
      assert.match(e.message, /\n {2}S-1 is in_progress \(stories\/S1-a\/index\.md\)\n/);
      assert.match(e.message, /\n {2}F-3 is escalated \(features\/F3-a\/index\.md\)\n/);
      assert.doesNotMatch(e.message, /S-2/);
      return true;
    });
    unchanged(root, head);
  }
});

test('applyMigration refuses while a session of today’s bl is live, and names it', async () => {
  const { root, head } = backlog();
  const lock = holdLock(dirLockPath(root, 'session', join(root, '..', 'unit')), 'S-9 implement');
  try {
    await assert.rejects(
      applyMigration(root, { steps: STEPS, message: 'migrate' }),
      new RegExp(
        `a bl session is live \\(\\.bl/lock/session-unit-[0-9a-f]{12}\\.lock, pid ${process.pid}: S-9 implement\\)`,
      ),
    );
  } finally {
    lock.release();
  }
  unchanged(root, head);
});

test('applyMigration refuses on a work tree that is not clean, or a HEAD that is not origin/main', async () => {
  const { root, head } = backlog();
  writeFileSync(join(root, 'stray.md'), 'x\n');
  await assert.rejects(
    applyMigration(root, { steps: STEPS, message: 'migrate' }),
    /^Error: migration refused: the backlog's work tree is not clean \(\?\? stray\.md\)/,
  );
  git(root, 'add', 'stray.md');
  git(root, 'commit', '-q', '-m', 'stray');
  await assert.rejects(
    applyMigration(root, { steps: STEPS, message: 'migrate' }),
    new RegExp(
      `^Error: migration refused: the backlog's HEAD \\(\\w{7}\\) is not origin/main \\(${head.slice(0, 7)}\\)`,
    ),
  );
});
