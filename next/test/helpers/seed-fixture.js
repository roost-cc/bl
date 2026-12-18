/**
 * Fixture seeds for the tests of `commands/seed-files.js`, `commands/init.js` and
 * `commands/reseed.js`: a seed directory on the disk, a local HTTP server over a seed root, the
 * files of a directory tree, the mode of a file, a run of a program with its output captured, and
 * the names of the files that a call writes.
 */

import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'fs';
import { createServer } from 'http';
import { basename, dirname, join, relative } from 'path';
import { stringify } from 'yaml';
import { checkValue } from '../../config/check.js';
import { _hooks } from '../../lib/atomic-write.js';

/**
 * Write a seed at `dir`: each file of `files` (path → text), and a `seed.yaml` that lists them,
 * with `base` when it is given. `seed` replaces the whole `seed.yaml` value when it is given.
 * @param {string} dir
 * @param {Record<string, string>} files
 * @param {{ base?: string, seed?: unknown }} [options]
 */
export function writeSeed(dir, files, { base, seed } = {}) {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  mkdirSync(dir, { recursive: true });
  const value = seed ?? { files: Object.keys(files), ...(base === undefined ? {} : { base }) };
  writeFileSync(join(dir, 'seed.yaml'), stringify(value));
}

/**
 * A local HTTP server that serves the files under `root` and answers 404 for anything else. It
 * closes when the test ends. With `gate`, it answers each request only when `gate` of the
 * request's path resolves.
 * @param {import('node:test').TestContext} t
 * @param {string} root
 * @param {{ gate?: (path: string) => Promise<unknown> }} [options]
 * @returns {Promise<URL>} the server's root URL
 */
export async function serve(t, root, { gate } = {}) {
  const server = createServer(async (req, res) => {
    const path = join(root, decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname));
    await gate?.(path);
    let body;
    try {
      body = readFileSync(path);
    } catch {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200).end(body);
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', () => done(undefined)));
  t.after(() => new Promise((done) => server.close(done)));
  const { port } = /** @type {import('net').AddressInfo} */ (server.address());
  return new URL(`http://127.0.0.1:${port}/`);
}

/**
 * The path and text of each regular file under `dir`, sorted by path, without the files under a
 * top directory of `skip`.
 * @param {string} dir
 * @param {string[]} [skip]
 * @returns {[string, string][]}
 */
export function tree(dir, skip = []) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !skip.includes(relative(dir, entry.parentPath).split('/')[0]))
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return /** @type {[string, string]} */ ([relative(dir, path), readFileSync(path, 'utf8')]);
    })
    .sort(([a], [b]) => (a < b ? -1 : 1));
}

/**
 * The mode bits of the file at `path`.
 * @param {string} path
 */
export const modeOf = (path) => statSync(path).mode & 0o7777;

/**
 * Run the program `fn` (`init` or `reseed`) in this process and give its exit code, its stderr and
 * stdout's JSON lines, each checked against `schema`. The program writes strings; while it awaits a
 * read, the test runner writes its own report to stdout as bytes, and those pass through.
 * @param {() => Promise<number>} fn
 * @param {Record<string, unknown>} schema  the JSON Schema of one line of the program's output
 * @returns {Promise<{ code: number, stderr: string, records: any[] }>}
 */
export async function runProgram(fn, schema) {
  /** @type {string[]} */
  const out = [];
  /** @type {string[]} */
  const err = [];
  const { write: stdout } = process.stdout;
  const { write: stderr } = process.stderr;
  /** A write that keeps a string in `into` and passes anything else to `write`. */
  const capture =
    (/** @type {string[]} */ into, /** @type {Function} */ write, /** @type {NodeJS.WriteStream} */ stream) =>
    (/** @type {unknown} */ chunk, /** @type {unknown[]} */ ...rest) =>
      typeof chunk === 'string' ? into.push(chunk) > 0 : write.call(stream, chunk, ...rest);
  process.stdout.write = /** @type {any} */ (capture(out, stdout, process.stdout));
  process.stderr.write = /** @type {any} */ (capture(err, stderr, process.stderr));
  let code;
  try {
    code = await fn();
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
  const records = out
    .join('')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  for (const record of records) assert.deepEqual(checkValue(schema, record), [], JSON.stringify(record));
  return { code, stderr: err.join(''), records };
}

/**
 * Run `fn`, and give what it returns and the base name of each file that `atomicWriteFile` renames
 * or links into place meanwhile, in order. The staging file is `<name>.<pid>.<random>.tmp`.
 * @template T
 * @param {() => T | Promise<T>} fn
 * @returns {Promise<{ result: T, written: string[] }>}
 */
export async function writtenBy(fn) {
  /** @type {string[]} */
  const written = [];
  _hooks.beforeRename = (tmp) => written.push(basename(tmp).replace(/\.\d+\.\w+\.tmp$/, ''));
  try {
    return { result: await fn(), written };
  } finally {
    _hooks.beforeRename = null;
  }
}
