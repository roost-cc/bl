// Only the store write writes backlog files (F-137 D6): in the code of next/
// (`test/` and `*.test.js` left out), no module other than store/write.js
// imports lib/atomic-write.js. The other writers write no backlog file:
// commands/merge-driver.js (F-148 D6) replaces git's temporary file of ours,
// `%A`, and git then writes the backlog file; config/operator-file.js (F-157
// D4) replaces a file of the operator's directory; commands/ops/report.js
// (F-174 D6) writes the report page under `reports/`, which is gitignored output
// and not backlog data; commands/seed-files.js (F-193, "`bl-init`"; F-226,
// contract 5) copies a seed pattern into a directory that is not a backlog yet,
// or one whose configuration may not load, with no configuration to start a
// store write on; migrate/txn.js (F-146 D1) is the one-off migration's
// transaction, which writes a backlog that is in neither the old nor the new
// format until its last step, so the store write's checks cannot run on it, and
// F-223 deletes it after the real run. An import counts in every form the layer rule reads
// (`fileImports`), and a symlink counts as the file it points to.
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

/** The modules that may import lib/atomic-write.js: the store write and the writers of no backlog file. */
const ALLOWED = [
  join('store', 'write.js'),
  join('commands', 'merge-driver.js'),
  join('config', 'operator-file.js'),
  join('commands', 'ops', 'report.js'),
  join('commands', 'seed-files.js'),
  join('migrate', 'txn.js'),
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
