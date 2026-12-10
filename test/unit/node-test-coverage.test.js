/**
 * F-218 review round 1: the coverage of `test/helpers/node-test.sh` counts
 * bl's product code only (Design §2). It runs one `next/` test file, which
 * imports helpers from `next/test/`, and reads the LCOV report's file names.
 * From a symlinked checkout the report still names the product files.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import { readFileSync, rmSync, symlinkSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { mkTempDir } from '../helpers/tempdir.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
// It imports next/test/helpers/streams.js and needs no tool outside the unit stage's.
const TEST_FILE = 'next/lib/stderr.test.js';

// The test's own NODE_TEST_CONTEXT would make the inner `node --test` a child runner.
const ENV = { ...process.env };
delete ENV.NODE_TEST_CONTEXT;

/** Run node-test.sh from `root` on TEST_FILE; return the LCOV report's file names. */
function coveredFiles(t, root) {
  const name = `probe-${process.pid}`;
  t.after(() => {
    for (const ext of ['lcov', 'xml']) rmSync(join(ROOT, 'reports', `${name}.${ext}`), { force: true });
  });
  const result = spawnSync('bash', [join(root, 'test/helpers/node-test.sh'), name, TEST_FILE], {
    cwd: root,
    env: { ...ENV, PWD: root },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  return readFileSync(join(ROOT, 'reports', `${name}.lcov`), 'utf8')
    .split('\n')
    .filter((line) => line.startsWith('SF:'))
    .map((line) => line.slice(3));
}

test('lcov reports name no file under next/test', (t) => {
  const files = coveredFiles(t, ROOT);
  assert.ok(
    files.some((file) => file.startsWith('next/lib/')),
    `no product file in ${files.join(', ')}`,
  );
  assert.deepEqual(
    files.filter((file) => /(^|\/)next\/test\//.test(file)),
    [],
  );
});

test('a symlinked checkout reports its product files', (t) => {
  const dir = mkTempDir('bl-checkout-link-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const link = join(dir, 'bl');
  symlinkSync(ROOT, link);
  const files = coveredFiles(t, link);
  assert.ok(
    files.some((file) => file.startsWith('next/lib/')),
    `no product file in ${files.join(', ')}`,
  );
});
