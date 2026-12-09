/**
 * init.js — the program `bl-init` (F-193, Design, "`bl-init`"; F-194, Decision A1; D-462, D-501,
 * D-504).
 *
 * `bl-init <seed> [<dir>]` copies a seed into `<dir>`, the current directory when it is not given:
 *
 * 1. `<seed>` is a pattern name that the registry (`seeds.yaml`, a map from a name to a URL)
 *    holds, or an absolute `file:`, `http:` or `https:` URL of a seed directory. Anything else, or
 *    a wrong number of arguments, is a usage error: the usage line and the registry's names go to
 *    stderr, nothing is written, and the exit code is 2.
 * 2. Every seed has a file `seed.yaml` (`SEED_SCHEMA`): `files`, the paths to copy relative to the
 *    seed directory, and an optional `base`, the URL of the seed that this one builds on. A
 *    relative URL, in `seeds.yaml` or in `base`, resolves against the URL of the file that holds
 *    it, and a seed URL gets a final `/` when it has none. `bl-init` follows `base` until a seed
 *    has none; a seed that comes up twice in one chain is an error. When two seeds list the same
 *    path, the seed nearer to the one named on the command line wins. `seed.yaml` itself is never
 *    copied. A seed read over HTTP cannot have a `file:` base, so a remote seed never copies a
 *    file of this machine into the backlog. A listed file of a local seed must resolve inside its
 *    seed directory, through any symlink, and no listed path may be a directory of another.
 * 3. It reads every seed file before it writes anything (`readUrl`: a file, or a plain GET with
 *    Node's `fetch`, no authentication, cache or retry). A failed read, a status other than 2xx, a
 *    `seed.yaml` or `seeds.yaml` that fails its schema, a cycle, a `file:` base of an HTTP seed, a
 *    listed file outside its seed and two listed paths that conflict each end it with nothing
 *    written.
 * 4. It creates `<dir>` when it does not exist, and writes each file in sorted path order. Each
 *    file is written whole or not at all, and never over a file that exists or appears meanwhile
 *    (`atomicWriteFile(..., { exclusive: true })`): such a file keeps its text and is not printed,
 *    as `writeSeed` of `src/init.js` leaves it. Anything else at a seed path (a directory, a
 *    symlink that does not end at a regular file) is an error.
 * 5. It prints one JSON line `{ "path": <path relative to dir> }` per copied file
 *    (`INIT_RECORD_SCHEMA`), and exits 0.
 * 6. When `<dir>` is not inside a git work tree, it prints one warning on stderr, also when it
 *    copied nothing. stdout holds only the records.
 *
 * It loads no configuration and reads no view, as `bl-validate` does. It runs no `git init`, makes
 * no commit and writes no git config. Any other error is one line `bl-init: <message>` on stderr
 * and exit 1.
 */

import { mkdirSync, readFileSync, realpathSync, statSync } from 'fs';
import { dirname, join, resolve, sep } from 'path';
import { fileURLToPath } from 'url';
import { parse } from 'yaml';
import { checkValue, lineOf } from '../config/check.js';
import ITEMS_SCHEMA from '../config/schemas/items.schema.json' with { type: 'json' };
import { atomicWriteFile } from '../lib/atomic-write.js';
import { gitTry } from '../lib/child.js';

/** The program's name, which starts each line it prints on stderr. */
const PROG = 'bl-init';

/** The usage line. */
const USAGE = `usage: ${PROG} <seed> [<dir>]`;

/** The URL schemes that `bl-init` reads. */
const SCHEMES = ['file:', 'http:', 'https:'];

/** The file of a seed that names its files and its base. */
const SEED_FILE = 'seed.yaml';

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

/** The JSON Schema of a seed's `seed.yaml` (F-194, Decision A1). */
export const SEED_SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'seed.schema.json',
  title: "A seed's files and base",
  description:
    'files are the paths to copy, relative to the seed directory: no leading /, no empty, . or .. segment, no \\. ' +
    'base is the URL of the seed that this one builds on, relative to this file.',
  type: 'object',
  required: ['files'],
  properties: {
    files: {
      type: 'array',
      minItems: 1,
      uniqueItems: true,
      // The one relative path rule, which an item type's `dir` uses too.
      items: { ...ITEMS_SCHEMA.$defs.RelativePath, not: { const: SEED_FILE } },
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

/**
 * The bytes at `url`: a `file:` URL is read from the disk, an `http:` or `https:` URL with a plain
 * GET. A failed read, a status other than 2xx and any other scheme are an error that names the URL.
 * @param {URL} url
 * @returns {Promise<Buffer>}
 */
export async function readUrl(url) {
  const fail = (/** @type {string} */ reason) => new Error(`cannot read ${url.href}: ${reason}`);
  if (url.protocol === 'file:') {
    try {
      return readFileSync(fileURLToPath(url));
    } catch (error) {
      throw fail(/** @type {Error} */ (error).message);
    }
  }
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
 * The YAML file at `url`, parsed and checked against `schema`; a fault is an error.
 * @param {URL} url
 * @param {Record<string, unknown>} schema
 */
async function readChecked(url, schema) {
  const text = (await readUrl(url)).toString('utf8');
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
 * Every file of the seed at `url` and of its bases: path → bytes, where the seed nearer to `url`
 * wins a path that two seeds list. It reads every `seed.yaml` of the chain first, then every
 * listed file.
 * @param {URL} url  a seed URL
 * @returns {Promise<Map<string, Buffer>>}
 */
async function readSeed(url) {
  /** @type {{ url: URL, files: string[] }[]} nearest first */
  const chain = [];
  for (let next = url; next !== undefined;) {
    if (chain.some((seed) => seed.url.href === next.href)) {
      throw new Error(`base cycle: ${[...chain.map((seed) => seed.url.href), next.href].join(' -> ')}`);
    }
    const file = new URL(SEED_FILE, next);
    const seed = await readChecked(file, SEED_SCHEMA);
    chain.push({ url: next, files: seed.files });
    const base = seed.base === undefined ? undefined : seedUrl(new URL(seed.base, file));
    if (base?.protocol === 'file:' && next.protocol !== 'file:') {
      throw new Error(`${file.href}: a seed read over HTTP cannot have the file: base ${base.href}`);
    }
    next = base;
  }
  oneTree(new Set(chain.flatMap((seed) => seed.files)));
  /** @type {Map<string, Buffer>} the farthest base first, so a nearer seed's file replaces its path */
  const files = new Map();
  for (const seed of chain.reverse()) {
    for (const path of seed.files) {
      // Each segment is encoded, so a path is never read as a scheme, a query or a fragment.
      const url = new URL(path.split('/').map(encodeURIComponent).join('/'), seed.url);
      const bytes = await readUrl(url);
      inside(seed.url, url);
      files.set(path, bytes);
    }
  }
  return files;
}

/**
 * Throw when one listed path is a directory of another, such as `a` and `a/b`, in one seed or
 * across a chain: the copy would write one of them and then fail on the other.
 * @param {Set<string>} paths
 */
function oneTree(paths) {
  for (const path of [...paths].sort()) {
    for (let at = path.indexOf('/'); at !== -1; at = path.indexOf('/', at + 1)) {
      const dir = path.slice(0, at);
      if (paths.has(dir)) throw new Error(`the seed lists ${dir} both as a file and as a directory of ${path}`);
    }
  }
}

/**
 * Throw when the file `url` of the local seed at `seed` resolves outside the seed directory: a
 * symlink, at the file or in its parent path, would copy a file of this machine that the seed does
 * not hold. A seed read over HTTP has no symlinks.
 * @param {URL} seed  a seed URL
 * @param {URL} url  a listed file of that seed
 */
function inside(seed, url) {
  if (seed.protocol !== 'file:') return;
  const root = realpathSync(fileURLToPath(seed));
  const real = realpathSync(fileURLToPath(url));
  if (!real.startsWith(root + sep)) throw new Error(`${url.href} resolves to ${real}, outside its seed ${root}`);
}

/**
 * Write `bytes` at `path` in `dir`, unless a regular file (or a symlink to one) is there. Anything
 * else at `path` (a directory, a symlink to one, a dangling symlink) is an error, so `bl-init`
 * never exits 0 with a seed file missing.
 * @returns {boolean} whether it wrote the file
 */
function copy(dir, path, bytes) {
  const target = join(dir, path);
  mkdirSync(dirname(target), { recursive: true });
  try {
    atomicWriteFile(dir, target, bytes, { exclusive: true });
    return true;
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST') throw error;
    if (statSync(target, { throwIfNoEntry: false })?.isFile()) return false;
    throw new Error(`${path} exists in ${dir} and is not a regular file`);
  }
}

/**
 * The seed URL that the command line's `<seed>` names: a name of `registry`, resolved against
 * `registryUrl`, or an absolute URL of a scheme that `bl-init` reads; else undefined.
 * @param {string} given
 * @param {Record<string, string>} registry
 * @param {URL} registryUrl
 * @returns {URL|undefined}
 */
function namedSeed(given, registry, registryUrl) {
  if (Object.hasOwn(registry, given)) return seedUrl(new URL(registry[given], registryUrl));
  const url = URL.parse(given);
  return url !== null && SCHEMES.includes(url.protocol) ? seedUrl(url) : undefined;
}

/**
 * Run `bl-init`.
 * @param {string[]} argv  the arguments after the program name: `<seed> [<dir>]`
 * @param {{ registry: URL|string }} options  `registry` is the URL of `seeds.yaml`
 * @returns {Promise<number>} the exit code: 2 for a usage error, 1 for any other error, else 0
 */
export async function init(argv, { registry }) {
  try {
    const registryUrl = new URL(registry);
    const names = await readChecked(registryUrl, SEEDS_SCHEMA);
    const [name, given] = argv;
    const url = argv.length >= 1 && argv.length <= 2 ? namedSeed(name, names, registryUrl) : undefined;
    if (url === undefined) {
      process.stderr.write(`${USAGE}\npatterns: ${Object.keys(names).sort().join(' ')}\n`);
      return 2;
    }
    const files = await readSeed(url);
    const dir = resolve(given ?? '.');
    mkdirSync(dir, { recursive: true });
    for (const path of [...files.keys()].sort()) {
      if (copy(dir, path, files.get(path))) process.stdout.write(`${JSON.stringify({ path })}\n`);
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
