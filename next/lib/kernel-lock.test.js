// Carried from `test/unit/kernel-lock.test.js` (F-135 D4).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeSync, existsSync, linkSync, openSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import fsExt from 'fs-ext';
import { spawnSyncFiles } from './child-stdio.js';
import { adopt, assertHeld, holderFileOf, holderOf, holds, release, tryLock, tryLockOnce } from './kernel-lock.js';
import { git } from '../test/helpers/git.js';
import { holdLock, holdLockInChild } from '../test/helpers/hold-lock.js';
import { spawnToFiles, untilStderrHas } from '../test/helpers/spawn-files.js';
import { mkTempDir } from '../test/helpers/tempdir.js';

const STAMP = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

test('tryLock takes a free lock, writes its PID after it, and release frees it but keeps the file', () => {
  const path = join(mkTempDir('bl-kernel-lock-'), 'x.lock');
  const got = tryLock(path, 'the info line');
  assert.ok('taken' in got, JSON.stringify(got));
  const [pid, at, info, end] = readFileSync(path, 'utf8').split('\n');
  assert.equal(Number(pid), process.pid);
  assert.match(at, STAMP);
  assert.equal(info, 'the info line');
  assert.equal(end, '');
  assert.equal(holderOf(path), process.pid);
  release(got.taken);
  assert.equal(holderOf(path), null, 'free after release');
  assert.equal(existsSync(path), true, 'the lock file stays (D3)');
});

test('tryLock refuses a lock file that is a symlink, a dangling symlink or a file with two links, and changes no file (F-226, R1-17)', () => {
  const dir = mkTempDir('bl-kernel-lock-');
  const notes = join(dir, 'notes.md');
  writeFileSync(notes, "the shop's notes\n");
  symlinkSync(notes, join(dir, 'soft.lock'));
  symlinkSync(join(dir, 'gone.md'), join(dir, 'dangling.lock'));
  linkSync(notes, join(dir, 'hard.lock'));
  const cases = [
    ['soft.lock', /is a symlink: bl locks only a regular file with one link$/],
    ['dangling.lock', /is a symlink: bl locks only a regular file with one link$/],
    ['hard.lock', /is not a regular file with one link: bl locks only such a file$/],
  ];
  for (const [name, message] of cases) {
    assert.throws(() => tryLock(join(dir, name)), { message }, name);
    assert.equal(holds(join(dir, name)), false, name);
  }
  assert.equal(readFileSync(notes, 'utf8'), "the shop's notes\n");
  assert.equal(existsSync(join(dir, 'gone.md')), false);
});

test('tryLock writes only the PID and the time when it has no info line', () => {
  const path = join(mkTempDir('bl-kernel-lock-'), 'x.lock');
  const { taken } = tryLock(path);
  try {
    const lines = readFileSync(path, 'utf8').split('\n');
    assert.equal(lines.length, 3);
    assert.equal(Number(lines[0]), process.pid);
  } finally {
    release(taken);
  }
});

test('tryLock never truncates a lock that another descriptor holds', () => {
  const path = join(mkTempDir('bl-kernel-lock-'), 'x.lock');
  const other = holdLock(path);
  try {
    assert.deepEqual(tryLock(path), { holder: process.pid });
    assert.equal(readFileSync(path, 'utf8'), other.content);
    assert.equal(holderOf(path), process.pid);
  } finally {
    other.release();
  }
  const got = tryLock(path);
  assert.ok('taken' in got, 'free once the other descriptor closed');
  release(got.taken);
});

test('tryLock names a holder that has not written its PID yet as unknown', () => {
  const path = join(mkTempDir('bl-kernel-lock-'), 'x.lock');
  const other = holdLock(path);
  writeFileSync(path, '');
  try {
    assert.deepEqual(tryLock(path), { holder: 'unknown' });
    assert.equal(holderOf(path), 'unknown');
  } finally {
    other.release();
  }
});

// A check (`holderOf`) of a free lock holds it shared for an instant. A take in
// that instant tried once and failed, so `bl run` could refuse an item that only
// `bl stop` polled (F-152 fix-tests round 4). Here a child holds the shared lock
// for 300 ms, as a check that the scheduler stops would.
test('take_retries_while_a_check_holds_the_lock: a check does not refuse a take or another check', async () => {
  const path = join(mkTempDir('bl-kernel-lock-'), 'x.lock');
  writeFileSync(path, '');
  const run = spawnToFiles(process.execPath, [
    '--input-type=module',
    '-e',
    `import fsExt from ${JSON.stringify(import.meta.resolve('fs-ext'))};
     import { openSync } from 'node:fs';
     fsExt.flockSync(openSync(process.argv[1], 'r'), 'shnb');
     process.stderr.write('ready\\n');
     setTimeout(() => {}, 300);`,
    path,
  ]);
  await untilStderrHas(run, 'ready');
  assert.equal(run.read().stderr, 'ready\n');
  assert.equal(holderOf(path), null, 'a check finds the lock free while another check holds it');
  const got = tryLock(path);
  assert.ok('taken' in got, JSON.stringify(got));
  release(got.taken);
  assert.equal((await run.closed).status, 0);
});

test('tryLock is re-entrant in one process: only the last release frees the lock', () => {
  const path = join(mkTempDir('bl-kernel-lock-'), 'x.lock');
  const a = tryLock(path);
  const b = tryLock(path);
  assert.equal(b.taken, a.taken, 'the same handle');
  release(b.taken);
  assert.equal(holderOf(path), process.pid, 'still held after the inner release');
  release(a.taken);
  assert.equal(holderOf(path), null);
  release(a.taken);
  assert.equal(holderOf(path), null, 'a release of a freed handle does nothing');
});

test('a release of a freed handle leaves the lock that a later take holds', async () => {
  const path = join(mkTempDir('bl-kernel-lock-'), 'x.lock');
  const old = tryLock(path).taken;
  release(old);
  const now = tryLock(path).taken;
  try {
    release(old);
    assert.equal(holderOf(path), process.pid);
    // Another process sees the lock held too: the later descriptor is still open.
    // The child's holdLock fails at once with EAGAIN, so it ends without holding it.
    await assert.rejects(holdLockInChild(path), /never held/);
  } finally {
    release(now);
  }
  assert.equal(holderOf(path), null);
});

// A release whose close fails leaves the lock live, so this process still
// holds it (F-135 review r1), at the outermost depth and after a nested take.
// The handle names a descriptor that is not open, so the close fails with
// EBADF while the real descriptor keeps the lock.
test('release-keeps-ownership-after-close-failure', () => {
  for (const depth of [1, 2]) {
    const path = join(mkTempDir('bl-kernel-lock-'), 'x.lock');
    const handle = tryLock(path).taken;
    for (let i = 1; i < depth; i += 1) tryLock(path);
    const fd = handle.fd;
    handle.fd = 2 ** 30;
    for (let i = 1; i < depth; i += 1) release(handle);
    assert.throws(() => release(handle), { code: 'EBADF' }, `depth ${depth}`);
    assert.equal(holds(path), true, `depth ${depth}: holds() after the failed close`);
    assert.equal(holderOf(path), process.pid, `depth ${depth}`);
    // A descriptor of its own finds the lock taken: the real one still holds it.
    const other = openSync(path, 'r');
    try {
      assert.throws(() => fsExt.flockSync(other, 'exnb'), { code: 'EAGAIN' }, `depth ${depth}: the lock is live`);
    } finally {
      closeSync(other);
    }
    handle.fd = fd;
    release(handle);
    assert.equal(holds(path), false, `depth ${depth}: a later release frees it`);
    assert.equal(holderOf(path), null, `depth ${depth}`);
  }
});

// Once the descriptor has closed, a release ends this process's ownership even
// when it meets an error (F-135 review r2). `fail(handle)` sets the error up
// just before the last release, at the outermost depth and after a nested
// take; then every query agrees that the lock is free, and both takes get it.
function assertReleaseClearsOwnership(fail) {
  for (const depth of [1, 2]) {
    const what = `depth ${depth}`;
    const path = join(mkTempDir('bl-kernel-lock-'), 'x.lock');
    const handle = tryLock(path).taken;
    for (let i = 1; i < depth; i += 1) tryLock(path);
    for (let i = 1; i < depth; i += 1) release(handle);
    const error = fail(handle);
    if (error) assert.throws(() => release(handle), error, what);
    else release(handle);
    assert.equal(holds(path), false, `${what}: holds`);
    assert.equal(holderOf(path), null, `${what}: holderOf`);
    assert.equal(holderFileOf(path), null, `${what}: holderFileOf`);
    const once = tryLockOnce(path);
    assert.ok('taken' in once, `${what}: tryLockOnce ${JSON.stringify(once)}`);
    release(once.taken);
    const again = tryLock(path);
    assert.ok('taken' in again, `${what}: tryLock ${JSON.stringify(again)}`);
    release(again.taken);
    assert.equal(holderOf(path), null, `${what}: free at the end`);
  }
}

// The descriptor was closed before the release: the close fails with EBADF.
test('release_clears_ownership_when_descriptor_is_closed', () => {
  assertReleaseClearsOwnership((handle) => {
    closeSync(handle.fd);
    return { code: 'EBADF' };
  });
});

// The handle's fields throw on a second read, so any read after the close fails.
test('release-clears-ownership-after-post-close-error', () => {
  assertReleaseClearsOwnership((handle) => {
    for (const field of ['path', 'fd']) {
      const value = handle[field];
      let reads = 0;
      Object.defineProperty(handle, field, {
        configurable: true,
        get() {
          reads += 1;
          if (reads > 1) throw new Error(`a second read of ${field}`);
          return value;
        },
      });
    }
    return null;
  });
});

test('tryLockOnce refuses a lock this process holds with its own PID, and takes a free one', () => {
  const path = join(mkTempDir('bl-kernel-lock-'), 'x.lock');
  const a = tryLockOnce(path);
  assert.ok('taken' in a, JSON.stringify(a));
  assert.deepEqual(tryLockOnce(path), { holder: process.pid });
  release(a.taken);
  assert.equal(holderOf(path), null, 'the refusal added no depth');
  const other = holdLock(path);
  try {
    assert.deepEqual(tryLockOnce(path), { holder: process.pid }, 'another descriptor in this process');
  } finally {
    other.release();
  }
});

test('assertHeld returns while this process holds the lock and throws naming the lock otherwise', () => {
  const path = join(mkTempDir('bl-kernel-lock-'), 'x.lock');
  assert.throws(
    () => assertHeld(path, 'the x lock', 'ctx'),
    (e) => e.message === `ctx: this process does not hold the x lock ${path}`,
  );
  const a = tryLock(path);
  try {
    assert.doesNotThrow(() => assertHeld(path, 'the x lock', 'ctx'));
  } finally {
    release(a.taken);
  }
  const other = holdLock(path);
  try {
    assert.throws(() => assertHeld(path, 'the x lock', 'ctx'), /does not hold the x lock/, 'another descriptor');
  } finally {
    other.release();
  }
});

test('holderOf creates no file for a missing lock', () => {
  const path = join(mkTempDir('bl-kernel-lock-'), 'missing.lock');
  assert.equal(holderOf(path), null);
  assert.equal(existsSync(path), false);
});

test('a holder killed with SIGKILL leaves a lock that the next tryLock takes at once', async () => {
  const path = join(mkTempDir('bl-kernel-lock-'), 'x.lock');
  const child = await holdLockInChild(path);
  assert.deepEqual(tryLock(path), { holder: child.pid });
  await child.kill('SIGKILL');
  const got = tryLock(path);
  assert.ok('taken' in got, JSON.stringify(got));
  release(got.taken);
});

test('adopt registers a descriptor open on the lock file, and refuses any other', () => {
  const dir = mkTempDir('bl-kernel-lock-');
  const path = join(dir, 'x.lock');
  const elsewhere = join(dir, 'other.lock');
  writeFileSync(path, '');
  writeFileSync(elsewhere, '');
  const wrong = openSync(elsewhere, 'r');
  try {
    assert.equal(adopt(path, wrong), null, 'a descriptor on another file');
    assert.equal(adopt(path, 987654), null, 'a descriptor that is not open');
    assert.equal(holderOf(path), null, 'nothing registered');
  } finally {
    closeSync(wrong);
  }
  const fd = openSync(path, 'r+');
  const handle = adopt(path, fd);
  assert.deepEqual(handle, { path, fd });
  assert.equal(holderOf(path), process.pid, 'this process holds it now');
  const again = tryLock(path);
  assert.equal(again.taken, handle, 'a take re-enters the adopted handle');
  release(again.taken);
  assert.equal(holderOf(path), process.pid, 'the adopted depth is never released');
});

test('adopt_rejects_unlocked_descriptor_while_another_process_holds_lock: adopt registers only a descriptor that holds the lock', async () => {
  const dir = mkTempDir('bl-kernel-lock-');
  const cases = [
    [
      'an unlocked descriptor on the file while another process holds it',
      async (path) => {
        const holder = await holdLockInChild(path);
        return { fd: openSync(path, 'r+'), holder, end: () => holder.kill() };
      },
      false,
    ],
    [
      'a descriptor on another file',
      async (path) => {
        writeFileSync(`${path}.other`, '');
        return { fd: openSync(`${path}.other`, 'r+') };
      },
      false,
    ],
    ['a descriptor that is not open', async () => ({ fd: 987654 }), false],
    [
      'the locked descriptor a parent passes down (bl side, D5)',
      async (path) => {
        const fd = openSync(path, 'w');
        fsExt.flockSync(fd, 'exnb');
        return { fd };
      },
      true,
    ],
    [
      'a second adoption of a path already adopted',
      async (path) => {
        const fd = openSync(path, 'w');
        fsExt.flockSync(fd, 'exnb');
        assert.ok(adopt(path, fd), 'the first adoption');
        return { fd, adoptedBefore: true };
      },
      false,
    ],
  ];
  for (const [i, [name, arrange, adopted]] of cases.entries()) {
    const path = join(dir, `case${i}.lock`);
    const { fd, holder, end, adoptedBefore } = await arrange(path);
    try {
      const handle = adopt(path, fd);
      assert.equal(handle != null, adopted, name);
      if (holder) assert.equal(holderOf(path), holder.pid, `${name}: the other process still holds it`);
      else if (!adopted && !adoptedBefore) assert.equal(holderOf(path), null, `${name}: nothing registered`);
      else assert.equal(holderOf(path), process.pid, `${name}: this process holds it`);
    } finally {
      await end?.();
    }
  }
});

test('tryLock only opens, takes and records the lock: it never asks git to ignore the file (S-1495)', () => {
  const repo = mkTempDir('bl-kernel-lock-repo-');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'base');
  const exclude = join(repo, '.git', 'info', 'exclude');
  const before = readFileSync(exclude, 'utf8');
  release(tryLock(join(repo, 'x.lock')).taken);
  release(tryLockOnce(join(repo, 'y.lock')).taken);
  assert.equal(readFileSync(exclude, 'utf8'), before, 'info/exclude is unchanged');
  assert.equal(
    git(repo, 'status', '--porcelain', '--untracked-files=all'),
    '?? x.lock\n?? y.lock',
    "a lock file outside .bl/ is the caller's to place",
  );
});

test('an adopted descriptor is close-on-exec, so the process’s own children do not inherit it', () => {
  const dir = mkTempDir('bl-kernel-lock-');
  const path = join(dir, 'x.lock');
  writeFileSync(path, '');
  // A stdio slot reaches the child without close-on-exec, as `bl side` passes the lock (D5).
  const fd = openSync(path, 'r');
  const r = spawnSyncFiles(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { adopt } from ${JSON.stringify(new URL('./kernel-lock.js', import.meta.url).href)};
       import { spawnSync } from 'node:child_process';
       import { fstatSync } from 'node:fs';
       adopt(process.argv[1], 3);
       const probe = spawnSync('sh', ['-c', 'test -e /proc/self/fd/3 || test -e /dev/fd/3 && echo open || echo closed']);
       process.stdout.write(String(probe.stdout).trim() + ' ' + (fstatSync(3) ? 'kept' : ''));`,
      path,
    ],
    { stdio: ['ignore', 'pipe', 'pipe', fd], encoding: 'utf8' },
  );
  closeSync(fd);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'closed kept');
});
