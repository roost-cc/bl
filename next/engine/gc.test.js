/**
 * The sweep of `bl gc` (`next/engine/gc.js`, F-206 D6), on a backlog of `prepareBacklog` with the
 * repo `web`: two stories, each with a worktree at `<worktrees>/<branch>/web` and two entries in
 * `.bl/tmp/`. The first story is superseded (closed), the second stays a draft (open).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { dirname, join } from 'path';
import { itemLockPath, sessionLockPath } from '../lib/lock.js';
import { STAGING_DIR, itemStagingName } from '../lib/staging.js';
import { ATTRIBUTES, STATE } from '../store/item-json.js';
import { itemDir } from '../store/items.js';
import { storeWrite } from '../store/write.js';
import { replaceBuiltin, typeDirReads, typeDirs } from '../test/helpers/dir-reads.js';
import { git } from '../test/helpers/git.js';
import { holdLock } from '../test/helpers/hold-lock.js';
import { prepareBacklog } from '../test/helpers/prepare-backlog.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { sizeOf, sweep } from './gc.js';

/** Close the item `id`: its status becomes `superseded`. */
const supersede = (/** @type {{ ctx: any }} */ b, /** @type {string} */ id) =>
  storeWrite(b.ctx, { message: 'chore: supersede' }, (w) => {
    w.state(id, { status: 'superseded', run: 'idle' });
    return [];
  });

/**
 * The backlog: the closed story `closed` and the open story `open`, each with a clean worktree and
 * the entries `agent-<id>-abc123/` (a directory with one file) and `agent-<id>.events.jsonl`.
 * `removable` holds the paths of an item that the sweep removes, in the order of the sweep, and
 * `openState` the text of the `state.json` of the open story.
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
    const session = join(staging, `${name}-abc123`);
    const events = join(staging, `${name}.events.jsonl`);
    return {
      branch,
      worktree: worktree('web'),
      dir: dirname(worktree('web')),
      session,
      events,
      removable: [session, events, worktree('web')],
    };
  };
  for (const id of b.ids) {
    const item = of(id);
    git(main, 'worktree', 'add', '-q', '-b', item.branch, item.worktree, 'main');
    mkdirSync(item.session);
    writeFileSync(join(item.session, 'prompt.md'), 'a prompt\n');
    writeFileSync(item.events, '{}\n');
  }
  const openState = readFileSync(join(dirOf(b, open), STATE), 'utf8');
  await supersede(b, closed);
  return { ...b, main, openState, closed: { id: closed, ...of(closed) }, open: { id: open, ...of(open) } };
}

/** Whether each of the item's paths is still there: its entries, its worktree and its directory. */
const left = (/** @type {{ removable: string[], dir: string }} */ item) =>
  [...item.removable, item.dir].map((path) => existsSync(path));

/** The directory of the item `id`, as an absolute path. */
const dirOf = (/** @type {any} */ b, /** @type {string} */ id) => join(b.ctx.backlogDir, itemDir(b.ctx, id).path);

/** Write `text` as the `state.json` of the item `id`. */
const writeState = (/** @type {any} */ b, /** @type {string} */ id, /** @type {string} */ text) =>
  writeFileSync(join(dirOf(b, id), STATE), text);

/**
 * The `removed` records of the item's paths, in the order in which the sweep removes them, as
 * `[item_id, path, action]`.
 */
const removed = (/** @type {{ id: string, removable: string[] }} */ item) =>
  item.removable.map((path) => [item.id, path, 'removed']);

/**
 * A change that makes a read of the sweep fail for the item `id`, or changes what the read gives.
 * It gives the test `t` the step that undoes the change, when the end of the test needs one.
 * @typedef {(t: import('node:test').TestContext, b: any, id: string) => void} Change
 */

/** Make the item's lock at `lockPath` one that cannot be read. */
const unreadableLock =
  (/** @type {(backlogDir: string, id: string) => string} */ lockPath) => /** @type {Change} */ (t, b, id) => {
    const path = lockPath(b.ctx.backlogDir, id);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '');
    chmodSync(path, 0o000);
    t.after(() => chmodSync(path, 0o600));
  };

/** Make the directory of the item's type one that can be searched and cannot be read. */
const unreadableTypeDir = /** @type {Change} */ (t, b, id) => {
  const dir = dirname(dirOf(b, id));
  chmodSync(dir, 0o300);
  t.after(() => chmodSync(dir, 0o700));
};

/**
 * Move the item's directory out of its type's directory, and put a link to it at its path. With
 * `reopen`, the moved item is open.
 */
const linked = (/** @type {boolean} */ reopen) => /** @type {Change} */ (_t, b, id) => {
  const dir = dirOf(b, id);
  const moved = join(b.ctx.backlogDir, 'moved');
  if (reopen) writeState(b, id, b.openState);
  renameSync(dir, moved);
  symlinkSync(moved, dir);
};

/** Make the change `change` just after the sweep's read of the directory of the item's type. */
const afterListing = (/** @type {Change} */ change) => /** @type {Change} */ (t, b, id) => {
  const dir = dirname(dirOf(b, id));
  let made = false;
  replaceBuiltin(t, fs, 'readdirSync', (readdir, path, ...rest) => {
    const entries = readdir(path, ...rest);
    if (!made && String(path) === dir) {
      made = true;
      change(t, b, id);
    }
    return entries;
  });
};

/**
 * Run the sweep, and make the change `change` for the item `id` at the sweep's first removal.
 * @param {import('node:test').TestContext} t
 * @param {any} b
 * @param {Change} change
 * @param {string} id
 */
function sweepChanged(t, b, change, id) {
  let made = false;
  replaceBuiltin(t, fs, 'rmSync', (rm, ...args) => {
    if (!made) {
      made = true;
      change(t, b, id);
    }
    return rm(...args);
  });
  const records = sweep(b.ctx, { dryRun: false });
  assert.ok(made, 'the first item had a removal');
  return records;
}

/**
 * Each `state.json` that the sweep cannot read: what it is, the change that makes it, and the error.
 * @type {Array<[string, Change, RegExp]>}
 */
const STATE_FAULTS = [
  ['does not parse', (_t, b, id) => writeState(b, id, '<<<<<<< conflict\n'), /state\.json: json: /],
  ['is not there', (_t, b, id) => unlinkSync(join(dirOf(b, id), STATE)), /state\.json is not there/],
  ['has the wrong shape', (_t, b, id) => writeState(b, id, '[]\n'), /state\.json: /],
];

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
for (const [what, breakRead, reason] of /** @type {Array<[string, Change, RegExp]>} */ ([
  ...STATE_FAULTS.map(([what, change, reason]) => [`whose state.json ${what}`, change, reason]),
  ['whose item lock cannot be read', unreadableLock(itemLockPath), /EACCES/],
  ['whose session lock cannot be read', unreadableLock(sessionLockPath), /EACCES/],
  ['whose type directory cannot be read', unreadableTypeDir, /EACCES/],
  [
    'whose directory becomes a link to the moved item after the read of its type directory',
    afterListing(linked(false)),
    /is no longer a directory$/,
  ],
  [
    'whose directory becomes a link to the moved item, now open, after the read of its type directory',
    afterListing(linked(true)),
    /is no longer a directory$/,
  ],
  [
    'whose staging entries cannot be listed',
    (t, b) => {
      const staging = join(b.ctx.backlogDir, STAGING_DIR);
      chmodSync(staging, 0o300);
      t.after(() => chmodSync(staging, 0o700));
    },
    /EACCES/,
  ],
  [
    // The read for the first closed item succeeds: the sweep must not remove that item's paths yet.
    'whose staging entries cannot be listed, after the read for the first item,',
    (t, b) => {
      const staging = join(b.ctx.backlogDir, STAGING_DIR);
      let reads = 0;
      replaceBuiltin(t, fs, 'readdirSync', (readdir, path, ...rest) => {
        if (String(path) === staging && ++reads === 2) throw new Error('the second read of .bl/tmp/');
        return readdir(path, ...rest);
      });
    },
    /: the second read of \.bl\/tmp\/$/,
  ],
  [
    // The backlog has one repo, so the second read of `worktrees` is for the second item's context.
    'whose repo context cannot be made',
    (_t, b) => {
      const { config } = b.ctx;
      let reads = 0;
      const scope = (/** @type {any[]} */ ...args) => {
        const values = config.scope(...args);
        return Object.create(values, {
          worktrees: {
            get() {
              if (++reads === 2) throw new Error('the second read of worktrees');
              return values.worktrees;
            },
          },
        });
      };
      b.ctx = { ...b.ctx, config: { ...config, scope } };
    },
    /: the second read of worktrees$/,
  ],
])) {
  test(`an item ${what} stops the sweep before it removes anything`, async (t) => {
    const b = await sweepBacklog();
    const { closed, open } = b;
    await supersede(b, open.id);
    breakRead(t, b, open.id);
    assert.throws(() => sweep(b.ctx, { dryRun: false }), reason);
    assert.deepEqual(left(closed), [true, true, true, true]);
    assert.deepEqual(left(open), [true, true, true, true]);
  });
}

test('the sweep builds no record: it sweeps a closed item whose attributes.json does not parse, and leaves an open one (S-2109)', async () => {
  const b = await sweepBacklog();
  const { closed, open } = b;
  // An attributes.json that does not parse makes every build of the item's record fail.
  for (const { id } of [closed, open]) {
    writeFileSync(join(dirOf(b, id), ATTRIBUTES), '{');
  }
  assert.deepEqual(
    sweep(b.ctx, { dryRun: false }).map(({ item_id, path, action }) => [item_id, path, action]),
    removed(closed),
  );
  assert.deepEqual(left(closed), [false, false, false, false]);
  assert.deepEqual(left(open), [true, true, true, true]);
});

test("the sweep reads each type's directory once, however many closed items it sweeps (S-2109)", async (t) => {
  const b = await sweepBacklog();
  await supersede(b, b.open.id);
  const dirReads = typeDirReads(t, b.ctx);
  const records = sweep(b.ctx, { dryRun: false });
  assert.deepEqual(dirReads(), typeDirs(b.ctx));
  assert.deepEqual(
    records.map(({ item_id, path, action }) => [item_id, path, action]),
    [...removed(b.closed), ...removed(b.open)],
  );
});

// During the removals of the first closed item, a process takes the second one (by its item lock or
// its session lock), a flow reopens it, its item lock or its `state.json` becomes one that cannot
// be read, or its directory is no longer there or no longer a directory. The sweep reads the second
// item's holder and `state.json` again before its removals: it keeps the item with one record, gives
// it no record because it is open, or gives one failed record.
const HELD = [['kept', new RegExp(`^held by process ${process.pid}$`)]];
/** Hold the item's lock at `lockPath` from this process. */
const heldLock =
  (/** @type {(backlogDir: string, id: string) => string} */ lockPath) => /** @type {Change} */ (t, b, id) => {
    const lock = holdLock(lockPath(b.ctx.backlogDir, id));
    t.after(() => lock.release());
  };
const NO_DIRECTORY = [['failed', /is no longer a directory$/]];
for (const [what, take, expected] of /** @type {Array<[string, Change, Array<[string, RegExp]>]>} */ ([
  ['whose item lock a process takes', heldLock(itemLockPath), HELD],
  ['whose session lock a process takes', heldLock(sessionLockPath), HELD],
  ['that a flow reopens', (_t, b, id) => writeState(b, id, b.openState), []],
  ['whose item lock becomes unreadable', unreadableLock(itemLockPath), [['failed', /EACCES/]]],
  ...STATE_FAULTS.map(([what, change, reason]) => [`whose state.json ${what}`, change, [['failed', reason]]]),
  ['whose directory is renamed', (_t, b, id) => renameSync(dirOf(b, id), `${dirOf(b, id)}-renamed`), NO_DIRECTORY],
  ['whose directory becomes a link to the moved item', linked(false), NO_DIRECTORY],
  ['whose directory becomes a link to the moved item, now open,', linked(true), NO_DIRECTORY],
  [
    // The check of the path finds nothing there: a link that comes after the check changes nothing.
    'whose directory is moved, with a link to it at its path after the check of the path,',
    (t, b, id) => {
      const dir = dirOf(b, id);
      const moved = join(b.ctx.backlogDir, 'moved');
      renameSync(dir, moved);
      let made = false;
      replaceBuiltin(t, fs, 'lstatSync', (lstat, path, ...rest) => {
        const stats = lstat(path, ...rest);
        if (!made && String(path) === dir) {
          made = true;
          symlinkSync(moved, dir);
        }
        return stats;
      });
    },
    NO_DIRECTORY,
  ],
  ['whose type directory becomes one that cannot be read', unreadableTypeDir, [['failed', /EACCES/]]],
  [
    // The `state.json` at the item's path is a link to a file inside the backlog.
    'whose type directory becomes a link to a place outside the backlog',
    (_t, b, id) => {
      const dir = dirOf(b, id);
      const state = join(b.ctx.backlogDir, 'closed-state');
      copyFileSync(join(dir, STATE), state);
      const outside = join(mkTempDir('bl-gc-outside-'), 'moved');
      renameSync(dirname(dir), outside);
      symlinkSync(outside, dirname(dir));
      unlinkSync(join(dir, STATE));
      symlinkSync(state, join(dir, STATE));
    },
    [['failed', /is not inside the backlog/]],
  ],
])) {
  test(`an item ${what} during the sweep keeps its paths, and the earlier removals keep their records`, async (t) => {
    const b = await sweepBacklog();
    const { closed, open } = b;
    await supersede(b, open.id);
    const records = sweepChanged(t, b, take, open.id);
    const earlier = removed(closed);
    assert.deepEqual(
      records.slice(0, earlier.length).map(({ item_id, path, action }) => [item_id, path, action]),
      earlier,
    );
    const rest = records.slice(earlier.length);
    assert.deepEqual(
      rest.map(({ item_id, path, action, bytes }) => [item_id, path, action, bytes]),
      expected.map(([action]) => [open.id, null, action, 0]),
    );
    rest.forEach(({ reason }, i) => assert.match(/** @type {string} */ (reason), expected[i][1]));
    assert.deepEqual(left(open), [true, true, true, true], 'nothing of the second item is removed');
  });
}

test('a second directory for the id of a closed item, made during the sweep, goes unseen: the item keeps its removals (S-2109, Decision 3)', async (t) => {
  const b = await sweepBacklog();
  const { closed, open } = b;
  await supersede(b, open.id);
  const records = sweepChanged(
    t,
    b,
    (_t, _b, id) => {
      const dir = dirOf(b, id);
      cpSync(dir, `${dir}-second`, { recursive: true });
      writeFileSync(join(`${dir}-second`, STATE), b.openState);
    },
    open.id,
  );
  assert.deepEqual(
    records.map(({ item_id, path, action }) => [item_id, path, action]),
    [...removed(closed), ...removed(open)],
  );
});

test('an item lock that cannot be read, of an open item with an active run, does not stop the sweep (S-2109, Decision 2)', async (t) => {
  const b = await sweepBacklog();
  const { closed, open } = b;
  await storeWrite(b.ctx, { message: 'chore: an active run' }, (w) => {
    w.state(open.id, { ...JSON.parse(b.openState), run: 'active: review' });
    return [];
  });
  unreadableLock(itemLockPath)(t, b, open.id);
  assert.deepEqual(
    sweep(b.ctx, { dryRun: false }).map(({ item_id, path, action }) => [item_id, path, action]),
    removed(closed),
  );
  assert.deepEqual(left(open), [true, true, true, true]);
});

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
