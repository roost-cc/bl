/**
 * command-history.test.js — the command history recorder (F-175 D2, D5,
 * S-1765): ids, lines, output files and their modes, the item context, the
 * sweep and `historyFiles`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { syncBuiltinESMExports } from 'module';
import { join } from 'path';
import { spawnFiles, spawnSyncFiles } from './child-stdio.js';
import {
  historyFiles,
  historyRecord,
  inBox,
  outputBase,
  outputFiles,
  outsideBox,
  progress,
  recorded,
  recorderKeepDays,
  recordingFor,
  withRecorder,
} from './command-history.js';
import { replaceBuiltin } from '../test/helpers/dir-reads.js';
import { commandLines, historyLineFaults, readHistory } from '../test/helpers/recording.js';
import { mkTempDir } from '../test/helpers/tempdir.js';

const BL = ['bl', 'run', 'F-1'];
const ID = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)-(\d+)-(\d{2})$/;
const T = Date.parse('2026-11-13T22:41:07.123Z');

/** A fresh backlog directory and a recorder for it, with the store's check of a line, as `startProcess` gives it. */
function backlog(keepDays = 14) {
  const backlogDir = mkTempDir('bl-history-');
  return {
    backlogDir,
    recorder: { backlogDir, keepDays, bl: BL, check: historyLineFaults },
    root: join(backlogDir, '.bl', 'history'),
  };
}

const modeOf = (path) => statSync(path).mode & 0o777;
const ok = () => ({ pid: 1, status: 0, signal: null });
/** Every record of a day file, in file order. */
const dayRecords = (root, day) =>
  readFileSync(join(root, `${day}.jsonl`), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
/** The end lines of a day file: the records with no `kind`. */
const dayLines = (root, day) => dayRecords(root, day).filter((l) => !('kind' in l));

test('outside withRecorder, recorded calls spawn(undefined) and writes nothing', () => {
  const { backlogDir } = backlog();
  const bases = [];
  const r = recorded(['git', 'commit'], backlogDir, (base) => {
    bases.push(base);
    return ok();
  });
  assert.equal(r.status, 0);
  assert.deepEqual(bases, [undefined]);
  assert.deepEqual(readdirSync(backlogDir), []);
});

test('recorded writes one line per child with the fields of D2 in order, and keeps non-empty output', () => {
  const { recorder, root } = backlog();
  const r = withRecorder(recorder, () =>
    recorded(['sh', '-c', 'echo out; echo err >&2; exit 3'], '/work', (base) =>
      spawnSyncFiles('sh', ['-c', 'echo out; echo err >&2; exit 3'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        keep: base,
      }),
    ),
  );
  assert.equal(r.status, 3);
  const days = readdirSync(root).filter((n) => n.endsWith('.jsonl'));
  assert.equal(days.length, 1);
  const day = days[0].slice(0, 10);
  const [line, ...rest] = dayLines(root, day);
  assert.deepEqual(rest, []);
  assert.deepEqual(Object.keys(line), ['id', 'bl', 'cwd', 'argv', 'exit', 'signal', 'ms']);
  const [, iso, pid] = ID.exec(line.id);
  assert.equal(iso.slice(0, 10), day);
  assert.equal(Number(pid), process.pid);
  assert.deepEqual(line.bl, BL);
  assert.equal(line.cwd, '/work');
  assert.deepEqual(line.argv, ['sh', '-c', 'echo out; echo err >&2; exit 3']);
  assert.equal(line.exit, 3);
  assert.equal(line.signal, null);
  assert.ok(Number.isInteger(line.ms) && line.ms >= 0);
  assert.equal(readFileSync(join(root, day, `${line.id}.out`), 'utf8'), 'out\n');
  assert.equal(readFileSync(join(root, day, `${line.id}.err`), 'utf8'), 'err\n');
  assert.equal(modeOf(join(root, day)), 0o700);
  assert.equal(modeOf(join(root, `${day}.jsonl`)), 0o600);
  assert.equal(modeOf(join(root, day, `${line.id}.out`)), 0o600);
  // A reader finds the same files from the id alone (F-225 D6).
  assert.deepEqual(outputFiles(outputBase(recorder.backlogDir, line.id)), {
    stdout: join(root, day, `${line.id}.out`),
    stderr: join(root, day, `${line.id}.err`),
  });
});

test('recorded_restricts_existing_history_paths: existing paths with loose modes get 0700 and 0600', (t) => {
  t.mock.method(Date, 'now', () => T);
  const { recorder, root } = backlog();
  const dir = join(root, '2026-11-13');
  mkdirSync(dir, { recursive: true });
  const files = [join(root, '2026-11-13.jsonl'), join(root, '.swept')];
  for (const file of files) writeFileSync(file, '');
  for (const path of [root, dir, ...files]) chmodSync(path, files.includes(path) ? 0o644 : 0o755);
  withRecorder(recorder, () => recorded(['true'], '/', ok));
  assert.deepEqual([root, dir, ...files].map(modeOf), [0o700, 0o700, 0o600, 0o600]);
});

test('recorded deletes an empty output file', () => {
  const { recorder, root } = backlog();
  withRecorder(recorder, () =>
    recorded(['true'], '/', (base) => spawnSyncFiles('true', [], { stdio: ['ignore', 'pipe', 'pipe'], keep: base })),
  );
  const day = readdirSync(root)
    .find((n) => n.endsWith('.jsonl'))
    .slice(0, 10);
  assert.deepEqual(readdirSync(join(root, day)), []);
});

test('recorded waits for a promise and records its result', async () => {
  const { recorder, root } = backlog();
  const r = await withRecorder(recorder, () =>
    recorded(['sh', '-c', 'echo long'], '/', (base) =>
      spawnFiles('sh', ['-c', 'echo long'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], keep: base }),
    ),
  );
  assert.equal(r.stdout, 'long\n');
  const day = readdirSync(root)
    .find((n) => n.endsWith('.jsonl'))
    .slice(0, 10);
  const [line] = dayLines(root, day);
  assert.equal(line.exit, 0);
  assert.deepEqual(readdirSync(join(root, day)), [`${line.id}.out`]);
});

test('a child that a signal ended has exit null and its signal; one that could not start has exit null', () => {
  const { recorder, root } = backlog();
  withRecorder(recorder, () => {
    recorded(['sleep', '9'], '/', () => ({ pid: 1, status: null, signal: 'SIGTERM' }));
    recorded(['missing'], '/', () => ({ pid: 0, status: null, signal: null, error: new Error('ENOENT') }));
  });
  const day = readdirSync(root)
    .find((n) => n.endsWith('.jsonl'))
    .slice(0, 10);
  const lines = dayLines(root, day);
  assert.deepEqual(
    lines.map(({ exit, signal }) => ({ exit, signal })),
    [
      { exit: null, signal: 'SIGTERM' },
      { exit: null, signal: null },
    ],
  );
});

test('a fake clock gives ids 00 and 01 in one millisecond and 00 in the next', (t) => {
  let now = T;
  t.mock.method(Date, 'now', () => now);
  const { recorder } = backlog();
  const ids = [];
  withRecorder(recorder, () => {
    for (let i = 0; i < 2; i++) recorded(['true'], '/', (base) => (ids.push(base), ok()));
    now = T + 1;
    recorded(['true'], '/', (base) => (ids.push(base), ok()));
  });
  const root = join(recorder.backlogDir, '.bl', 'history', '2026-11-13');
  assert.deepEqual(ids, [
    join(root, `2026-11-13T22:41:07.123Z-${process.pid}-00`),
    join(root, `2026-11-13T22:41:07.123Z-${process.pid}-01`),
    join(root, `2026-11-13T22:41:07.124Z-${process.pid}-00`),
  ]);
});

test('the 101st id in one millisecond waits for the next millisecond', (t) => {
  // The clock stands still for the first 100 records (each reads it at most a
  // few times) and moves on while the 101st waits.
  let reads = 0;
  t.mock.method(Date, 'now', () => (++reads > 1000 ? T + 1 : T));
  const { recorder } = backlog();
  const ids = [];
  withRecorder(recorder, () => {
    for (let i = 0; i < 101; i++) recorded(['true'], '/', (base) => (ids.push(base), ok()));
  });
  const parts = ids.map((base) => ID.exec(base.split('/').pop()));
  assert.deepEqual(
    parts.slice(0, 100).map((p) => p[3]),
    Array.from({ length: 100 }, (_, i) => String(i).padStart(2, '0')),
  );
  assert.ok(parts.slice(0, 100).every((p) => p[1] === '2026-11-13T22:41:07.123Z'));
  assert.deepEqual(parts[100].slice(1), ['2026-11-13T22:41:07.124Z', String(process.pid), '00']);
});

test('recordingFor adds items without repeats, nested, and a line has items only when there are some', () => {
  const { recorder, root } = backlog();
  withRecorder(recorder, () => {
    recorded(['none'], '/', ok);
    recordingFor(['F-1'], () => {
      recorded(['one'], '/', ok);
      recordingFor(['S-2', 'F-1', 'S-2'], () => recorded(['two'], '/', ok));
      recorded(['back'], '/', ok);
    });
  });
  const day = readdirSync(root)
    .find((n) => n.endsWith('.jsonl'))
    .slice(0, 10);
  const lines = dayLines(root, day);
  assert.deepEqual(
    lines.map((l) => [l.argv[0], l.items]),
    [
      ['none', undefined],
      ['one', ['F-1']],
      ['two', ['F-1', 'S-2']],
      ['back', ['F-1']],
    ],
  );
  assert.ok(!('items' in lines[0]));
  assert.equal(Object.keys(lines[1]).at(-1), 'items');
});

test('recordingFor keeps its items across an await', async () => {
  const { recorder, root } = backlog();
  await withRecorder(recorder, () =>
    recordingFor(['S-3'], async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      recorded(['later'], '/', ok);
    }),
  );
  const day = readdirSync(root)
    .find((n) => n.endsWith('.jsonl'))
    .slice(0, 10);
  assert.deepEqual(dayLines(root, day)[0].items, ['S-3']);
});

test('recordingFor outside withRecorder only runs fn', () => {
  assert.equal(
    recordingFor(['S-1'], () => 7),
    7,
  );
});

test('recorded_preserves_child_result_when_history_warning_fails: a sync and an async child keep their result', async (t) => {
  t.mock.method(Date, 'now', () => T);
  t.mock.method(process.stderr, 'write', () => {
    throw new Error('EPIPE: broken pipe');
  });
  const result = { pid: 1, status: 3, signal: null };
  for (const [name, spawn] of [
    ['sync', () => result],
    ['async', async () => result],
  ]) {
    const { recorder, root } = backlog();
    // A directory as the day file: the line cannot be appended.
    mkdirSync(join(root, '2026-11-13.jsonl'), { recursive: true });
    assert.equal(await withRecorder(recorder, () => recorded([name], '/', spawn)), result, name);
  }
});

test('recorded_short_append_keeps_readable_history: after each failed append, the day file reads and later lines stay (D-806)', async (t) => {
  const ENOSPC = () => Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  /** Replace `fs[name]` so that its first call for which `when(...args)` holds runs `fail(real, ...args)`. */
  const breakOnce = (name, when, fail) => {
    const real = fs[name];
    let done = false;
    t.mock.method(fs, name, (...args) => {
      if (done || !when(...args)) return real(...args);
      done = true;
      return fail(real, ...args);
    });
    syncBuiltinESMExports();
  };
  // The command's end line; its start record, appended before it, starts with `{"kind"`.
  const isLine = (_fd, buffer) => String(buffer).startsWith('{"id"');
  /** `when` that holds at the second call for which `pred` holds: the first is the start record's. */
  const second = (pred) => {
    let n = 0;
    return (...args) => pred(...args) && ++n === 2;
  };
  /** Write the first half of `buffer`, as a write that ran out of space does. */
  const half = (real, fd, buffer) => real(fd, buffer, 0, buffer.length >> 1);
  /**
   * [name, how the first end line's append fails, the end lines that read,
   * whether a torn line stays]. A part of a line stays, and the next record,
   * the second command's start record, joins it: both are lost, and the second
   * end line reads (F-225 S-2074 Decision A1).
   */
  const CASES = [
    ['a short append', () => breakOnce('writeSync', isLine, half), ['second', 'third'], true],
    [
      'an append that writes bytes then throws',
      () =>
        breakOnce('writeSync', isLine, (real, ...args) => {
          half(real, ...args);
          throw ENOSPC();
        }),
      ['second', 'third'],
      true,
    ],
    [
      'an append that throws',
      () =>
        breakOnce('writeSync', isLine, () => {
          throw ENOSPC();
        }),
      ['second', 'third'],
      false,
    ],
    [
      'the open of the day file fails',
      () =>
        breakOnce(
          'openSync',
          second((path) => String(path).endsWith('.jsonl')),
          () => {
            throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
          },
        ),
      ['second', 'third'],
      false,
    ],
    [
      'the mode change of the day file fails',
      () =>
        breakOnce(
          'fchmodSync',
          second(() => true),
          () => {
            throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
          },
        ),
      ['second', 'third'],
      false,
    ],
    [
      'the close of the day file fails',
      () =>
        breakOnce(
          'closeSync',
          second(() => true),
          (real, fd) => {
            real(fd);
            throw Object.assign(new Error('EIO: i/o error, close'), { code: 'EIO' });
          },
        ),
      ['first', 'second', 'third'],
      false,
    ],
  ];
  t.afterEach(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  for (const [name, breakAppend, read, torn] of CASES) {
    await t.test(name, () => {
      const { backlogDir, recorder, root } = backlog();
      // A fresh stamp: no sweep runs, so the first file call of a record is the day file's.
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, '.swept'), `${new Date().toISOString()}\n`);
      const stderr = [];
      t.mock.method(process.stderr, 'write', (text) => (stderr.push(String(text)), true));
      withRecorder(recorder, () => {
        breakAppend();
        assert.equal(recorded(['first'], '/', ok).status, 0);
        t.mock.restoreAll();
        syncBuiltinESMExports();
        t.mock.method(process.stderr, 'write', (text) => (stderr.push(String(text)), true));
        recorded(['second'], '/', ok);
        recorded(['third'], '/', ok);
      });
      assert.ok(stderr.some((line) => line.startsWith('bl: the command history has no line for ')));
      assert.deepEqual(
        commandLines(backlogDir).map((line) => line.argv[0]),
        read,
      );
      assert.equal(
        stderr.some((line) => line.endsWith(': skipped 1 line that is not JSON\n')),
        torn,
      );
    });
  }
});

test('recorded_short_append_keeps_readable_history: a short write of the sweep stamp keeps its date, which holds the sweep off for a day', (t) => {
  let now = T;
  t.mock.method(Date, 'now', () => now);
  const { backlogDir, recorder, root } = backlog();
  const writeSync = fs.writeSync;
  let broken = false;
  t.mock.method(fs, 'writeSync', (fd, buffer, ...rest) => {
    if (broken || !String(buffer).startsWith('2026')) return writeSync(fd, buffer, ...rest);
    broken = true;
    return writeSync(fd, buffer, 0, 10);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  withRecorder(recorder, () => assert.throws(() => recorded(['one'], '/', ok), /wrote 10 of 25 bytes/));
  assert.equal(readFileSync(join(root, '.swept'), 'utf8'), '2026-11-13');
  // The 10 bytes are the date 2026-11-13, midnight UTC: no sweep runs until 24 hours after it.
  now = Date.parse('2026-11-13T23:59:59.999Z');
  withRecorder({ backlogDir, keepDays: 14, bl: BL, check: historyLineFaults }, () => recorded(['two'], '/', ok));
  assert.equal(readFileSync(join(root, '.swept'), 'utf8'), '2026-11-13');
  now = Date.parse('2026-11-14T00:00:00.000Z');
  withRecorder({ backlogDir, keepDays: 14, bl: BL, check: historyLineFaults }, () => recorded(['three'], '/', ok));
  assert.equal(readFileSync(join(root, '.swept'), 'utf8'), '2026-11-14T00:00:00.000Z\n');
});

test('readHistory_accepts_recorded_line_after_clock_step_back: each line recorded passes the reader', async (t) => {
  let now = T;
  t.mock.method(Date, 'now', () => now);
  // The system clock goes back a minute while the child runs.
  const stepBack = () => ((now = T - 60_000), ok());
  /** [name, argv, cwd, spawn, the line's argv, exit and signal] */
  const CASES = [
    ['a sync child', ['git', 'commit'], '/work', stepBack, [['git', 'commit'], 0, null]],
    ['an async child', ['sh', '-c', 'x'], '/', async () => stepBack(), [['sh', '-c', 'x'], 0, null]],
    [
      'a child a signal ended',
      ['sleep'],
      '/',
      () => (stepBack(), { pid: 1, status: null, signal: 'SIGTERM' }),
      [['sleep'], null, 'SIGTERM'],
    ],
    [
      'a child that could not start',
      ['missing'],
      '/',
      () => ({ pid: 0, status: null, error: new Error('ENOENT') }),
      [['missing'], null, null],
    ],
    ['an argument that is not a string', ['x', 7], '/', stepBack, [['x', '7'], 0, null]],
  ];
  for (const [name, argv, cwd, spawn, want] of CASES) {
    now = T;
    const { backlogDir, recorder } = backlog();
    await withRecorder(recorder, () => recordingFor(['F-1'], () => recorded(argv, cwd, spawn)));
    const [line, ...rest] = commandLines(backlogDir);
    assert.deepEqual(rest, [], name);
    assert.deepEqual([line.argv, line.exit, line.signal], want, name);
    assert.ok(Number.isInteger(line.ms) && line.ms >= 0, name);
  }
});

test('without a positive integer keepDays, recorded throws before spawn runs', () => {
  for (const keepDays of [undefined, null, 0, -1, 1.5, '14']) {
    const { backlogDir } = backlog();
    const recorder = { backlogDir, keepDays, bl: BL, check: historyLineFaults };
    let ran = false;
    assert.throws(
      () =>
        withRecorder(recorder, () =>
          recorded(['git', 'commit'], '/', () => {
            ran = true;
            return ok();
          }),
        ),
      { message: 'backlog.yaml: history.keep_days is not set' },
      String(keepDays),
    );
    assert.equal(ran, false, String(keepDays));
    assert.deepEqual(readdirSync(backlogDir), [], String(keepDays));
  }
});

test('recorded_retries_failed_sweep_and_accounts_for_started_child: a spawn that throws or rejects has a line', async () => {
  // A spawn that throws, and one whose promise rejects, after it wrote output.
  const spawns = [
    [
      'throws',
      (base) => {
        writeFileSync(`${base}.out`, 'partial');
        writeFileSync(`${base}.err`, '');
        throw new Error('bad spawn');
      },
    ],
    [
      'rejects',
      async (base) => {
        writeFileSync(`${base}.out`, 'partial');
        writeFileSync(`${base}.err`, '');
        throw new Error('bad spawn');
      },
    ],
  ];
  for (const [name, spawn] of spawns) {
    const { recorder, root } = backlog();
    await assert.rejects(async () => withRecorder(recorder, () => recorded([name], '/', spawn)), /bad spawn/, name);
    const day = readdirSync(root).find((n) => /^\d{4}-\d{2}-\d{2}$/.test(n));
    const [line, ...rest] = dayLines(root, day);
    assert.deepEqual(rest, [], name);
    assert.deepEqual([line.argv, line.exit, line.signal], [[name], null, null], name);
    // The output names the line by its id; the empty stderr file is deleted.
    assert.deepEqual(readdirSync(join(root, day)), [`${line.id}.out`], name);
  }
});

test('recorded_retries_failed_sweep_and_accounts_for_started_child: a failed sweep runs again in the next call', () => {
  const { recorder, root } = backlog();
  // A directory as the stamp: the sweep's write of the stamp throws.
  mkdirSync(join(root, '.swept'), { recursive: true });
  let started = 0;
  const spawn = () => (started++, ok());
  withRecorder(recorder, () => {
    assert.throws(() => recorded(['one'], '/', spawn), { code: 'EISDIR' });
    assert.equal(started, 0);
    rmSync(join(root, '.swept'), { recursive: true });
    recorded(['two'], '/', spawn);
  });
  assert.equal(started, 1);
  assert.ok(existsSync(join(root, '.swept')));
});

/** Day files and directories for `dates` under `root`. */
function seedDays(root, dates) {
  mkdirSync(root, { recursive: true });
  for (const date of dates) {
    writeFileSync(join(root, `${date}.jsonl`), '{}\n');
    mkdirSync(join(root, date));
    writeFileSync(join(root, date, 'x.out'), 'x');
  }
}

test('the sweep deletes day files and directories older than keepDays, keeps the rest, and runs once in 24 hours', (t) => {
  let now = Date.parse('2026-12-02T10:00:00.000Z');
  t.mock.method(Date, 'now', () => now);
  const { recorder, backlogDir, root } = backlog(14);
  // 2026-11-18 is 14 days before 2026-12-02 (kept), 2026-11-17 is 15 (deleted).
  seedDays(root, ['2026-11-01', '2026-11-17', '2026-11-18', '2026-12-01', '2026-12-02']);
  withRecorder(recorder, () => recorded(['true'], '/', ok));
  const entries = () => readdirSync(root).sort();
  assert.deepEqual(entries(), [
    '.swept',
    '2026-11-18',
    '2026-11-18.jsonl',
    '2026-12-01',
    '2026-12-01.jsonl',
    '2026-12-02',
    '2026-12-02.jsonl',
  ]);
  assert.equal(readFileSync(join(root, '.swept'), 'utf8'), '2026-12-02T10:00:00.000Z\n');

  // 23 hours later, in a new withRecorder: the stamp holds the sweep off.
  now = Date.parse('2026-12-03T09:00:00.000Z');
  seedDays(root, ['2026-11-01']);
  withRecorder({ backlogDir, keepDays: 14, bl: BL, check: historyLineFaults }, () => recorded(['true'], '/', ok));
  assert.ok(existsSync(join(root, '2026-11-01.jsonl')));

  // 25 hours after the first sweep, it runs again.
  now = Date.parse('2026-12-03T11:00:00.000Z');
  withRecorder({ backlogDir, keepDays: 14, bl: BL, check: historyLineFaults }, () => recorded(['true'], '/', ok));
  assert.ok(!existsSync(join(root, '2026-11-01.jsonl')));
  assert.ok(!existsSync(join(root, '2026-11-01')));
  // 2026-11-18 is now 15 days before today; 2026-12-01 stays.
  assert.ok(!existsSync(join(root, '2026-11-18.jsonl')));
  assert.ok(existsSync(join(root, '2026-12-01.jsonl')));
});

test('the sweep runs once per withRecorder, and leaves files it does not know', (t) => {
  t.mock.method(Date, 'now', () => Date.parse('2026-12-02T10:00:00.000Z'));
  const { recorder, root } = backlog(1);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'notes.txt'), 'x');
  withRecorder(recorder, () => {
    recorded(['true'], '/', ok);
    // A day file that appears after the sweep stays, though the stamp is gone.
    seedDays(root, ['2026-11-01']);
    writeFileSync(join(root, '.swept'), 'not a time\n');
    recorded(['true'], '/', ok);
  });
  assert.ok(existsSync(join(root, '2026-11-01.jsonl')));
  assert.ok(existsSync(join(root, 'notes.txt')));
});

/** The one day of `root`'s history. */
const onlyDay = (root) =>
  readdirSync(root)
    .find((n) => n.endsWith('.jsonl'))
    .slice(0, 10);

const BOX = { run: '2026-11-13T22:41:07.000Z-48211-00', item: 'S-1', box: 'merge_unit/merge' };

test('recorded_writes_start_before_child: the child finds its own start record in the day file, sync and async', async () => {
  const opts = (base) => ({ encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], keep: base });
  for (const [name, start] of [
    ['sync', (file, base) => spawnSyncFiles('cat', [file], opts(base))],
    ['async', (file, base) => spawnFiles('cat', [file], opts(base))],
  ]) {
    const { recorder, root } = backlog();
    const r = await withRecorder(recorder, () =>
      recorded(['cat', 'day'], '/work', (base) => {
        const id = base.split('/').pop();
        return start(join(root, `${id.slice(0, 10)}.jsonl`), base);
      }),
    );
    const [line] = dayLines(root, onlyDay(root));
    const seen = r.stdout
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.deepEqual(
      seen,
      [{ kind: 'command_start', at: line.id.slice(0, 24), id: line.id, cwd: '/work', argv: ['cat', 'day'] }],
      name,
    );
  }
});

test('recorded writes a start record with the id of its end line, and the end line as before', () => {
  const { recorder, root } = backlog();
  withRecorder(recorder, () => recordingFor(['S-1'], () => recorded(['git', 7], '/w', ok)));
  const [start, end, ...rest] = dayRecords(root, onlyDay(root));
  assert.deepEqual(rest, []);
  assert.deepEqual(Object.keys(start), ['kind', 'at', 'id', 'cwd', 'argv']);
  assert.deepEqual([start.kind, start.id, start.cwd, start.argv], ['command_start', end.id, '/w', ['git', '7']]);
  assert.deepEqual(Object.keys(end), ['id', 'bl', 'cwd', 'argv', 'exit', 'signal', 'ms', 'items']);
});

test('inBox and outsideBox set the box of a start record, nested in each order; the end line has no box', () => {
  const OTHER = { run: '2026-11-13T22:41:08.000Z-48211-00', item: 'S-2', box: 'deliver/test' };
  const { recorder, root } = backlog();
  withRecorder(recorder, () => {
    recorded(['none'], '/', ok);
    inBox(BOX, () => {
      recorded(['box'], '/', ok);
      recordingFor(['F-1'], () => recorded(['box-items'], '/', ok));
      outsideBox(() => {
        recorded(['outside'], '/', ok);
        inBox(OTHER, () => recorded(['outside-in'], '/', ok));
      });
      inBox(OTHER, () => recorded(['inner'], '/', ok));
      recorded(['back'], '/', ok);
    });
    recordingFor(['F-2'], () => inBox(BOX, () => recorded(['items-box'], '/', ok)));
    outsideBox(() => recorded(['outside-none'], '/', ok));
  });
  const records = dayRecords(root, onlyDay(root));
  const starts = records.filter((r) => r.kind === 'command_start');
  const boxOf = ({ run, item, box }) => (run === undefined ? null : { run, item, box });
  assert.deepEqual(
    starts.map((r) => [r.argv[0], boxOf(r)]),
    [
      ['none', null],
      ['box', BOX],
      ['box-items', BOX],
      ['outside', null],
      ['outside-in', OTHER],
      ['inner', OTHER],
      ['back', BOX],
      ['items-box', BOX],
      ['outside-none', null],
    ],
  );
  for (const r of starts.filter((s) => s.run === undefined)) assert.ok(!('item' in r) && !('box' in r));
  // The box keeps the items, and the items keep the box.
  const ends = records.filter((r) => !('kind' in r));
  assert.deepEqual(
    ends.map((r) => [r.argv[0], r.items]),
    starts.map((r) => [r.argv[0], { 'box-items': ['F-1'], 'items-box': ['F-2'] }[r.argv[0]]]),
  );
  for (const r of ends) assert.ok(!('run' in r) && !('box' in r));
});

test('inBox keeps its box across an await, and inBox and outsideBox outside withRecorder only run fn', async () => {
  const { recorder, root } = backlog();
  await withRecorder(recorder, () =>
    inBox(BOX, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      recorded(['later'], '/', ok);
    }),
  );
  assert.equal(dayRecords(root, onlyDay(root))[0].box, BOX.box);
  assert.equal(
    inBox(BOX, () => outsideBox(() => 7)),
    7,
  );
});

test('progress writes a message record of the current box, and nothing outside a box', (t) => {
  t.mock.method(Date, 'now', () => T);
  const { recorder, root, backlogDir } = backlog();
  const stderr = [];
  t.mock.method(process.stderr, 'write', (text) => (stderr.push(String(text)), true));
  assert.equal(progress('outside the recorder'), undefined);
  withRecorder(recorder, () => {
    progress('no box');
    outsideBox(() => progress('outside'));
    inBox(BOX, () => {
      progress('bl: pushed 976c7c5fc90d to main');
      outsideBox(() => progress('bookkeeping'));
    });
  });
  assert.deepEqual(dayRecords(root, '2026-11-13'), [
    { kind: 'message', at: '2026-11-13T22:41:07.123Z', ...BOX, text: 'bl: pushed 976c7c5fc90d to main' },
  ]);
  assert.deepEqual(stderr, []);
  // Outside a box, nothing is written at all.
  const other = backlog();
  withRecorder(other.recorder, () => progress('no box'));
  assert.deepEqual(readdirSync(other.backlogDir), []);
  assert.equal(readHistory(backlogDir).length, 1);
});

test('historyRecord appends a record with at after its kind, and outside withRecorder writes nothing', (t) => {
  t.mock.method(Date, 'now', () => T);
  const { recorder, root, backlogDir } = backlog();
  historyRecord({ kind: 'run_start', run: BOX.run, item: 'S-1' });
  assert.deepEqual(readdirSync(backlogDir), []);
  const records = [
    { kind: 'run_start', run: BOX.run, item: 'S-1' },
    { kind: 'box_start', ...BOX },
    { kind: 'child_start', ...BOX, child: 'S-7' },
    { kind: 'child_end', ...BOX, child: 'S-7', status: 'implemented', run_state: 'idle', exit: 0, signal: null },
    { kind: 'box_end', ...BOX, outcome: 'crash', ms: 12, note: 'boom' },
  ];
  withRecorder(recorder, () => records.forEach(historyRecord));
  const written = dayRecords(root, '2026-11-13');
  assert.deepEqual(
    written,
    records.map((r) => ({ kind: r.kind, at: '2026-11-13T22:41:07.123Z', ...r })),
  );
  assert.deepEqual(Object.keys(written[0]), ['kind', 'at', 'run', 'item']);
  // The store's reader takes each kind.
  assert.deepEqual(readHistory(backlogDir), written);
});

test('a record that cannot be written gives one warning on stderr, and the caller goes on', (t) => {
  t.mock.method(Date, 'now', () => T);
  const stderr = [];
  t.mock.method(process.stderr, 'write', (text) => (stderr.push(String(text)), true));
  const { recorder, root } = backlog();
  // A directory as the day file: no record can be appended.
  mkdirSync(join(root, '2026-11-13.jsonl'), { recursive: true });
  let started = 0;
  withRecorder(recorder, () =>
    inBox(BOX, () => {
      historyRecord({ kind: 'box_start', ...BOX });
      progress('pushed');
      assert.equal(recorded(['git', 'push'], '/', () => (started++, ok())).status, 0);
    }),
  );
  assert.equal(started, 1);
  const base = join(root, '2026-11-13', `2026-11-13T22:41:07.123Z-${process.pid}-00`);
  assert.deepEqual(
    stderr.map((line) => line.replace(/: EISDIR.*\n$/, '')),
    [
      'bl: the command history has no box_start record',
      'bl: the command history has no message record',
      `bl: the command history has no start record for ${base}`,
      `bl: the command history has no line for ${base}`,
    ],
  );
  // A keep_days that is not set: historyRecord warns once and does not throw; a warning that cannot be written is lost.
  stderr.length = 0;
  withRecorder({ ...backlog().recorder, keepDays: undefined }, () => historyRecord({ kind: 'box_start', ...BOX }));
  assert.deepEqual(stderr, [
    'bl: the command history has no box_start record: backlog.yaml: history.keep_days is not set\n',
  ]);
  t.mock.method(process.stderr, 'write', () => {
    throw new Error('EPIPE');
  });
  withRecorder(recorder, () => inBox(BOX, () => progress('lost')));
});

test('writer_holds_reader_schema: a record with a bad value of a caller is not written, warns, and the history stays readable', (t) => {
  t.mock.method(Date, 'now', () => T);
  const stderr = [];
  t.mock.method(process.stderr, 'write', (text) => (stderr.push(String(text)), true));
  const at = '2026-11-13T22:41:07.123Z';
  const cases = [
    ['progress with an empty text', () => inBox(BOX, () => progress('')), 'message record: /text: minLength'],
    ['progress with no text', () => inBox(BOX, () => progress(undefined)), 'message record: /text: required'],
    ['progress with a number', () => inBox(BOX, () => progress(42)), 'message record: /text: type'],
    [
      'historyRecord with a bad field',
      () => historyRecord({ kind: 'box_end', ...BOX, outcome: 'crash', ms: -1 }),
      'box_end record: /ms: minimum',
    ],
    ['historyRecord with an unknown kind', () => historyRecord({ kind: 'nope', ...BOX }), 'nope record: /kind: enum'],
    [
      'inBox with a run that is not an id',
      () => inBox({ ...BOX, run: 'r1' }, () => recorded(['git', 'push'], '/', ok)),
      'start record for',
    ],
    [
      'inBox with no item',
      () => inBox({ run: BOX.run, box: BOX.box }, () => recorded(['git', 'push'], '/', ok)),
      'start record for',
    ],
  ];
  for (const [name, write, warning] of cases) {
    stderr.length = 0;
    const { recorder, root, backlogDir } = backlog();
    withRecorder(recorder, () => {
      recorded(['git', 'status'], '/', ok);
      write();
    });
    assert.equal(stderr.length, 1, name);
    assert.ok(stderr[0].startsWith(`bl: the command history has no ${warning}`), `${name}: ${stderr[0]}`);
    const records = dayRecords(root, '2026-11-13');
    // Only the good records are written: the bad one is left out, and a command still gets its end line.
    assert.ok(
      records.every((r) => r.kind !== 'message' && r.kind !== 'box_end' && r.kind !== 'nope' && r.run === undefined),
      name,
    );
    assert.equal(readHistory(backlogDir).length, records.length, name);
    assert.equal(commandLines(backlogDir).length, name.startsWith('inBox') ? 2 : 1, name);
  }
  // An `at` that the caller gives does not replace the time of the write.
  const { recorder, root } = backlog();
  stderr.length = 0;
  withRecorder(recorder, () => historyRecord({ kind: 'run_start', at: 'nope', run: BOX.run, item: 'S-1' }));
  assert.deepEqual(dayRecords(root, '2026-11-13'), [{ kind: 'run_start', at, run: BOX.run, item: 'S-1' }]);
  assert.deepEqual(stderr, []);
});

test('withRecorder refuses a recorder without the check of a line, so no supported call writes a record that the reader refuses', () => {
  const { backlogDir, recorder, root } = backlog();
  const { check: _check, ...unchecked } = recorder;
  for (const without of [unchecked, { ...unchecked, check: undefined }]) {
    let ran = false;
    assert.throws(
      () =>
        withRecorder(/** @type {any} */ (without), () => {
          ran = true;
          inBox(BOX, () => progress(''));
        }),
      { name: 'TypeError', message: 'withRecorder needs the check of a history line' },
    );
    assert.equal(ran, false);
  }
  assert.equal(existsSync(root), false);
  // With the check, the same bad record is left out, and the history reads.
  withRecorder(recorder, () => {
    recorded(['true'], '/', ok);
    inBox(BOX, () => progress(''));
    historyRecord({ kind: 'run_start', run: BOX.run });
    inBox({ ...BOX, box: '' }, () => recorded(['false'], '/', ok));
  });
  assert.deepEqual(
    commandLines(backlogDir).map((line) => line.argv),
    [['true'], ['false']],
  );
});

test('historyFiles leaves out a day file that the sweep of another process deletes after the listing, and gives the others', (t) => {
  const { backlogDir, root } = backlog();
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, '2026-11-13.jsonl'), 'old\n');
  writeFileSync(join(root, '2026-11-14.jsonl'), 'new\n');
  replaceBuiltin(t, fs, 'readdirSync', (original, ...args) => {
    const names = original(...args);
    rmSync(join(root, '2026-11-13.jsonl'), { force: true });
    return names;
  });
  assert.deepEqual(historyFiles(backlogDir), [{ path: join(root, '2026-11-14.jsonl'), text: 'new\n' }]);
});

test('historyFiles gives [] without a history directory, and each day file path and text in date order', () => {
  const { backlogDir, root } = backlog();
  assert.deepEqual(historyFiles(backlogDir), []);
  mkdirSync(join(root, '2026-11-14'), { recursive: true });
  writeFileSync(join(root, '2026-11-14.jsonl'), 'c\n');
  writeFileSync(join(root, '2026-11-13.jsonl'), 'b\na\n');
  writeFileSync(join(root, '.swept'), '2026-11-14T00:00:00.000Z\n');
  assert.deepEqual(historyFiles(backlogDir), [
    { path: join(root, '2026-11-13.jsonl'), text: 'b\na\n' },
    { path: join(root, '2026-11-14.jsonl'), text: 'c\n' },
  ]);
});

test('recorderKeepDays gives the keepDays of the current recorder, and undefined outside one (F-227 D4)', async () => {
  assert.equal(recorderKeepDays(), undefined);
  const backlogDir = mkTempDir('bl-history-');
  const inside = await withRecorder({ backlogDir, keepDays: 9, bl: BL, check: historyLineFaults }, async () => {
    await Promise.resolve();
    return recorderKeepDays();
  });
  assert.equal(inside, 9);
  assert.equal(recorderKeepDays(), undefined);
});
