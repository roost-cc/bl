// Process scopes against the real user systemd: a scoped command's
// exit status passes through, a `setsid` child it leaves stays in the scope,
// the listing names it, and stopping the scope removes it. A scoped long child
// that ignores SIGTERM gets SIGKILL after a stop. The scoped rows
// are skipped, with the probe's reason, where user systemd scopes are
// unavailable (macOS, a sandbox, a host without a user manager).
//
// Carried from `test/integration/process-scope.test.js`. Today's
// file reaches the scope through the test gate (`defaultRunner`) and a headless
// session (`runHeadlessSession`, `ClaudeProvider`), which `lib/` does not
// carry. Here each of those rows calls `scopedSpawn`, the scope's command
// (`scopedCommand`) run through `runLongChild`, and keeps its assertion. The
// four SIGKILL rows (test gate and session, each with and without a scope) are
// one scoped row: without a scope both ran `runLongChild` alone, which
// `child.test.js` covers (`run_long_child_sigkills_a_child_that_ignores_sigterm`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { chmodSync, writeFileSync } from 'fs';
import { syncBuiltinESMExports } from 'module';
import { delimiter, join } from 'path';
import { pathToFileURL } from 'url';
import { runChild } from './child.js';
import { inBox } from './command-history.js';
import {
  isPidAlive,
  runScopedChild,
  scopeAvailable,
  scopeUnitName,
  scopedSpawn,
  scopeProcesses,
  stopScope,
  staleScopes,
  scopeActive,
} from './process-scope.js';
import { ignoresSigterm } from '../test/helpers/ignores-sigterm.js';
import { recording } from '../test/helpers/recording.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { recordTimers } from '../test/helpers/timers.js';

const probe = scopeAvailable();
const skip = probe.ok ? false : probe.why;
const UNIT = `T-${process.pid}`;

/**
 * Poll until `fn` is true or `ms` pass: the stop is synchronous, but reaping
 * may lag a little, and a `setsid sleep` the command left may still be a
 * forked `bash` that has not exec'd it yet when the command exits (a busy host).
 */
function eventually(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
  return fn();
}

test(
  'a scoped command passes its exit status through, and stopping its scope removes the setsid child it left',
  { skip },
  async () => {
    const unit = scopeUnitName(UNIT, 1);
    try {
      const r = await scopedSpawn(unit)('bash', ['-c', 'setsid sleep 300 & exit 3'], { stdio: 'ignore' });
      assert.equal(r.status, 3, `the command's status: ${r.error?.message ?? ''}`);
      let left = [];
      assert.ok(
        eventually(() => (left = scopeProcesses(unit)).some((p) => p.command === 'sleep 300')),
        `the listing names the sleep: ${JSON.stringify(left)}`,
      );
      const sleep = left.find((p) => p.command === 'sleep 300');
      assert.ok(isPidAlive(sleep.pid));
      assert.deepEqual(stopScope(unit), { ok: true });
      assert.ok(
        eventually(() => !isPidAlive(sleep.pid)),
        `pid ${sleep.pid} is gone after the stop`,
      );
      assert.equal(scopeActive(unit), false);
      assert.deepEqual(scopeProcesses(unit), [], 'a scope that is gone lists nothing');
    } finally {
      stopScope(unit);
    }
  },
);

// The test's timeout is below the capture's 30 s timeout and the sleep: a capture held until
// either one fails the test.
test(
  'a scoped capture returns when the command exits, though a child it left holds its stdout',
  { skip, timeout: 20_000 },
  async () => {
    const unit = scopeUnitName(UNIT, 6);
    try {
      const r = await scopedSpawn(unit)('bash', ['-c', 'setsid sleep 300 & echo done; exit 2'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30_000,
      });
      assert.equal(r.status, 2, `${r.error?.message ?? ''}`);
      assert.equal(r.stdout, 'done\n');
      assert.ok(eventually(() => scopeProcesses(unit).some((p) => p.command === 'sleep 300')));
    } finally {
      stopScope(unit);
    }
  },
);

// Today the test gate's command; here the same shell line, run by `scopedSpawn`.
test('a scoped shell command line runs in the scope, output and status intact', { skip }, async () => {
  const unit = scopeUnitName(UNIT, 5);
  try {
    const r = await scopedSpawn(unit)('sh', ['-c', 'setsid sleep 300 & echo out; echo err >&2; exit 4'], {
      cwd: mkTempDir('bl-scope-'),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.deepEqual(
      { status: r.status, stdout: r.stdout, stderr: r.stderr },
      { status: 4, stdout: 'out\n', stderr: 'err\n' },
    );
    let sleep;
    assert.ok(
      eventually(() => (sleep = scopeProcesses(unit).find((p) => p.command === 'sleep 300'))),
      'the command left its sleep in the scope',
    );
    assert.deepEqual(stopScope(unit), { ok: true });
    assert.ok(eventually(() => !isPidAlive(sleep.pid)));
  } finally {
    stopScope(unit);
  }
});

// systemd-run expands `$NAME` and `${NAME}` in its command's arguments unless told not to
// (systemd 254 and later), so a scoped command would get other arguments than its caller gave.
test('a scoped command gets its arguments as given: systemd-run expands no $ in them', { skip }, async () => {
  const unit = scopeUnitName(UNIT, 9);
  try {
    const r = await scopedSpawn(unit)(
      'sh',
      ['-c', 'echo "$$" >/dev/null; printf "%s|" "$@"', 'sh', '$HOME', '${HOME}'],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    assert.deepEqual(
      { status: r.status, stdout: r.stdout, stderr: r.stderr },
      { status: 0, stdout: '$HOME|${HOME}|', stderr: '' },
    );
  } finally {
    stopScope(unit);
  }
});

// The option passes through the scope to `runLongChild`; `child.test.js` checks the default delay.
test(
  'a scoped long child that ignores SIGTERM gets SIGKILL sigkillAfter ms after the stop signal',
  { skip },
  async (t) => {
    const timers = recordTimers(t);
    const unit = scopeUnitName(UNIT, 8);
    const child = ignoresSigterm(mkTempDir('bl-scope-kill-'));
    const controller = new AbortController();
    try {
      const wait = scopedSpawn(unit)(child.command, child.args, {
        cwd: mkTempDir('bl-scope-kill-cwd-'),
        signal: controller.signal,
        sigkillAfter: 300,
      });
      await child.ready();
      controller.abort();
      const r = await wait;
      assert.equal(r.signal, 'SIGKILL');
      assert.equal(r.error?.message, 'The operation was aborted');
      const delays = timers.map(({ ms }) => ms);
      assert.ok(delays.includes(300), `the delays of the timers: ${delays}`);
    } finally {
      stopScope(unit);
    }
  },
);

test('a scope whose command left nothing is gone at once and lists nothing', { skip }, async () => {
  const unit = scopeUnitName(UNIT, 2);
  const r = await scopedSpawn(unit)('true', [], { stdio: 'ignore' });
  assert.equal(r.status, 0);
  assert.deepEqual(scopeProcesses(unit), []);
});

test('stopping a scope that ended on its own after it was listed is a success', { skip }, () => {
  // Its last process exits between the listing and the stop: `systemctl stop`
  // then fails with "not loaded", and the step must not escalate for it.
  const unit = scopeUnitName(UNIT, 7);
  assert.deepEqual(stopScope(unit), { ok: true });
});

// A systemctl that fails or answers nonsense is never read as "gone", "no
// processes" or "stopped". A fake `systemctl` on PATH plays
// each answer: `is-active` prints FAKE_STATE (nothing when unset) and exits
// FAKE_ACTIVE_EXIT; `show -p ControlGroup` prints FAKE_CG and exits FAKE_CG_EXIT;
// `stop` exits FAKE_STOP_EXIT; `show -p Id` exits FAKE_ID_EXIT.
test('scope_management_query_failure_escalates: process-scope.js', { skip: process.platform !== 'linux' }, () => {
  const bin = mkTempDir('bl-fake-systemctl-');
  writeFileSync(
    join(bin, 'systemctl'),
    `#!/bin/sh
case "$2" in
  is-active) [ -n "$FAKE_STATE" ] && echo "$FAKE_STATE"; exit "\${FAKE_ACTIVE_EXIT:-0}" ;;
  stop) exit "\${FAKE_STOP_EXIT:-0}" ;;
  show) case "$4" in
    ControlGroup) printf '%s\\n' "$FAKE_CG"; exit "\${FAKE_CG_EXIT:-0}" ;;
    Id) exit "\${FAKE_ID_EXIT:-0}" ;;
  esac ;;
esac
exit 1
`,
  );
  chmodSync(join(bin, 'systemctl'), 0o755);
  const unit = 'bl-t-fake-1-1';
  const saved = { ...process.env };
  const as = (env, fn) => {
    for (const k of Object.keys(process.env)) if (k.startsWith('FAKE_')) delete process.env[k];
    Object.assign(process.env, env, { PATH: `${bin}${delimiter}${saved.PATH}` });
    try {
      return fn();
    } finally {
      process.env.PATH = saved.PATH;
    }
  };
  const missing = join(bin, 'no-such-cgroup');
  const cases = [
    // [what, env, call, expected: 'throws' | value]
    ['is-active fails with no state', { FAKE_ACTIVE_EXIT: '1' }, () => scopeActive(unit), 'throws'],
    ['is-active says inactive', { FAKE_STATE: 'inactive', FAKE_ACTIVE_EXIT: '4' }, () => scopeActive(unit), false],
    ['is-active says failed', { FAKE_STATE: 'failed', FAKE_ACTIVE_EXIT: '3' }, () => scopeActive(unit), false],
    ['is-active says active', { FAKE_STATE: 'active' }, () => scopeActive(unit), true],
    ['is-active exits 0 with no state', {}, () => scopeActive(unit), true],
    [
      'is-active says deactivating, exits 3',
      { FAKE_STATE: 'deactivating', FAKE_ACTIVE_EXIT: '3' },
      () => scopeActive(unit),
      true,
    ],
    ['listing of a gone scope', { FAKE_STATE: 'inactive', FAKE_ACTIVE_EXIT: '3' }, () => scopeProcesses(unit), []],
    ['listing, is-active fails', { FAKE_ACTIVE_EXIT: '1' }, () => scopeProcesses(unit), 'throws'],
    ['listing, ControlGroup fails', { FAKE_STATE: 'active', FAKE_CG_EXIT: '1' }, () => scopeProcesses(unit), 'throws'],
    ['listing, ControlGroup empty', { FAKE_STATE: 'active', FAKE_CG: '' }, () => scopeProcesses(unit), 'throws'],
    ['listing, ControlGroup malformed', { FAKE_STATE: 'active', FAKE_CG: 'n/a' }, () => scopeProcesses(unit), 'throws'],
    [
      'listing, cgroup unreadable',
      { FAKE_STATE: 'active', FAKE_CG: `/../../..${missing}` },
      () => scopeProcesses(unit),
      'throws',
    ],
    ['stop ok, check fails', { FAKE_ACTIVE_EXIT: '1' }, () => stopScope(unit).ok, false],
    ['stop ok, still active', { FAKE_STATE: 'active' }, () => stopScope(unit).ok, false],
    ['stop fails, check fails', { FAKE_STOP_EXIT: '1', FAKE_ACTIVE_EXIT: '1' }, () => stopScope(unit).ok, false],
    ['stop fails, still active', { FAKE_STOP_EXIT: '1', FAKE_STATE: 'active' }, () => stopScope(unit).ok, false],
    [
      'stop fails, scope gone',
      { FAKE_STOP_EXIT: '5', FAKE_STATE: 'inactive', FAKE_ACTIVE_EXIT: '4' },
      () => stopScope(unit).ok,
      true,
    ],
    ['stop ok, scope gone', { FAKE_STATE: 'inactive', FAKE_ACTIVE_EXIT: '3' }, () => stopScope(unit).ok, true],
    ['stale discovery fails', { FAKE_ID_EXIT: '1' }, () => staleScopes('T-fake'), 'throws'],
    ['stale discovery finds none', {}, () => staleScopes('T-fake'), []],
  ];
  for (const [what, env, call, want] of cases) {
    if (want === 'throws') assert.throws(() => as(env, call), Error, what);
    else assert.deepEqual(as(env, call), want, what);
  }

  // The kernel removes the cgroup between the open and the read of
  // `cgroup.procs`: the read fails with ENODEV, not ENOENT. A scope that is
  // then inactive lists nothing; one still active throws.
  const realRead = fs.readFileSync;
  const removedWhileRead =
    (afterwards) =>
    (path, ...rest) => {
      if (!String(path).endsWith('cgroup.procs')) return realRead(path, ...rest);
      Object.assign(process.env, afterwards);
      throw Object.assign(new Error(`ENODEV: no such device, read`), { code: 'ENODEV' });
    };
  const cg = { FAKE_STATE: 'active', FAKE_CG: '/' };
  for (const [what, afterwards, want] of [
    ['cgroup removed while read, scope gone', { FAKE_STATE: 'inactive', FAKE_ACTIVE_EXIT: '3' }, []],
    ['cgroup removed while read, scope active', {}, 'throws'],
  ]) {
    fs.readFileSync = removedWhileRead(afterwards);
    syncBuiltinESMExports();
    try {
      if (want === 'throws') assert.throws(() => as(cg, () => scopeProcesses(unit)), Error, what);
      else
        assert.deepEqual(
          as(cg, () => scopeProcesses(unit)),
          want,
          what,
        );
    } finally {
      fs.readFileSync = realRead;
      syncBuiltinESMExports();
    }
  }
});

// A query (`is-active`, `show`) and the probe are not recorded; `systemctl stop` is. The
// stop is bl's own cleanup, so its start record names no box, also inside one.
test(
  'the history records systemctl stop, with no box also inside a box, and no systemctl query or probe',
  { skip: process.platform !== 'linux' },
  async () => {
    const bin = mkTempDir('bl-fake-systemd-');
    writeFileSync(join(bin, 'systemctl'), '#!/bin/sh\n[ "$2" = is-active ] && { echo inactive; exit 3; }\nexit 0\n');
    writeFileSync(join(bin, 'systemd-run'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(bin, 'systemctl'), 0o755);
    chmodSync(join(bin, 'systemd-run'), 0o755);
    // A fresh copy of the module, whose probe has not run yet.
    const fresh = await import(`${pathToFileURL(join(import.meta.dirname, 'process-scope.js'))}?record`);
    const saved = process.env.PATH;
    process.env.PATH = `${bin}${delimiter}${saved}`;
    let lines;
    let records;
    try {
      ({ lines, records } = await recording(() =>
        inBox({ run: '2026-12-16T10:00:00.000Z-1-00', item: 'S-1', box: 'merge_unit/merge' }, () => {
          assert.deepEqual(fresh.scopeAvailable(), { ok: true });
          assert.equal(fresh.scopeActive('bl-t-1-1'), false);
          assert.deepEqual(fresh.staleScopes('T-fake'), []);
          assert.deepEqual(fresh.stopScope('bl-t-1-1'), { ok: true });
        }),
      ));
    } finally {
      process.env.PATH = saved;
    }
    assert.deepEqual(
      lines.map((l) => l.argv),
      [['systemctl', '--user', 'stop', 'bl-t-1-1.scope']],
    );
    assert.deepEqual(
      records.map(({ kind, box }) => ({ kind, box })),
      [{ kind: 'command_start', box: undefined }],
    );
  },
);

test("staleScopes finds a dead bl's scope of the unit, not this bl's", { skip }, async () => {
  // Above any pid_max (at most 2^22), so no process has it.
  const dead = scopeUnitName(UNIT, 3, 4_999_999);
  const mine = scopeUnitName(UNIT, 4);
  try {
    for (const u of [dead, mine]) {
      const r = await scopedSpawn(u)('bash', ['-c', 'setsid sleep 300 & exit 0'], { stdio: 'ignore' });
      assert.equal(r.status, 0);
    }
    assert.deepEqual(staleScopes(UNIT), [dead]);
    assert.deepEqual(staleScopes(`${UNIT}-other`), [], 'another unit has none');
  } finally {
    assert.deepEqual(stopScope(dead), { ok: true });
    assert.deepEqual(stopScope(mine), { ok: true });
  }
  assert.deepEqual(staleScopes(UNIT), []);
});

// runScopedChild: the scoped long child of plugins and agent sessions.
test('runScopedChild runs the child in a new scope of the unit, and stops it afterwards', { skip }, async () => {
  const pidFile = join(mkTempDir('bl-scoped-child-'), 'pid');
  const { result, unit, stop } = await runScopedChild(
    'sh',
    ['-c', `setsid sleep 300 >/dev/null 2>&1 & echo $! > ${pidFile}; cat /proc/self/cgroup; exit 3`],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    'T-scoped',
  );
  assert.equal(result.status, 3, String(result.stderr));
  assert.match(String(unit), /^bl-t-scoped-\d+-\d+$/);
  assert.match(String(result.stdout), new RegExp(`/${unit}\\.scope$`, 'm'));
  assert.deepEqual(stop, { ok: true });
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(
    eventually(() => !isPidAlive(pid)),
    `the leftover sleep ${pid} is stopped with its scope`,
  );
  const second = await runScopedChild('true', [], { stdio: 'ignore' }, 'T-scoped');
  assert.notEqual(second.unit, unit, 'each child gets a scope of its own');
});

// The command history records the requested child, not the
// `systemd-run` that execs it, for every caller of the wrapper (a task item's
// or a plugin's `sh`, open_pr's `git`, bl-child's `node`), and nothing for an
// agent session (`record: false`).
test('scoped_child_records_the_requested_argv', { skip }, async () => {
  const rows = [
    // [the child, its options, the argv the history records (null: none)]
    [['sh', ['-e', '-c', 'exit 3']], {}, ['sh', '-e', '-c', 'exit 3']],
    [['git', ['--version']], {}, ['git', '--version']],
    [[process.execPath, ['-e', '0']], {}, [process.execPath, '-e', '0']],
    [['true', []], { record: false }, null],
  ];
  for (const [[command, args], opts, want] of rows) {
    const { result, lines } = await recording(() =>
      runScopedChild(command, args, { stdio: 'ignore', ...opts }, 'T-recorded'),
    );
    assert.ok(result.unit, 'the child ran in a scope');
    const children = lines.filter((l) => l.argv[0] !== 'systemctl');
    assert.deepEqual(
      children.map((l) => ({ argv: l.argv, exit: l.exit })),
      want === null ? [] : [{ argv: want, exit: result.result.status }],
      command,
    );
  }
});

test(
  'with scopeAvailable() false, runScopedChild runs a plain long child',
  { skip: process.platform !== 'linux' },
  () => {
    // A `systemd-run` that fails makes the probe say no, in a process of its own: the probe is cached.
    const bin = mkTempDir('bl-fake-systemd-run-');
    writeFileSync(join(bin, 'systemd-run'), '#!/bin/sh\nexit 1\n');
    chmodSync(join(bin, 'systemd-run'), 0o755);
    const script = join(mkTempDir('bl-scoped-child-script-'), 'run.mjs');
    const scopeModule = JSON.stringify(pathToFileURL(join(import.meta.dirname, 'process-scope.js')).href);
    writeFileSync(
      script,
      [
        `import { runScopedChild } from ${scopeModule};`,
        `const opts = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] };`,
        `const { result, unit, stop } = await runScopedChild('cat', ['/proc/self/cgroup'], opts, 'T-plain');`,
        `process.stdout.write(JSON.stringify({ status: result.status, stdout: result.stdout, unit, stop }));`,
      ].join('\n'),
    );
    const child = runChild(process.execPath, [script], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` },
    });
    assert.equal(child.status, 0, String(child.stderr));
    const r = JSON.parse(String(child.stdout));
    assert.deepEqual({ status: r.status, unit: r.unit, stop: r.stop }, { status: 0, unit: null, stop: { ok: true } });
    assert.doesNotMatch(r.stdout, /bl-t-plain-/);
  },
);
