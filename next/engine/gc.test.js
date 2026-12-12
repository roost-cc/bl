/**
 * The sweep of `bl gc` (`next/engine/gc.js`, F-206 D6), on a backlog of `prepareBacklog` with the
 * repo `web`: two stories, each with a worktree at `<worktrees>/<branch>/web` and two entries in
 * `.bl/tmp/`. The first story is superseded (closed), the second stays a draft (open).
 */

import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import fs, {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { syncBuiltinESMExports } from 'module';
import { dirname, join } from 'path';
import { itemLockPath, sessionLockPath } from '../lib/lock.js';
import { STAGING_DIR, itemStagingName } from '../lib/staging.js';
import { STATE } from '../store/item-json.js';
import { itemDir } from '../store/items.js';
import { storeWrite } from '../store/write.js';
import { typeDirReads, typeDirs } from '../test/helpers/dir-reads.js';
import { git } from '../test/helpers/git.js';
import { holdLock } from '../test/helpers/hold-lock.js';
import { prepareBacklog } from '../test/helpers/prepare-backlog.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { sizeOf, sweep } from './gc.js';

/**
 * The backlog: the closed story `closed` and the open story `open`, each with a clean worktree and
 * the entries `agent-<id>-abc123/` (a directory with one file) and `agent-<id>.events.jsonl`.
 */
async function sweepBacklog() {
  const b = await prepareBacklog({ stories: 2 });
  const [closed, open] = b.ids;
  const main = b.origins.web.path;
  const staging = join(b.ctx.backlogDir, STAGING_DIR);
  mkdirSync(staging, { recursive: true });
  /** @param {string} id */
  const of = (id) => {
    const { branch, worktree } = b.itemOf(id);
    const name = itemStagingName('agent', id);
    return {
      branch,
      worktree: worktree('web'),
      dir: dirname(worktree('web')),
      session: join(staging, `${name}-abc123`),
      events: join(staging, `${name}.events.jsonl`),
    };
  };
  for (const id of b.ids) {
    const item = of(id);
    git(main, 'worktree', 'add', '-q', '-b', item.branch, item.worktree, 'main');
    mkdirSync(item.session);
    writeFileSync(join(item.session, 'prompt.md'), 'a prompt\n');
    writeFileSync(item.events, '{}\n');
  }
  await storeWrite(b.ctx, { message: 'chore: supersede' }, (w) => {
    w.state(closed, { status: 'superseded', run: 'idle' });
    return [];
  });
  return { ...b, main, closed: { id: closed, ...of(closed) }, open: { id: open, ...of(open) } };
}

/** Whether each of the item's paths is still there: its entries, its worktree and its directory. */
const left = (/** @type {{ session: string, events: string, worktree: string, dir: string }} */ item) =>
  [item.session, item.events, item.worktree, item.dir].map((path) => existsSync(path));

/** The directory of the item `id`, as an absolute path. */
const dirOf = (/** @type {any} */ b, /** @type {string} */ id) => join(b.ctx.backlogDir, itemDir(b.ctx, id).path);

/** The commit and the status of the backlog repo. */
const backlogState = (/** @type {{ backlogDir: string }} */ ctx) => [
  git(ctx.backlogDir, 'rev-parse', 'HEAD'),
  git(ctx.backlogDir, 'status', '--porcelain'),
];

test('sizeOf counts a symlink, never its target; a missing path is 0', () => {
  const root = mkTempDir('bl-gc-size-');
  const tree = join(root, 'tree');
  mkdirSync(join(tree, 'sub'), { recursive: true });
  writeFileSync(join(tree, 'a'), 'abc');
  writeFileSync(join(tree, 'sub', 'b'), 'de');
  const big = join(root, 'big');
  writeFileSync(big, Buffer.alloc(100_000));
  symlinkSync(big, join(tree, 'link'));
  assert.equal(sizeOf(tree), 5 + big.length);
  assert.equal(sizeOf(join(root, 'gone')), 0);
  assert.equal(sizeOf(big), 100_000);
});

test('the sweep with dryRun gives one would_remove record per path of a closed item, with its bytes, and removes nothing', async () => {
  const b = await sweepBacklog();
  const before = backlogState(b.ctx);
  const { closed } = b;
  const bytes = sizeOf(closed.worktree);
  assert.ok(bytes > 0);
  assert.deepEqual(sweep(b.ctx, { dryRun: true }), [
    { item_id: closed.id, path: closed.session, action: 'would_remove', reason: null, bytes: 9 },
    { item_id: closed.id, path: closed.events, action: 'would_remove', reason: null, bytes: 3 },
    { item_id: closed.id, path: closed.worktree, action: 'would_remove', reason: null, bytes },
  ]);
  assert.deepEqual(left(closed), [true, true, true, true]);
  assert.deepEqual(left(b.open), [true, true, true, true]);
  assert.deepEqual(backlogState(b.ctx), before);
});

test('the sweep removes the entries and the clean worktree of a closed item with git, its empty directory, and prunes; it deletes no branch and writes no backlog file', async () => {
  const b = await sweepBacklog();
  const before = backlogState(b.ctx);
  const { closed, open } = b;
  // A worktree record whose directory is gone: only `git worktree prune` drops it.
  const stale = join(mkTempDir('bl-gc-stale-'), 'wt');
  git(b.main, 'worktree', 'add', '-q', '-b', 'stale', stale, 'main');
  rmSync(stale, { recursive: true });
  const bytes = sizeOf(closed.worktree);
  assert.deepEqual(sweep(b.ctx, { dryRun: false }), [
    { item_id: closed.id, path: closed.session, action: 'removed', reason: null, bytes: 9 },
    { item_id: closed.id, path: closed.events, action: 'removed', reason: null, bytes: 3 },
    { item_id: closed.id, path: closed.worktree, action: 'removed', reason: null, bytes },
  ]);
  assert.deepEqual(left(closed), [false, false, false, false]);
  assert.deepEqual(left(open), [true, true, true, true], 'the open item is not touched');
  const list = git(b.main, 'worktree', 'list', '--porcelain');
  assert.ok(!list.includes(closed.worktree), list);
  assert.ok(!list.includes(stale), 'git worktree prune ran');
  assert.ok(list.includes(open.worktree), list);
  assert.notEqual(git(b.main, 'branch', '--list', closed.branch), '', 'the branch stays');
  assert.deepEqual(backlogState(b.ctx), before);
  assert.deepEqual(sweep(b.ctx, { dryRun: false }), [], 'nothing is left');
});

test('the sweep keeps the worktree of a closed item with an uncommitted change', async () => {
  const b = await sweepBacklog();
  const { closed } = b;
  writeFileSync(join(closed.worktree, 'u'), 'work\n');
  const bytes = sizeOf(closed.worktree);
  const records = sweep(b.ctx, { dryRun: false });
  assert.deepEqual(records.at(-1), {
    item_id: closed.id,
    path: closed.worktree,
    action: 'kept',
    reason: 'uncommitted changes',
    bytes,
  });
  assert.deepEqual(
    records.slice(0, -1).map(({ action }) => action),
    ['removed', 'removed'],
  );
  assert.deepEqual(left(closed), [false, false, true, true]);
});

// Each kind of uncommitted change, under each `status.showUntrackedFiles`: the sweep keeps the worktree.
for (const show of ['no', 'normal', 'all']) {
  for (const [kind, change] of /** @type {const} */ ([
    ['an untracked file', (/** @type {string} */ wt) => writeFileSync(join(wt, 'notes.txt'), 'work\n')],
    [
      'an untracked file in a new directory',
      (/** @type {string} */ wt) => {
        mkdirSync(join(wt, 'new'));
        writeFileSync(join(wt, 'new', 'notes.txt'), 'work\n');
      },
    ],
    [
      'a changed tracked file',
      (/** @type {string} */ wt) => writeFileSync(join(wt, git(wt, 'ls-files').split('\n')[0]), 'changed\n'),
    ],
  ])) {
    test(`the sweep keeps a worktree with ${kind} when status.showUntrackedFiles is ${show}`, async () => {
      const b = await sweepBacklog();
      const { closed } = b;
      git(b.main, 'config', 'status.showUntrackedFiles', show);
      change(closed.worktree);
      const records = sweep(b.ctx, { dryRun: false });
      assert.deepEqual(
        records.map(({ path, action, reason }) => [path, action, reason]),
        [
          [closed.session, 'removed', null],
          [closed.events, 'removed', null],
          [closed.worktree, 'kept', 'uncommitted changes'],
        ],
      );
      assert.deepEqual(left(closed), [false, false, true, true]);
    });
  }
}

// A regular file or a symlink (to an empty directory) where the item's directory `<worktrees>/<branch>` goes.
for (const [kind, make] of /** @type {const} */ ([
  ['a regular file', (/** @type {string} */ dir) => writeFileSync(dir, 'x')],
  ['a symlink', (/** @type {string} */ dir) => symlinkSync(mkTempDir('bl-gc-target-'), dir)],
])) {
  test(`the sweep leaves ${kind} at the item's directory, with no record`, async () => {
    const b = await sweepBacklog();
    const { closed } = b;
    git(b.main, 'worktree', 'remove', closed.worktree);
    rmSync(closed.dir, { recursive: true });
    make(closed.dir);
    assert.deepEqual(
      sweep(b.ctx, { dryRun: false }).map(({ path, action }) => [path, action]),
      [
        [closed.session, 'removed'],
        [closed.events, 'removed'],
      ],
    );
    assert.ok(lstatSync(closed.dir), 'it stays');
  });
}

test('the sweep leaves a file that is not a worktree at the path of a worktree, and its directory, with no record', async () => {
  const b = await sweepBacklog();
  const { closed } = b;
  git(b.main, 'worktree', 'remove', closed.worktree);
  writeFileSync(closed.worktree, 'not a worktree\n');
  assert.deepEqual(
    sweep(b.ctx, { dryRun: false }).map(({ path, action }) => [path, action]),
    [
      [closed.session, 'removed'],
      [closed.events, 'removed'],
    ],
  );
  assert.deepEqual(left(closed), [false, false, true, true]);
});

// A live process holds an item by its item lock (a flow) or by its session lock (a live `bl resume`).
for (const [lockName, lockPath] of /** @type {const} */ ([
  ['item lock', itemLockPath],
  ['session lock', sessionLockPath],
])) {
  test(`the sweep keeps a closed item whose ${lockName} a live process holds with one record, and removes nothing of it`, async () => {
    const b = await sweepBacklog();
    const { closed } = b;
    const lock = holdLock(lockPath(b.ctx.backlogDir, closed.id));
    try {
      assert.deepEqual(sweep(b.ctx, { dryRun: false }), [
        { item_id: closed.id, path: null, action: 'kept', reason: `held by process ${process.pid}`, bytes: 0 },
      ]);
    } finally {
      lock.release();
    }
    assert.deepEqual(left(closed), [true, true, true, true]);
  });
}

// Each read that decides the sweep, failing for the second closed item: the sweep throws before
// it removes the first item's paths.
for (const [what, breakRead] of /** @type {const} */ ([
  [
    'whose state.json does not parse',
    (/** @type {any} */ b, /** @type {string} */ id) =>
      writeFileSync(join(b.ctx.backlogDir, itemDir(b.ctx, id).path, 'state.json'), '<<<<<<< conflict\n'),
  ],
  [
    'whose item lock cannot be read',
    (/** @type {any} */ b, /** @type {string} */ id) => {
      const path = itemLockPath(b.ctx.backlogDir, id);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, '');
      chmodSync(path, 0o000);
    },
  ],
  [
    'whose staging entries cannot be listed',
    (/** @type {any} */ b) => chmodSync(join(b.ctx.backlogDir, STAGING_DIR), 0o300),
  ],
])) {
  test(`an item ${what} stops the sweep before it removes anything`, async () => {
    const b = await sweepBacklog();
    const { closed, open } = b;
    await storeWrite(b.ctx, { message: 'chore: supersede' }, (w) => {
      w.state(open.id, { status: 'superseded', run: 'idle' });
      return [];
    });
    breakRead(b, open.id);
    try {
      assert.throws(() => sweep(b.ctx, { dryRun: false }));
    } finally {
      chmodSync(join(b.ctx.backlogDir, STAGING_DIR), 0o700);
    }
    assert.deepEqual(left(closed), [true, true, true, true]);
    assert.deepEqual(left(open), [true, true, true, true]);
  });
}

test('the sweep builds no record: it sweeps a closed item whose attributes.json does not parse, and leaves an open one (S-2109)', async () => {
  const b = await sweepBacklog();
  const { closed, open } = b;
  // An attributes.json that does not parse makes every build of the item's record fail.
  for (const { id } of [closed, open]) {
    writeFileSync(join(b.ctx.backlogDir, itemDir(b.ctx, id).path, 'attributes.json'), '{');
  }
  assert.deepEqual(
    sweep(b.ctx, { dryRun: false }).map(({ item_id, path, action }) => [item_id, path, action]),
    [
      [closed.id, closed.session, 'removed'],
      [closed.id, closed.events, 'removed'],
      [closed.id, closed.worktree, 'removed'],
    ],
  );
  assert.deepEqual(left(closed), [false, false, false, false]);
  assert.deepEqual(left(open), [true, true, true, true]);
});

test("the sweep reads each type's directory once, however many closed items it sweeps (S-2109)", async (t) => {
  const b = await sweepBacklog();
  await storeWrite(b.ctx, { message: 'chore: supersede' }, (w) => {
    w.state(b.open.id, { status: 'superseded', run: 'idle' });
    return [];
  });
  const dirReads = typeDirReads(t, b.ctx);
  const records = sweep(b.ctx, { dryRun: false });
  assert.deepEqual(dirReads(), typeDirs(b.ctx));
  assert.deepEqual(
    records.map(({ item_id, action }) => [item_id, action]),
    [b.closed.id, b.open.id].flatMap((id) => Array.from({ length: 3 }, () => [id, 'removed'])),
  );
});

// During the removals of the first closed item, a process takes the second one (by its item lock or
// its session lock), a flow reopens it, or its item lock or its `state.json` becomes one that cannot
// be read. The sweep reads the second item's holder and `state.json` again before its removals: it
// keeps the item with one record, gives it no record because it is open, or gives one failed record.
const HELD = [['kept', new RegExp(`^held by process ${process.pid}$`)]];
for (const [what, take, expected] of /** @type {const} */ ([
  [
    'whose item lock a process takes',
    (/** @type {any} */ b, /** @type {string} */ id) => holdLock(itemLockPath(b.ctx.backlogDir, id)),
    HELD,
  ],
  [
    'whose session lock a process takes',
    (/** @type {any} */ b, /** @type {string} */ id) => holdLock(sessionLockPath(b.ctx.backlogDir, id)),
    HELD,
  ],
  [
    'that a flow reopens',
    (/** @type {any} */ b, /** @type {string} */ id) => {
      const path = join(b.ctx.backlogDir, itemDir(b.ctx, id).path, 'state.json');
      writeFileSync(path, `${JSON.stringify({ status: 'draft', run: 'idle' })}\n`);
      return { release: () => {} };
    },
    [],
  ],
  [
    'whose item lock becomes unreadable',
    (/** @type {any} */ b, /** @type {string} */ id) => {
      const path = itemLockPath(b.ctx.backlogDir, id);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, '');
      chmodSync(path, 0o000);
      return { release: () => chmodSync(path, 0o600) };
    },
    [['failed', /EACCES/]],
  ],
  [
    'whose state.json is removed',
    (/** @type {any} */ b, /** @type {string} */ id) => {
      unlinkSync(join(dirOf(b, id), STATE));
      return { release: () => {} };
    },
    [['failed', /state\.json is not there/]],
  ],
  [
    'whose directory is renamed',
    (/** @type {any} */ b, /** @type {string} */ id) => {
      renameSync(dirOf(b, id), `${dirOf(b, id)}-renamed`);
      return { release: () => {} };
    },
    [['failed', /state\.json is not there/]],
  ],
  [
    'whose state.json no longer parses',
    (/** @type {any} */ b, /** @type {string} */ id) => {
      writeFileSync(join(dirOf(b, id), STATE), '<<<<<<< conflict\n');
      return { release: () => {} };
    },
    [['failed', /state\.json: json: /]],
  ],
])) {
  test(`an item ${what} during the sweep keeps its paths, and the earlier removals keep their records`, async () => {
    const b = await sweepBacklog();
    const { closed, open } = b;
    await storeWrite(b.ctx, { message: 'chore: supersede' }, (w) => {
      w.state(open.id, { status: 'superseded', run: 'idle' });
      return [];
    });
    const rm = fs.rmSync;
    /** @type {{ release: () => void } | null} */
    let taken = null;
    mock.method(fs, 'rmSync', (/** @type {string} */ path, /** @type {any} */ options) => {
      taken ??= take(b, open.id);
      return rm(path, options);
    });
    syncBuiltinESMExports();
    let records;
    try {
      records = sweep(b.ctx, { dryRun: false });
    } finally {
      mock.restoreAll();
      syncBuiltinESMExports();
      taken?.release();
    }
    assert.ok(taken, 'the first item had a removal');
    assert.deepEqual(
      records.slice(0, 3).map(({ item_id, path, action }) => [item_id, path, action]),
      [
        [closed.id, closed.session, 'removed'],
        [closed.id, closed.events, 'removed'],
        [closed.id, closed.worktree, 'removed'],
      ],
    );
    const rest = records.slice(3);
    assert.deepEqual(
      rest.map(({ item_id, path, action, bytes }) => [item_id, path, action, bytes]),
      expected.map(([action]) => [open.id, null, action, 0]),
    );
    rest.forEach(({ reason }, i) => assert.match(/** @type {string} */ (reason), expected[i][1]));
    assert.deepEqual(left(open), [true, true, true, true], 'nothing of the second item is removed');
  });
}

test('a removal that fails gives a failed record, and the sweep goes on', async () => {
  const b = await sweepBacklog();
  const { closed } = b;
  // A directory whose files cannot be deleted: the removal of the session directory fails.
  const locked = join(closed.session, 'locked');
  mkdirSync(locked);
  writeFileSync(join(locked, 'f'), 'x');
  chmodSync(locked, 0o500);
  try {
    const records = sweep(b.ctx, { dryRun: false });
    assert.deepEqual(
      records.map(({ path, action }) => [path, action]),
      [
        [closed.session, 'failed'],
        [closed.events, 'removed'],
        [closed.worktree, 'removed'],
      ],
    );
    assert.match(/** @type {string} */ (records[0].reason), /EACCES/);
    assert.equal(records[0].bytes, 10);
  } finally {
    chmodSync(locked, 0o700);
  }
  assert.deepEqual(left(closed), [true, false, false, false]);
});
