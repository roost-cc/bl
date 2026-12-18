// Carried from `test/unit/lock-wait.test.js` (F-135 D4). The rows of the spec
// lock (`src/spec-file.js`) stay out: it is not `lib/` material. The row of
// the main-sync lock is in `main-sync.test.js`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { awaitLock, FILE_LOCK_POLL_MS, LockWaitTimeout, waitingForLock, withFileLock } from './lock-wait.js';
import { holderOf, release, tryLock } from './kernel-lock.js';
import { acquireLock, LOCK_FILE, withLock } from './lock.js';
import { inBox, outsideBox } from './command-history.js';
import { holdLock } from '../test/helpers/hold-lock.js';
import { recording } from '../test/helpers/recording.js';
import { mkTempDir } from '../test/helpers/tempdir.js';

/**
 * A `take` that finds `holders` in turn (one per try), then takes the lock
 * as `value`, in `tryLock`'s shape (`kernel-lock.js`).
 */
function takeAfter(holders, value = 'mine') {
  const left = [...holders];
  const tries = { count: 0 };
  const take = () => {
    tries.count += 1;
    return left.length > 0 ? { holder: left.shift() } : { taken: value };
  };
  return { take, tries };
}

const noSleep = async () => {
  throw new Error('a free lock must not wait');
};

test('awaitLock takes a free lock at once, with no announcement and no sleep', async () => {
  const { take, tries } = takeAfter([]);
  const said = [];
  const got = await awaitLock('x.lock', take, {
    deadlineMs: 1000,
    announce: (l) => said.push(l),
    sleep: noSleep,
  });
  assert.deepEqual(got, { taken: 'mine' });
  assert.equal(tries.count, 1);
  assert.deepEqual(said, []);
});

test('awaitLock takes the lock after its holder ends, announcing the wait once', async () => {
  const { take, tries } = takeAfter([41, 41, 41]);
  const said = [];
  const sleeps = [];
  const got = await awaitLock('x.lock', take, {
    deadlineMs: 60_000,
    announce: (l) => said.push(l),
    sleep: async (ms) => void sleeps.push(ms),
  });
  assert.deepEqual(got, { taken: 'mine' });
  assert.equal(tries.count, 4);
  assert.deepEqual(sleeps, [FILE_LOCK_POLL_MS, FILE_LOCK_POLL_MS, FILE_LOCK_POLL_MS]);
  assert.deepEqual(said, [waitingForLock('x.lock', 41)]);
  assert.equal(said[0], 'Waiting for lock (x.lock) held by pid 41…');
});

test('awaitLock rejects with a LockWaitTimeout naming the lock and the holder', async () => {
  const { take } = takeAfter(Array(100).fill(42));
  const said = [];
  const sleeps = [];
  const err = await awaitLock('x.lock', take, {
    deadlineMs: 50,
    announce: (l) => said.push(l),
    // A real wait past the deadline, so the second try is the last.
    sleep: async (ms) => {
      sleeps.push(ms);
      await delay(80);
    },
  }).catch((e) => e);
  assert.ok(err instanceof LockWaitTimeout, String(err));
  assert.equal(err.lock, 'x.lock');
  assert.equal(err.holder, 42);
  assert.match(err.message, /x\.lock/);
  assert.match(err.message, /pid 42/);
  assert.doesNotMatch(err.message, /\brm\b|remove/i, 'the message never tells anyone to remove the file');
  assert.deepEqual(sleeps, [FILE_LOCK_POLL_MS]);
  assert.equal(said.length, 1);
});

test('awaitLock takes tryLock as it is: it resolves what the take returned, and waits while another descriptor holds the lock', async () => {
  const dir = mkTempDir('bl-lock-wait-');
  const lockPath = join(dir, 'x.lock');
  const opts = { deadlineMs: 0, announce: () => {}, sleep: noSleep };
  const got = await awaitLock(lockPath, () => tryLock(lockPath, 'mine'), opts);
  assert.equal(got.taken.path, lockPath);
  assert.match(readFileSync(lockPath, 'utf8'), new RegExp(`^${process.pid}\\n.*\\nmine\\n$`));
  release(got.taken);
  const other = holdLock(lockPath, 'other');
  try {
    const err = await awaitLock(lockPath, () => tryLock(lockPath, 'mine'), opts).catch((e) => e);
    assert.ok(err instanceof LockWaitTimeout, String(err));
    assert.equal(err.holder, process.pid);
    assert.equal(readFileSync(lockPath, 'utf8'), other.content, 'the waiter never truncated it');
  } finally {
    other.release();
  }
});

test('two concurrent takes of one re-entrant lock in one process: the second re-enters, it never waits for itself', async () => {
  const dir = mkTempDir('bl-lock-wait-');
  const cases = [
    {
      name: 'backlog lock (withLock)',
      released: () => holderOf(join(dir, LOCK_FILE)) === null,
      run: (said, order, tag) =>
        withLock(
          dir,
          async () => {
            order.push(`${tag} start`);
            await delay(50);
            order.push(`${tag} end`);
          },
          { timeoutMs: 3000, error: (l) => said.push(l), exit: (c) => said.push(`exit ${c}`) },
        ),
      // B re-enters while A holds the lock, as one task re-entering does:
      // each task starts before the other ends.
      ok: (order) =>
        order.length === 4 &&
        order.indexOf('A start') < order.indexOf('B end') &&
        order.indexOf('B start') < order.indexOf('A end'),
    },
  ];
  for (const c of cases) {
    const said = [];
    const order = [];
    const write = process.stderr.write;
    process.stderr.write = (chunk, ...rest) => {
      said.push(String(chunk));
      return write.call(process.stderr, chunk, ...rest);
    };
    const start = Date.now();
    try {
      await Promise.all([c.run(said, order, 'A'), c.run(said, order, 'B')]);
    } finally {
      process.stderr.write = write;
    }
    assert.ok(c.ok(order), `${c.name}: order ${order.join(', ')}`);
    assert.deepEqual(
      said.filter((l) => /Waiting for lock|exit/.test(l)),
      [],
      `${c.name}: no task waited for its own process`,
    );
    assert.ok(Date.now() - start < 1000, `${c.name}: took ${Date.now() - start} ms`);
    assert.ok(c.released(), `${c.name}: the lock is released`);
  }
});

test('awaitLock sleeps FILE_LOCK_POLL_MS, or the time left to the deadline when that is shorter', async () => {
  const deadlines = [100, FILE_LOCK_POLL_MS + 5, FILE_LOCK_POLL_MS - 5];
  for (const deadlineMs of deadlines) {
    const sleeps = [];
    const start = Date.now();
    const err = await awaitLock('x.lock', () => ({ holder: 42 }), {
      deadlineMs,
      announce: () => {},
      sleep: async (ms) => {
        sleeps.push(ms);
        await delay(ms);
      },
    }).catch((e) => e);
    const label = `deadline ${deadlineMs}`;
    assert.ok(err instanceof LockWaitTimeout, `${label}: ${err}`);
    assert.ok(sleeps.length > 0, `${label}: it slept`);
    // A real timer can end a ms or two before `Date.now()` shows the sleep
    // over, so a cut sleep can be followed by one more short sleep: only the
    // first sleep and the bounds of each sleep are exact.
    for (const ms of sleeps) {
      assert.ok(ms > 0 && ms <= Math.min(FILE_LOCK_POLL_MS, deadlineMs), `${label}: slept ${ms} ms`);
    }
    if (deadlineMs >= FILE_LOCK_POLL_MS) assert.equal(sleeps[0], FILE_LOCK_POLL_MS, `${label}: a full first poll`);
    else assert.ok(sleeps[0] < FILE_LOCK_POLL_MS, `${label}: the first sleep is cut to ${sleeps[0]} ms`);
    assert.ok(Date.now() - start < deadlineMs + 500, `${label}: took ${Date.now() - start} ms`);
  }
});

test('every lock wait with a live holder gives up near its deadline', async () => {
  const repo = mkTempDir('bl-lock-wait-');
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { stdio: ['ignore', 'pipe', 'pipe'] });
  const cases = [
    {
      name: 'backlog lock (acquireLock)',
      lockPath: join(repo, LOCK_FILE),
      wait: async () => {
        const exits = [];
        await acquireLock(repo, { timeoutMs: 100, exit: (c) => exits.push(c), error: () => {} });
        return exits[0] === 1;
      },
    },
  ];
  for (const c of cases) {
    const holder = holdLock(c.lockPath);
    try {
      const start = Date.now();
      assert.ok(await c.wait(), `${c.name}: timed out`);
      const ms = Date.now() - start;
      assert.ok(ms < 1000, `${c.name}: took ${ms} ms`);
    } finally {
      holder.release();
      rmSync(c.lockPath, { force: true });
    }
  }
});

test('awaitLock with a deadline of 0 tries once, announces, and rejects with no sleep', async () => {
  const { take, tries } = takeAfter([44]);
  const said = [];
  const err = await awaitLock('x.lock', take, {
    deadlineMs: 0,
    announce: (l) => said.push(l),
    sleep: noSleep,
  }).catch((e) => e);
  assert.ok(err instanceof LockWaitTimeout, String(err));
  assert.equal(err.holder, 44);
  assert.equal(tries.count, 1);
  assert.deepEqual(said, [waitingForLock('x.lock', 44)]);
});

test('awaitLock with no deadline keeps waiting until the lock frees', async () => {
  const { take, tries } = takeAfter(Array(500).fill('unknown'));
  const said = [];
  const got = await awaitLock('x.lock', take, {
    deadlineMs: null,
    announce: (l) => said.push(l),
    sleep: async () => {},
  });
  assert.deepEqual(got, { taken: 'mine' });
  assert.equal(tries.count, 501);
  assert.deepEqual(said, ['Waiting for lock (x.lock) held by pid unknown…']);
});

test('awaitLock passes an error from take through and does not wait', async () => {
  const boom = new Error('EPERM');
  await assert.rejects(
    awaitLock(
      'x.lock',
      () => {
        throw boom;
      },
      { deadlineMs: 1000, announce: () => {}, sleep: noSleep },
    ),
    (e) => e === boom,
  );
});

test('withFileLock holds the lock until the promise of its function settles, and frees the lock when the promise rejects', async () => {
  const lock = join(mkTempDir('bl-file-lock-'), 'lock', 'x.lock');
  /** @type {unknown} */
  let during;
  await assert.rejects(
    withFileLock(lock, 'a test', async () => {
      await delay(20);
      during = holderOf(lock);
      throw new Error('the work failed');
    }),
    { message: 'the work failed' },
  );
  assert.equal(during, process.pid, 'held while the promise is pending');
  assert.equal(holderOf(lock), null, 'free once the promise rejected');
});

test('awaitLock awaits a timer by default, so the event loop runs while it waits', async () => {
  let held = true;
  let ticks = 0;
  const ticker = setInterval(() => (ticks += 1), 1);
  setTimeout(() => (held = false), 40);
  try {
    await awaitLock('x.lock', () => (held ? { holder: 43 } : { taken: 'mine' }), {
      deadlineMs: 5000,
      announce: () => {},
    });
  } finally {
    clearInterval(ticker);
  }
  assert.ok(ticks > 0, 'the interval ran during the wait');
});

test('inside a box, awaitLock reports the announced line once as a progress message; outside a box it reports none (F-225 D12)', async () => {
  const BOX = { run: '2026-12-16T10:00:00.000Z-1-00', item: 'S-1', box: 'merge_unit/merge' };
  const wait = (holder) => {
    const { take } = takeAfter([holder, holder]);
    return awaitLock('x.lock', take, { deadlineMs: 1000, announce: () => {}, sleep: async () => {} });
  };
  const { records } = await recording(async () => {
    await wait(41);
    await inBox(BOX, async () => {
      await wait(42);
      await outsideBox(() => wait(43));
    });
  });
  assert.deepEqual(
    records.map(({ kind, run, item, box, text }) => ({ kind, run, item, box, text })),
    [{ kind: 'message', ...BOX, text: waitingForLock('x.lock', 42) }],
  );
});

test('withFileLock holds the lock until an async fn settles, and releases it then', async () => {
  const lock = join(mkTempDir('bl-lock-wait-'), 'x.lock');
  let held;
  const result = await withFileLock(lock, 'x', async () => {
    await delay(1);
    held = holderOf(lock);
    return 'done';
  });
  assert.equal(result, 'done');
  assert.equal(held, process.pid);
  assert.equal(holderOf(lock), null);
});

test('withFileLock with reentrant: false makes a second call in this process wait for the first; the default lets it in', async () => {
  for (const [reentrant, order] of [
    [false, ['in 1', 'out 1', 'in 2', 'out 2']],
    [true, ['in 1', 'in 2', 'out 1', 'out 2']],
  ]) {
    const lock = join(mkTempDir('bl-lock-wait-'), 'x.lock');
    /** @type {string[]} */
    const seen = [];
    const call = (/** @type {number} */ n) =>
      withFileLock(
        lock,
        'x',
        async () => {
          seen.push(`in ${n}`);
          await delay(30);
          seen.push(`out ${n}`);
        },
        { reentrant },
      );
    await Promise.all([call(1), call(2)]);
    assert.deepEqual(seen, order, `reentrant: ${reentrant}`);
    assert.equal(holderOf(lock), null);
  }
});
