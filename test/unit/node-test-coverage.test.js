/**
 * F-218 review round 1: the coverage of `test/helpers/node-test.sh` counts
 * bl's product code only (Design §2). It runs one `next/` test file, which
 * imports helpers from `next/test/`, and reads the LCOV report's file names.
 * From a symlinked checkout the report still names the product files.
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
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

// Review round 2: node-test.sh puts the checkout path into its coverage globs,
// so each glob character in it must match itself. Each row is a small checkout
// in a directory of that name. Its test imports one file of each kind, and the
// report must name the product file only. "../other" is outside the checkout.
const CHECKOUT_NAMES = [
  'plain',
  'with space',
  '[copy]',
  'star*',
  'question?',
  'brace{copy}',
  '{a,b}',
  'paren(x)',
  '+(x)',
  'a,b',
];
const MINI_FILES = {
  'src/math.js': 'export const one = 1;\n',
  'test/helpers/h.js': 'export const two = 2;\n',
  'next/test/helpers/h.js': 'export const three = 3;\n',
  'node_modules/m/index.js': 'export const four = 4;\n',
  '../other/x.js': 'export const five = 5;\n',
  'test/unit/math.test.js': [
    "import { test } from 'node:test';",
    "import { one } from '../../src/math.js';",
    "import { two } from '../helpers/h.js';",
    "import { three } from '../../next/test/helpers/h.js';",
    "import { four } from '../../node_modules/m/index.js';",
    "import { five } from '../../../other/x.js';",
    "test('sum', () => { if (one + two + three + four + five !== 15) throw new Error('sum'); });",
    '',
  ].join('\n'),
};

describe('coverage handles glob characters in the checkout path', { concurrency: true }, () => {
  for (const name of CHECKOUT_NAMES) {
    test(name, (t) => {
      const base = mkTempDir('bl-checkout-glob-');
      t.after(() => rmSync(base, { recursive: true, force: true }));
      const root = join(base, `bl ${name}`);
      for (const [file, text] of Object.entries(MINI_FILES)) {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), text);
      }
      writeFileSync(join(root, 'package.json'), '{ "type": "module" }\n');
      for (const helper of ['node-test.sh', 'without-repo-env.sh']) {
        symlinkSync(join(ROOT, 'test/helpers', helper), join(root, 'test/helpers', helper));
      }
      const result = spawnSync('bash', [join(root, 'test/helpers/node-test.sh'), 'probe', 'test/unit/math.test.js'], {
        cwd: root,
        env: ENV,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stdout, /ℹ pass 1/);
      const files = readFileSync(join(root, 'reports/probe.lcov'), 'utf8')
        .split('\n')
        .filter((line) => line.startsWith('SF:'));
      assert.deepEqual(files, ['SF:src/math.js']);
    });
  }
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
