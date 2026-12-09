/**
 * init.js — the program `bl-init` (F-193, Design, "`bl-init`"; D-462, D-501).
 *
 * `bl-init <pattern> [<dir>]` copies the seed pattern `<seedRoot>/<pattern>/`
 * into `<dir>`, the current directory when it is not given:
 *
 * 1. A missing or unknown pattern, or a wrong number of arguments, is a usage
 *    error: the usage line and the pattern names (the directories of
 *    `seedRoot`) go to stderr, nothing is written, and the exit code is 2.
 * 2. It creates `<dir>` when it does not exist, and copies every regular file
 *    of the pattern, dot files included, to the same relative path, in sorted
 *    path order. Each file is written whole or not at all, and never over a
 *    file that exists or appears meanwhile
 *    (`atomicWriteFile(..., { exclusive: true })`): such a file keeps its text
 *    and is not printed, as `writeSeed` of `src/init.js` leaves it. Anything
 *    else at a seed path (a directory, a symlink that does not end at a
 *    regular file) is an error.
 * 3. It prints one JSON line `{ "path": <path relative to dir> }` per copied
 *    file (`INIT_RECORD_SCHEMA`), and exits 0.
 * 4. When `<dir>` is not inside a git work tree, it prints one warning on
 *    stderr, also when it copied nothing. stdout holds only the records.
 *
 * It loads no configuration and reads no view, as `bl-validate` does. It runs
 * no `git init`, makes no commit and writes no git config. Any other error is
 * one line `bl-init: <message>` on stderr and exit 1.
 */

import { mkdirSync, readFileSync, readdirSync, statSync } from 'fs';
import { dirname, join, resolve } from 'path';
import { atomicWriteFile } from '../lib/atomic-write.js';
import { gitTry } from '../lib/child.js';

/** The program's name, which starts each line it prints on stderr. */
const PROG = 'bl-init';

/** The usage line. */
const USAGE = `usage: ${PROG} <pattern> [<dir>]`;

/** The JSON Schema of one line of `bl-init`'s output (D-461, D-462). */
export const INIT_RECORD_SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'init-record.schema.json',
  title: 'One file that bl-init copied',
  description: 'path is the copied file, relative to the directory bl-init copied into.',
  type: 'object',
  required: ['path'],
  properties: {
    path: { type: 'string', minLength: 1 },
  },
  additionalProperties: false,
});

/**
 * The names of the patterns: the directories of `seedRoot`, sorted.
 * @param {string} seedRoot
 * @returns {string[]}
 */
const patternNames = (seedRoot) =>
  readdirSync(seedRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

/**
 * The paths of the regular files under `root`, relative to it, dot files
 * included, in sorted order.
 * @param {string} root
 * @param {string} [prefix]  the path of `root` relative to the pattern
 * @returns {string[]}
 */
function regularFiles(root, prefix = '') {
  return readdirSync(root, { withFileTypes: true })
    .flatMap((entry) => {
      const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) return regularFiles(join(root, entry.name), path);
      return entry.isFile() ? [path] : [];
    })
    .sort();
}

/**
 * Copy `path` of `pattern` into `dir`, unless a regular file (or a symlink to
 * one) is there. Anything else at `path` (a directory, a symlink to one, a
 * dangling symlink) is an error, so `bl-init` never exits 0 with a seed file
 * missing.
 * @returns {boolean} whether it copied the file
 */
function copy(pattern, dir, path) {
  const target = join(dir, path);
  mkdirSync(dirname(target), { recursive: true });
  try {
    atomicWriteFile(dir, target, readFileSync(join(pattern, path)), { exclusive: true });
    return true;
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST') throw error;
    if (statSync(target, { throwIfNoEntry: false })?.isFile()) return false;
    throw new Error(`${path} exists in ${dir} and is not a regular file`);
  }
}

/**
 * Run `bl-init`.
 * @param {string[]} argv  the arguments after the program name: `<pattern> [<dir>]`
 * @param {{ seedRoot: string }} options  `seedRoot` is the directory that holds one directory per pattern
 * @returns {number} the exit code: 2 for a usage error, 1 for any other error, else 0
 */
export function init(argv, { seedRoot }) {
  try {
    const names = patternNames(seedRoot);
    const [name, given] = argv;
    if (argv.length < 1 || argv.length > 2 || !names.includes(name)) {
      process.stderr.write(`${USAGE}\npatterns: ${names.join(' ')}\n`);
      return 2;
    }
    const dir = resolve(given ?? '.');
    mkdirSync(dir, { recursive: true });
    const pattern = join(seedRoot, name);
    for (const path of regularFiles(pattern)) {
      if (copy(pattern, dir, path)) process.stdout.write(`${JSON.stringify({ path })}\n`);
    }
    const inside = gitTry(dir, ['rev-parse', '--is-inside-work-tree']);
    if (inside.code !== 0 || inside.stdout.trim() !== 'true') {
      process.stderr.write(
        `${PROG}: ${given ?? dir} is not in a git repository; bl commits every backlog change, so run git init there\n`,
      );
    }
    return 0;
  } catch (error) {
    process.stderr.write(`${PROG}: ${/** @type {Error} */ (error).message}\n`);
    return 1;
  }
}
