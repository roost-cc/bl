// Only the store write writes backlog files: in the code of next/ (`test/`
// and `*.test.js` left out), no module other than store/write.js imports
// lib/atomic-write.js. The other writers write no backlog file:
// commands/merge-driver.js replaces git's temporary file of ours, `%A`, and git
// then writes the backlog file; config/operator-file.js replaces a file of the
// operator's directory; commands/ops/report.js writes the report page under
// `reports/`, which is gitignored output and not backlog data;
// commands/seed-files.js copies a seed pattern into a directory that is not a backlog yet,
// or one whose configuration may not load, with no configuration to start a
// store write on. store/follow.js writes the files that a commit changed, when
// the checkout follows it.
//
// Only store/follow.js takes the backlog lock: no other module of the code
// imports `withLock` or `acquireLock` of lib/lock.js, so every take of the
// lock finishes the journal that a killed bl left before it does anything else.
//
// An import counts in every form the layer rule reads (`fileImports`), and a
// symlink counts as the file it points to.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'fs';
import { dirname, join, sep } from 'path';
import { fileURLToPath } from 'url';
import { realOrResolved } from '../lib/real-path.js';
import { codeFiles, fileImports } from './helpers/source-ast.js';
import { mkTempDir } from './helpers/tempdir.js';

const NEXT = fileURLToPath(new URL('../', import.meta.url));
const ATOMIC_WRITE = join('lib', 'atomic-write.js');
const LOCK = join('lib', 'lock.js');
/** The names of lib/lock.js that take the backlog lock. */
const TAKES = ['withLock', 'acquireLock', '*'];
/** The one module that may take the backlog lock. */
const LOCK_TAKER = join('store', 'follow.js');

/** The modules that may import lib/atomic-write.js: the store write and the writers of no backlog file. */
const ALLOWED = [
  join('store', 'write.js'),
  join('store', 'follow.js'),
  join('commands', 'merge-driver.js'),
  join('config', 'operator-file.js'),
  join('commands', 'ops', 'report.js'),
  join('commands', 'seed-files.js'),
];

/**
 * The files of the code of `next`, besides the `ALLOWED` modules, that import
 * lib/atomic-write.js: `["<file>:<line>"]`.
 * @param {string} next  a next/ tree
 */
export function atomicWriteImporters(next) {
  const target = realOrResolved(join(next, ATOMIC_WRITE));
  return codeFiles(next)
    .filter(({ file }) => !ALLOWED.includes(file))
    .flatMap(({ file }) =>
      fileImports(join(next, file))
        .filter((i) => i.target === target)
        .map((i) => `${file}:${i.line}`),
    );
}

test('in the code of next/, only the allowed modules import lib/atomic-write.js', () => {
  assert.deepEqual(atomicWriteImporters(NEXT), []);
});

test('the guard finds another module that imports lib/atomic-write.js, and passes its tests and the allowed modules', () => {
  const next = mkTempDir('bl-store-writes-');
  const IMPORT = "import { atomicWriteFile } from '../lib/atomic-write.js';\n";
  const files = {
    [ATOMIC_WRITE]: 'export function atomicWriteFile() {}\n',
    ...Object.fromEntries(ALLOWED.map((file) => [file, IMPORT])),
    [join('store', 'write.test.js')]: IMPORT,
    [join('steps', 'save.js')]: `const x = 1;\n${IMPORT}`,
    [join('store', 'items.js')]: "export * from '../lib/atomic-write.js';\n",
    [join('commands', 'new.js')]: "import { withLock } from '../lib/lock.js';\n",
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(next, path)), { recursive: true });
    writeFileSync(join(next, path), text);
  }
  assert.deepEqual(atomicWriteImporters(next), [`steps${sep}save.js:2`, `store${sep}items.js:1`]);
});

/**
 * The files of the code of `next`, besides `LOCK_TAKER`, that import a name of
 * lib/lock.js that takes the backlog lock: `["<file>:<line>"]`.
 * @param {string} next  a next/ tree
 */
export function lockTakers(next) {
  const target = realOrResolved(join(next, LOCK));
  return codeFiles(next)
    .filter(({ file }) => file !== LOCK_TAKER)
    .flatMap(({ file }) =>
      fileImports(join(next, file))
        .filter((i) => i.target === target && i.names.some((name) => TAKES.includes(name)))
        .map((i) => `${file}:${i.line}`),
    );
}

test('in the code of next/, only store/follow.js imports the names of lib/lock.js that take the backlog lock', () => {
  assert.deepEqual(lockTakers(NEXT), []);
});

test('the lock guard finds another module that takes the backlog lock, and passes its tests and other names', () => {
  const next = mkTempDir('bl-lock-takers-');
  const files = {
    [LOCK]: 'export function withLock() {}\n',
    [LOCK_TAKER]: "import { withLock } from '../lib/lock.js';\n",
    [join('store', 'follow.test.js')]: "import { withLock } from '../lib/lock.js';\n",
    [join('commands', 'new.js')]:
      "import { LOCK_FILE } from '../lib/lock.js';\nimport { acquireLock as take } from '../lib/lock.js';\n",
    [join('engine', 'runner.js')]: "export * from '../lib/lock.js';\n",
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(next, path)), { recursive: true });
    writeFileSync(join(next, path), text);
  }
  assert.deepEqual(lockTakers(next), [`commands${sep}new.js:2`, `engine${sep}runner.js:1`]);
});
