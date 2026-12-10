/**
 * F-218 review round 1: the `test:top` script of package.json fails when
 * `go test` exits non-zero, also when `go-junit-report` exits 0 because the
 * output names no failed test (go dies, or top/go.mod is stale). It also
 * removes the `.cover` file of an earlier run, so the LCOV converter never
 * reads it. A stub `go` on PATH stands in for go test and the module tools.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { mkTempDir } from '../helpers/tempdir.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SCRIPT = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).scripts['test:top'];

// `go … test …` prints STUB_TEST_OUT and exits STUB_TEST_EXIT; the reporter
// exits STUB_REPORT_EXIT; gcov2lcov exits 0.
const STUB_GO = `#!/bin/sh
case " $* " in
  *" test "*) printf '%s' "$STUB_TEST_OUT"; exit "$STUB_TEST_EXIT" ;;
  *" go-junit-report "*) exit "$STUB_REPORT_EXIT" ;;
  *" gcov2lcov "*) exit 0 ;;
esac
exit 2
`;

const CASES = [
  { name: 'go test passes', testExit: 0, reportExit: 0, out: 'ok\n', fails: false },
  { name: 'go test dies with no output', testExit: 1, reportExit: 0, out: '', fails: true },
  { name: 'stale go.mod', testExit: 1, reportExit: 0, out: 'go: updates to go.mod needed\n', fails: true },
  { name: 'a test fails', testExit: 1, reportExit: 1, out: '--- FAIL: TestX\nFAIL\n', fails: true },
];

for (const c of CASES) {
  test(`go test failure fails the script: ${c.name}`, (t) => {
    const dir = mkTempDir('bl-test-top-');
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, 'bin'));
    mkdirSync(join(dir, 'top'));
    mkdirSync(join(dir, 'reports'));
    writeFileSync(join(dir, 'bin', 'go'), STUB_GO);
    chmodSync(join(dir, 'bin', 'go'), 0o755);
    writeFileSync(join(dir, 'reports', 'top.cover'), 'mode: set\n');
    const env = {
      ...process.env,
      PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
      STUB_TEST_EXIT: String(c.testExit),
      STUB_REPORT_EXIT: String(c.reportExit),
      STUB_TEST_OUT: c.out,
    };
    const result = spawnSync('sh', ['-c', SCRIPT], {
      cwd: dir,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.equal(result.status !== 0, c.fails, `exit ${result.status}: ${result.stderr}`);
    assert.equal(existsSync(join(dir, 'reports', 'top.cover')), false, 'the earlier run’s .cover file is removed');
  });
}
