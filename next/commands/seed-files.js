/**
 * seed-files.js — what `bl-init` and `bl-reseed` share (F-226, contract 5): the registry and a
 * seed chain, the path rule of the ignore file, the write of one file inside a backlog, and
 * `.seed-base/`.
 *
 * 1. The registry `seeds.yaml` (`SEEDS_SCHEMA`) maps a pattern name to a seed URL. Every seed has a
 *    file `seed.yaml` (`SEED_SCHEMA`): `files`, the paths to copy relative to the seed directory,
 *    and an optional `base`, the URL of the seed that this one builds on. A relative URL, in
 *    `seeds.yaml` or in `base`, resolves against the URL of the file that holds it, and a seed URL
 *    gets a final `/` when it has none (`seedUrl`).
 * 2. `readSeed` follows `base` until a seed has none; a seed that comes up twice in one chain is an
 *    error. When two seeds list the same path, the seed nearer to the first one wins. `seed.yaml`
 *    itself is never a seed file. A seed read over HTTP cannot have a `file:` base, so a remote
 *    seed never copies a file of this machine into the backlog. A listed file of a local seed must
 *    resolve inside its seed directory, through any symlink, before it is read (`readLocal`), and
 *    no listed path may be a directory of another, as a seed path or as a backlog path (`oneTree`).
 *    It reads every file before the caller writes anything (`readUrl`: a file, or a plain GET with
 *    Node's `fetch`, no authentication, cache or retry).
 * 3. A seed lists its ignore file as `gitignore`, because npm leaves a file named `.gitignore` out
 *    of a package, and the backlog gets it as `.gitignore` (`backlogPath`; F-226, Decision 10).
 *    Every other path is the same in the seed and the backlog, and a seed cannot list `.gitignore`.
 *    Nor can it list a path that bl owns, or a path under one (`OWNED`): `seed.yaml`, which is the
 *    record of `.seed-base/`, `.seed-base`, which only `writeSeedBase` writes, and `.bl`, which
 *    holds bl's lock and staging files.
 * 4. `writeInside` writes one file whole or not at all (`atomicWriteFile`). Every file and directory
 *    that it makes is inside the backlog: a symlink in the directory path of the file, or in
 *    `.bl/tmp`, is an error (`enter`). With `unchanged`, it replaces a file only while the file
 *    holds the bytes that the caller read, as `removeInside` removes one. One limit stays:
 *    `atomicWriteFile` names its staging file by its path in `.bl/tmp`. So if another process swaps
 *    `.bl` or `.bl/tmp` for a symlink meanwhile, a staging file (which `atomicWriteFile` removes)
 *    or a `tmp` directory can land outside the backlog. Node has no call that opens a path
 *    relative to an open directory.
 * 5. `.seed-base/` (F-226, contracts 2 and 3) holds every file of the seed chain under its seed
 *    path, with mode 0444, and `seed.yaml` (`SEED_BASE_SCHEMA`), which `writeSeedBase` writes after
 *    those files: its presence means that `.seed-base/` is complete, and `readSeedBase` reads it
 *    back. A command that checks `.seed-base/` and then writes the backlog holds `withSeedBaseLock`
 *    from the check to the end of `writeSeedBase`.
 */

import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  statSync,
  unlinkSync,
} from 'fs';
import { basename, dirname, join, relative, sep } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { parse, stringify } from 'yaml';
import { checkValue, lineOf } from '../config/check.js';
import { SEED_BASE } from '../config/files.js';
import ITEMS_SCHEMA from '../config/schemas/items.schema.json' with { type: 'json' };
import { atomicWriteFile } from '../lib/atomic-write.js';
import { LOCK_DIR } from '../lib/lock.js';
import { withFileLock } from '../lib/lock-wait.js';
import { STAGING_DIR } from '../lib/staging.js';

/** The URL schemes that a seed is read over. */
const SCHEMES = ['file:', 'http:', 'https:'];

/** The file of a seed that names its files and its base, and the record of `.seed-base/`. */
const SEED_FILE = 'seed.yaml';

/** The seed path of the ignore file, which npm would leave out of a package as `.gitignore`. */
const SEED_IGNORE = 'gitignore';

/** The backlog path of the ignore file, which a seed cannot list (`SEED_SCHEMA`). */
const IGNORE = '.gitignore';

export { SEED_BASE };

/** The record of `.seed-base/`, relative to the backlog: its presence means a seed was applied whole. */
export const SEED_RECORD = `${SEED_BASE}/${SEED_FILE}`;

/** The lock file in `LOCK_DIR` of the backlog that `withSeedBaseLock` takes. */
const SEED_BASE_LOCK = 'seed-base.lock';

/** The mode of each file of `.seed-base/`: read-only for everybody. */
const SEED_BASE_MODE = 0o444;

/**
 * The backlog path of the seed path `seedPath` (F-226, contract 4): `.gitignore` for the seed's
 * `gitignore` at the top of the seed, else `seedPath` as it is.
 * @param {string} seedPath
 */
export function backlogPath(seedPath) {
  return seedPath === SEED_IGNORE ? IGNORE : seedPath;
}

/**
 * The paths that bl owns, in the backlog or in `.seed-base/`, so a seed path cannot be one of them
 * or under one: the record `seed.yaml` of `.seed-base/`, `.seed-base/` itself, and the top directory
 * of bl's lock and staging files (`.bl`).
 */
const OWNED = [SEED_FILE, SEED_BASE, ...new Set([LOCK_DIR, STAGING_DIR].map((path) => path.split(sep)[0]))];

/**
 * The rule of one seed path, a listed file of `seed.yaml` and a file of `.seed-base/`: the one
 * relative path rule, which an item type's `dir` uses too, and none of the paths that a seed
 * cannot list: the backlog's ignore file, and a path of `OWNED` or under one.
 */
const SEED_PATH = Object.freeze({
  ...ITEMS_SCHEMA.$defs.RelativePath,
  not: {
    anyOf: [{ const: IGNORE }, { pattern: `^(${OWNED.map((path) => RegExp.escape(path)).join('|')})(/|$)` }],
  },
});

/**
 * Each of `seedPaths` as a pair `[backlog path, seed path]` (`backlogPath`), in sorted order of the
 * backlog path: the order in which `bl-init` and `bl-reseed` write and report the files.
 * @param {Iterable<string>} seedPaths
 * @returns {[string, string][]}
 */
export function backlogPaths(seedPaths) {
  return [...seedPaths]
    .map((seedPath) => /** @type {[string, string]} */ ([backlogPath(seedPath), seedPath]))
    .sort(([a], [b]) => (a < b ? -1 : 1));
}

/** The JSON Schema of a seed's `seed.yaml` (F-194, Decision A1). */
export const SEED_SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'seed.schema.json',
  title: "A seed's files and base",
  description:
    'files are the paths to copy, relative to the seed directory: no leading /, no empty, . or .. segment, no \\. ' +
    `List the ignore file as ${SEED_IGNORE}: the backlog gets it as ${IGNORE}, which a seed cannot list. ` +
    `Nor can a seed list ${OWNED.join(', ')} or a path under one, which bl owns. ` +
    'base is the URL of the seed that this one builds on, relative to this file.',
  type: 'object',
  required: ['files'],
  properties: {
    files: {
      type: 'array',
      minItems: 1,
      uniqueItems: true,
      items: SEED_PATH,
    },
    base: { type: 'string', minLength: 1 },
  },
  additionalProperties: false,
});

/** The JSON Schema of the registry `seeds.yaml`: a map from a pattern name to a seed URL. */
export const SEEDS_SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'seeds.schema.json',
  title: 'The seed patterns that bl-init knows by name',
  description: 'Each value is the URL of a seed directory, relative to this file.',
  type: 'object',
  additionalProperties: { type: 'string', minLength: 1 },
});

/** The JSON Schema of `.seed-base/seed.yaml` (F-226, contract 2). */
export const SEED_BASE_SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'seed-base.schema.json',
  title: 'The seed that .seed-base/ holds',
  description:
    'seed is the pattern name or the absolute URL of the seed, as given to bl-init. ' +
    'commit is the gitHead of the bl that wrote the file, when it had one.',
  type: 'object',
  required: ['seed'],
  properties: {
    seed: { type: 'string', minLength: 1 },
    commit: { type: 'string', minLength: 1 },
  },
  additionalProperties: false,
});

/** The JSON Schema of the part of bl's `package.json` that `blCommit` reads: `commit` of `SEED_BASE_SCHEMA`. */
const MANIFEST_SCHEMA = Object.freeze({
  type: 'object',
  properties: { gitHead: SEED_BASE_SCHEMA.properties.commit },
});

/**
 * The bytes at `url`: a `file:` URL is read from the disk (`readLocal`), an `http:` or `https:` URL
 * with a plain GET. A failed read, a status other than 2xx and any other scheme are an error that
 * names the URL.
 * @param {URL} url
 * @param {string} [root]  for a `file:` URL, the real path of the directory that must hold the file
 * @returns {Promise<Buffer>}
 */
export async function readUrl(url, root) {
  const fail = (/** @type {string} */ reason) => new Error(`cannot read ${url.href}: ${reason}`);
  if (url.protocol === 'file:') return readLocal(url, root, fail);
  if (!SCHEMES.includes(url.protocol)) throw fail(`${url.protocol} is not ${SCHEMES.join(', ')}`);
  let response;
  try {
    response = await fetch(url);
  } catch (error) {
    const { message, cause } = /** @type {Error} */ (error);
    throw fail(cause instanceof Error ? `${message}: ${cause.message}` : message);
  }
  if (!response.ok) throw fail(`HTTP ${response.status} ${response.statusText}`.trimEnd());
  return Buffer.from(await response.arrayBuffer());
}

/**
 * The bytes of the regular file at the `file:` URL `url`. Before it reads a byte, it establishes
 * which file it reads:
 *
 * 1. The real path of `url` (all symlinks resolved) must be inside `root`, when `root` is given.
 * 2. It opens that real path without following a symlink at its end and without blocking (a FIFO
 *    opens at once), and the open file must be a regular file.
 * 3. The real path must still have no symlink, and still name the open file. So a symlink swapped
 *    into the path before the open, also one swapped back after it, is an error.
 *
 * Then it reads the open file, which stays the checked file when its path changes or goes.
 * @param {URL} url
 * @param {string|undefined} root
 * @param {(reason: string) => Error} fail  makes the error of a failed read
 * @returns {Buffer}
 */
function readLocal(url, root, fail) {
  let real;
  try {
    real = realpathSync(fileURLToPath(url));
  } catch (error) {
    throw fail(/** @type {Error} */ (error).message);
  }
  if (root !== undefined && !real.startsWith(root + sep)) {
    throw new Error(`${url.href} resolves to ${real}, outside its seed ${root}`);
  }
  let fd;
  try {
    fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    throw fail(/** @type {Error} */ (error).message);
  }
  try {
    const open = fstatSync(fd);
    if (!open.isFile()) throw fail(`${real} is not a regular file`);
    const now = statSync(real, { throwIfNoEntry: false });
    if (realpathSync(real) !== real || now?.dev !== open.dev || now?.ino !== open.ino) {
      throw fail(`${real} changed while bl opened it`);
    }
    return readFileSync(fd);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === undefined) throw error;
    throw fail(/** @type {Error} */ (error).message);
  } finally {
    closeSync(fd);
  }
}

/**
 * The YAML file at `url`, parsed and checked against `schema`; a fault is an error.
 * @param {URL} url
 * @param {Record<string, unknown>} schema
 * @param {string} [root]  as `readUrl` takes it
 */
export async function readChecked(url, schema, root) {
  const text = (await readUrl(url, root)).toString('utf8');
  let value;
  try {
    value = parse(text);
  } catch (error) {
    throw new Error(`${url.href}: ${/** @type {Error} */ (error).message.split('\n')[0]}`);
  }
  const faults = checkValue(schema, value);
  if (faults.length > 0) throw new Error(faults.map((fault) => lineOf({ ...fault, file: url.href })).join('; '));
  return value;
}

/**
 * `url` as a seed URL: with a final `/` on its path.
 * @param {URL} url
 */
function seedUrl(url) {
  const out = new URL(url);
  if (!out.pathname.endsWith('/')) out.pathname += '/';
  return out;
}

/**
 * Every file of the seed at `url` and of its bases: seed path → bytes, where the seed nearer to
 * `url` wins a path that two seeds list. It reads every `seed.yaml` of the chain first, then every
 * listed file.
 * @param {URL} url  a seed URL
 * @returns {Promise<Map<string, Buffer>>}
 */
export async function readSeed(url) {
  /** @type {{ url: URL, root: string|undefined, files: string[] }[]} nearest first */
  const chain = [];
  for (let next = url; next !== undefined;) {
    if (chain.some((seed) => seed.url.href === next.href)) {
      throw new Error(`base cycle: ${[...chain.map((seed) => seed.url.href), next.href].join(' -> ')}`);
    }
    const file = new URL(SEED_FILE, next);
    const root = localRoot(next, file);
    const seed = await readChecked(file, SEED_SCHEMA, root);
    chain.push({ url: next, root, files: seed.files });
    const base = seed.base === undefined ? undefined : seedUrl(new URL(seed.base, file));
    if (base?.protocol === 'file:' && next.protocol !== 'file:') {
      throw new Error(`${file.href}: a seed read over HTTP cannot have the file: base ${base.href}`);
    }
    next = base;
  }
  const paths = new Set(chain.flatMap((seed) => seed.files));
  oneTree(paths, 'the seed lists');
  oneTree(new Set([...paths].map(backlogPath)), 'the backlog gets');
  /** @type {Map<string, Buffer>} the farthest base first, so a nearer seed's file replaces its path */
  const files = new Map();
  for (const seed of chain.reverse()) {
    for (const path of seed.files) {
      // Each segment is encoded, so a path is never read as a scheme, a query or a fragment.
      const url = new URL(path.split('/').map(encodeURIComponent).join('/'), seed.url);
      files.set(path, await readUrl(url, seed.root));
    }
  }
  return files;
}

/**
 * Throw when one path is a directory of another, such as `a` and `a/b`, in one seed or across a
 * chain: the copy would write one of them and then fail on the other. `readSeed` checks the seed
 * paths and their backlog paths (`backlogPath`), which differ at the ignore file.
 * @param {Set<string>} paths
 * @param {string} tree  what holds the paths, which starts the error
 */
function oneTree(paths, tree) {
  for (const path of [...paths].sort()) {
    for (let at = path.indexOf('/'); at !== -1; at = path.indexOf('/', at + 1)) {
      const dir = path.slice(0, at);
      if (paths.has(dir)) throw new Error(`${tree} ${dir} both as a file and as a directory of ${path}`);
    }
  }
}

/**
 * The real path of the local seed directory at `seed`, taken once per seed, so every file of the
 * seed comes from one directory, also when a symlink on the way to it changes: a symlink, at a
 * listed file or in its parent path, must not copy a file of this machine that the seed does not
 * hold. A seed read over HTTP has no symlinks, so it gives undefined.
 * @param {URL} seed  a seed URL
 * @param {URL} file  its `seed.yaml`, which an error names
 * @returns {string|undefined}
 */
function localRoot(seed, file) {
  if (seed.protocol !== 'file:') return undefined;
  try {
    return realpathSync(fileURLToPath(seed));
  } catch (error) {
    throw new Error(`cannot read ${file.href}: ${/** @type {Error} */ (error).message}`);
  }
}

/**
 * Make the directory `rel` of `dir` the working directory, one segment at a time: it creates a
 * missing segment in the working directory and enters it. After each step the working directory
 * must be the segment inside the one before, so a symlink or a swapped directory on the way is an
 * error and nothing is made outside `dir`. The working directory then holds that directory itself,
 * also when its path changes later.
 * @param {string} dir  a real path
 * @param {string} rel  a directory relative to `dir`, `.` for `dir` itself
 */
function enter(dir, rel) {
  process.chdir(dir);
  let at = dir;
  for (const segment of ['', ...rel.split(sep).filter((s) => s !== '.')]) {
    if (segment !== '') {
      try {
        mkdirSync(segment);
      } catch (error) {
        if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST') throw error;
      }
      process.chdir(segment);
    }
    const want = join(at, segment);
    at = process.cwd();
    if (at !== want) throw new Error(`${want} leads to ${at}, which is not a directory inside ${dir}`);
  }
}

/**
 * Run `fn` with the directory `rel` of `dir` as the working directory (`enter`), and restore the
 * working directory afterwards.
 * @template T
 * @param {string} dir
 * @param {string} rel
 * @param {(real: string) => T} fn  takes the real path of `dir`
 * @returns {T}
 */
function inside(dir, rel, fn) {
  const cwd = process.cwd();
  try {
    const real = realpathSync(dir);
    enter(real, STAGING_DIR);
    enter(real, rel);
    return fn(real);
  } finally {
    process.chdir(cwd);
  }
}

/**
 * Write `bytes` at `path` in `dir`. The staging directory and `path`'s directory must be inside
 * `dir` (`enter`), and the file is written in its directory by name, so it lands inside `dir`.
 * The working directory is the same afterwards.
 *
 * With `exclusive`, it never writes over a file that exists or appears meanwhile
 * (`atomicWriteFile(..., { exclusive: true })`): a regular file (or a symlink to one) at `path`
 * keeps its text, and anything else there (a directory, a symlink to one, a dangling symlink) is an
 * error. Without it, the file replaces what is at `path`. With `mode`, the file gets that mode.
 *
 * With `unchanged`, the bytes that the caller read at `path`, it replaces only that file, and only
 * while it holds those bytes (`atomicWriteFile(..., { unchanged })`): a file that is no longer a
 * regular file, or whose bytes changed after the caller read them, keeps its change, and the write
 * is an error (`changedError`). The new file takes the mode, owner and group of the file it replaces.
 * @param {string} dir
 * @param {string} path  relative to `dir`
 * @param {Buffer|string} bytes
 * @param {{ exclusive?: boolean, mode?: number, unchanged?: Buffer }} [options]
 * @returns {boolean} whether it wrote the file
 */
export function writeInside(dir, path, bytes, { exclusive = false, mode, unchanged } = {}) {
  return inside(dir, dirname(path), (real) => {
    try {
      const like = unchanged === undefined ? undefined : lstatSync(basename(path), { throwIfNoEntry: false });
      if (unchanged !== undefined && !like?.isFile()) throw changedError(dir, path);
      atomicWriteFile(real, basename(path), bytes, { exclusive, unchanged, like });
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ECHANGED') throw changedError(dir, path);
      if (!exclusive || /** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST') throw error;
      if (statSync(basename(path), { throwIfNoEntry: false })?.isFile()) return false;
      throw new Error(`${path} exists in ${dir} and is not a regular file`);
    }
    if (mode !== undefined) chmodSync(basename(path), mode);
    return true;
  });
}

/**
 * Remove the file at `path` in `dir`, inside `dir` as `writeInside` writes, only while it holds
 * `unchanged`, the bytes that the caller read there: a file that is no longer a regular file, or
 * whose bytes changed after the caller read them, keeps its change, and the removal is an error
 * (`changedError`). A file that is gone already needs no removal.
 * @param {string} dir
 * @param {string} path  relative to `dir`
 * @param {Buffer} unchanged
 */
export function removeInside(dir, path, unchanged) {
  inside(dir, dirname(path), () => {
    const stat = lstatSync(basename(path), { throwIfNoEntry: false });
    if (stat === undefined) return;
    if (!stat.isFile() || !readFileSync(basename(path)).equals(unchanged)) throw changedError(dir, path);
    unlinkSync(basename(path));
  });
}

/**
 * The error of a write or a removal at `path` in `dir` whose file changed after the caller read it.
 * @param {string} dir
 * @param {string} path
 */
export function changedError(dir, path) {
  return new Error(`${path} in ${dir} changed after bl read it, and keeps the change: run the command again`);
}

/**
 * Whether `dir` has `.seed-base/seed.yaml`, so a seed was applied there whole. A symlink there
 * counts too.
 * @param {string} dir
 */
export function hasSeedBase(dir) {
  return lstatSync(join(dir, SEED_RECORD), { throwIfNoEntry: false }) !== undefined;
}

/**
 * Throw when `dir` has no `.seed-base/seed.yaml` (`hasSeedBase`): no seed was applied there whole.
 * @param {string} dir
 */
export function requireSeedBase(dir) {
  if (!hasSeedBase(dir)) throw new Error(`${dir} has no ${SEED_RECORD}: run bl-init first`);
}

/**
 * The commit of the bl whose `package.json` is at `manifest`: its `gitHead`, which `npm run
 * reinstall` writes (F-226, contract 1), or undefined for a bl that runs from a checkout. A
 * `gitHead` that `commit` of `SEED_BASE_SCHEMA` refuses is an error, so a command never writes a
 * `.seed-base/seed.yaml` that the next `readSeedBase` refuses.
 * @param {URL|string} manifest
 * @returns {string|undefined}
 */
export function blCommit(manifest) {
  const url = new URL(manifest);
  const { gitHead } = JSON.parse(readFileSync(url, 'utf8'));
  const faults = checkValue(MANIFEST_SCHEMA, gitHead === undefined ? {} : { gitHead });
  if (faults.length > 0) throw new Error(faults.map((fault) => lineOf({ ...fault, file: url.href })).join('; '));
  return gitHead;
}

/**
 * Run `fn` under the lock of `<dir>/.seed-base/` (`withFileLock`), so two commands that check
 * `.seed-base/seed.yaml` and then write the backlog never interleave, also two calls in one
 * process (`reentrant: false`). The lock file is in `<dir>/.bl/lock/`, which it makes inside
 * `dir` (`enter`).
 * @template T
 * @param {string} dir
 * @param {() => T | Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withSeedBaseLock(dir, fn) {
  const lock = inside(dir, LOCK_DIR, (real) => join(real, LOCK_DIR, SEED_BASE_LOCK));
  return await withFileLock(lock, `the seed applied to ${dir}`, fn, { reentrant: false });
}

/**
 * The seed that `<dir>/.seed-base/` holds (F-226, contracts 2 and 3): its `seed.yaml`, checked
 * against `SEED_BASE_SCHEMA`, and every other file under its seed path. No `seed.yaml`, a faulty
 * one or one that is not a regular file (also a symlink), a `.seed-base` that is a symlink, an entry that is not a regular file or a directory, and a
 * file whose path a seed cannot list (`SEED_PATH`), such as `.gitignore`, are each an error, as are
 * two files whose backlog paths conflict (`oneTree`), as `readSeed` refuses them. Each file must
 * resolve inside `.seed-base/` (`readUrl`).
 * @param {string} dir
 * @returns {Promise<{ record: { seed: string, commit?: string }, files: Map<string, Buffer> }>}
 */
export async function readSeedBase(dir) {
  requireSeedBase(dir);
  const root = realpathSync(join(dir, SEED_BASE));
  if (root !== join(realpathSync(dir), SEED_BASE)) throw new Error(`${SEED_BASE} in ${dir} leads to ${root}`);
  const url = (/** @type {string} */ path) => pathToFileURL(join(root, path));
  if (!lstatSync(join(root, SEED_FILE)).isFile()) throw new Error(`${SEED_RECORD} in ${dir} is not a regular file`);
  const record = await readChecked(url(SEED_FILE), SEED_BASE_SCHEMA, root);
  /** @type {Map<string, Buffer>} */
  const files = new Map();
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    const path = relative(root, join(entry.parentPath, entry.name)).split(sep).join('/');
    if (entry.isDirectory() || path === SEED_FILE) continue;
    if (!entry.isFile()) throw new Error(`${SEED_BASE}/${path} in ${dir} is not a regular file`);
    const faults = checkValue(SEED_PATH, path);
    if (faults.length > 0) {
      throw new Error(`${SEED_BASE}/${path} in ${dir} is not a seed path: ${faults.map((f) => f.message).join('; ')}`);
    }
    files.set(path, await readUrl(url(path), root));
  }
  oneTree(new Set([...files.keys()].map(backlogPath)), `${SEED_BASE} in ${dir} gives the backlog`);
  return { record, files };
}

/**
 * Make `<dir>/.seed-base/` hold `files` (seed path → bytes) and nothing else, and record `seed` and
 * `commit` in its `seed.yaml` (F-226, contracts 2 and 3):
 *
 * 1. It removes each file of `.seed-base/` that `files` does not have and that is in the way of a
 *    file of `files` (one path is a directory of the other), and each directory that is then
 *    empty, so a file can take the path of a directory and the reverse.
 * 2. It writes each file of `files` in sorted order, over the file that is there, and sets its mode
 *    to 0444.
 * 3. It writes `seed.yaml`, with mode 0444: its presence means `.seed-base/` holds every file of
 *    `files`.
 * 4. It removes every other file that `files` does not have, `seed.yaml` apart, and each directory
 *    that is then empty. Until then, a command that stopped keeps the dropped files readable for
 *    its rerun (`bl-reseed`), and the rerun removes them.
 *
 * Every write and removal is inside `<dir>/.seed-base/` (`enter`).
 * @param {string} dir
 * @param {Map<string, Buffer>} files
 * @param {{ seed: string, commit?: string }} record
 */
export function writeSeedBase(dir, files, { seed, commit }) {
  const keep = new Set([...files.keys(), SEED_FILE]);
  const stale = (/** @type {string} */ path) => !keep.has(path);
  const inTheWay = (/** @type {string} */ path) =>
    [...keep].some((kept) => kept.startsWith(`${path}/`) || path.startsWith(`${kept}/`));
  prune(dir, (path) => stale(path) && inTheWay(path));
  for (const path of [...files.keys()].sort()) {
    writeInside(dir, join(SEED_BASE, path), files.get(path), { mode: SEED_BASE_MODE });
  }
  const record = { seed, ...(commit === undefined ? {} : { commit }) };
  writeInside(dir, SEED_RECORD, stringify(record), { mode: SEED_BASE_MODE });
  prune(dir, stale);
}

/**
 * Remove each file of `<dir>/.seed-base/` for which `remove` is true, and each directory that is
 * then empty. Every removal is inside `<dir>/.seed-base/` (`enter`).
 * @param {string} dir
 * @param {(path: string) => boolean} remove  takes the file's seed path
 */
function prune(dir, remove) {
  inside(dir, SEED_BASE, () => {
    const entries = readdirSync('.', { recursive: true, withFileTypes: true }).map((entry) => ({
      path: join(entry.parentPath, entry.name),
      dir: entry.isDirectory(),
    }));
    // A path sorts after its directory's, so the reverse order empties a directory before its turn.
    for (const { path, dir: isDir } of entries.sort((a, b) => (a.path < b.path ? 1 : -1))) {
      if (!isDir) {
        if (remove(path)) unlinkSync(path);
        continue;
      }
      try {
        rmdirSync(path);
      } catch (error) {
        if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOTEMPTY') throw error;
      }
    }
  });
}

/**
 * The seed URL that `given` names: a name of `registry`, resolved against `registryUrl`, or an
 * absolute URL of a scheme that a seed is read over; else undefined.
 * @param {string} given
 * @param {Record<string, string>} registry
 * @param {URL} registryUrl
 * @returns {URL|undefined}
 */
export function namedSeed(given, registry, registryUrl) {
  if (Object.hasOwn(registry, given)) return seedUrl(new URL(registry[given], registryUrl));
  const url = URL.parse(given);
  return url !== null && SCHEMES.includes(url.protocol) ? seedUrl(url) : undefined;
}
