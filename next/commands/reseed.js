/**
 * reseed.js — the program `bl-reseed` (F-226, Decisions 4 to 7, 12 and 13, contracts 7 and 8).
 *
 * `bl-reseed [<dir>]` merges the seed of this bl into the backlog at `<dir>`, the current directory
 * when it is not given. More than one argument is a usage error: the usage line goes to stderr,
 * nothing is written, and the exit code is 2.
 *
 * 1. Under the lock of `.seed-base/` (`withSeedBaseLock`), it reads the old seed from `.seed-base/`
 *    (`readSeedBase`), then the new seed that `.seed-base/seed.yaml` names, from this bl's
 *    registry (`readSeed`), and then the backlog's file at each path of either seed. A path that
 *    is not a regular file in the backlog, also through a symlink, is an error. The one exception is
 *    a reshape: the new seed turns a file of the old seed into a directory, or the reverse. There a
 *    path under a file has no file, and a directory at a path that a seed has files under has none;
 *    the new seed's file takes that directory's path when the run deletes every file in it.
 * 2. It plans each path from its three versions (`planFile`, F-226, Decision 5), and merges a file
 *    that both sides changed with `git merge-file` (`mergeFile`). Every plan and merge is made
 *    before the first write, so an error leaves the backlog as it was. A file that the run writes
 *    must have room after the run's deletes (`requireRoom`): a file of the shop in the way of a
 *    reshape is an error that names both paths. A file of the shop with a conflict marker line,
 *    which the new seed changed, is an error that names it: the shop resolves the markers first.
 * 3. Before the first write, it prints one JSON line `{ path, result, message? }`
 *    (`RESEED_RECORD_SCHEMA`) per file that it changes or that needs the shop, in sorted order of
 *    the backlog path. So a run that stops at a write has printed its records already.
 * 4. It writes `PENDING`, then deletes the dropped files, then writes the backlog's files in that
 *    order, each in place of the empty directories at its path (`clearDirectory`). A write or a
 *    delete acts only on the file that the run read: a file that is new to the backlog is created
 *    only where no file is, and a file is replaced or deleted only while it holds the bytes that the
 *    run read (`writeInside`, `removeInside`). A file that changed after the run read it keeps
 *    its change, and the run stops there with an error. A replaced file keeps its mode, owner and
 *    group. Then it makes
 *    `.seed-base/` the new seed, with the seed as it was and the commit of this bl
 *    (`writeSeedBase`), whose `seed.yaml` it writes before it removes the dropped files from
 *    `.seed-base/` (F-226, Decision 12). It exits 1 when a record is a `conflict`, else 0.
 *
 * A run that stopped between two writes, or at a removal, is finished by the next run, which prints
 * the same records and leaves the same files as one run. A run writes `.bl/lock/reseed.pending`
 * (`PENDING`) before its first write and removes it after its last one: it holds the digest of the
 * new seed (`seedDigest`) and every record of the run, each with the `digest` of the file that the
 * backlog has at its path when the run is done with it. A `PENDING` of another new seed, such as
 * after the install of a newer bl, is an error. The next run takes the record of each file that has
 * that digest, and writes it
 * no more: a merge is never made twice, and a conflict of a dropped file is reported again also
 * when `.seed-base/` no longer has the file. It plans every other file again, from a
 * `.seed-base/` that the stopped run had not begun to write. After a run that finished, a second
 * run prints nothing and exits 0.
 *
 * It loads no configuration, so it runs while the config holds conflict markers or does not parse
 * (F-226, Decision 4). It makes no commit and does not look at uncommitted changes (Decisions 6
 * and 12). Any other error is one line `bl-reseed: <message>` on stderr, with each line break in
 * the message escaped (`oneLine`), and exit 1.
 */

import { createHash } from 'crypto';
import {
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join, relative, resolve, sep } from 'path';
import { checkValue, lineOf } from '../config/check.js';
import { describeExit, git } from '../lib/child.js';
import { MARKER_LINE } from '../lib/conflict-marker.js';
import { LOCK_DIR } from '../lib/lock.js';
import { oneLine } from '../lib/stderr.js';
import {
  backlogPath,
  backlogPaths,
  blCommit,
  changedError,
  namedSeed,
  readChecked,
  readSeed,
  readSeedBase,
  removeInside,
  requireSeedBase,
  SEED_BASE,
  SEED_RECORD,
  SEEDS_SCHEMA,
  withSeedBaseLock,
  writeInside,
  writeSeedBase,
} from './seed-files.js';

/** The program's name, which starts each line it prints on stderr. */
const PROG = 'bl-reseed';

/** The usage line. */
const USAGE = `usage: ${PROG} [<dir>]`;

/**
 * The file in the backlog that a run writes before its first write and removes after its last one,
 * so the next run knows that this one stopped, and which of its files it wrote: a JSON array of the
 * run's records, each with the `target` that the backlog's file has when its write is done
 * (`PENDING_SCHEMA`, `readPending`).
 */
const PENDING = join(LOCK_DIR, 'reseed.pending');

/** The labels of the three sides of a merge, in the order `git merge-file` takes its files. */
const LABELS = ['shop', 'old seed', 'new seed'];

/** The `message` of a `conflict` whose file has conflict markers. */
const MARKERS = 'the file has conflict markers: resolve them, then run bl-validate';

/** The `message` of a `conflict` whose file the seed dropped. */
const DROPPED = 'the seed dropped the file, which the shop edited: keep it or delete it';

/** The JSON Schema of one line of `bl-reseed`'s output (F-226, contract 7). */
export const RESEED_RECORD_SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'reseed-record.schema.json',
  title: 'One file that bl-reseed changed or that needs the shop',
  description:
    'path is the file, relative to the backlog. result is replaced (the shop had not edited it), ' +
    'merged (both had edited it, with no conflict), added (the shop did not have it), deleted (the ' +
    'seed dropped it, and the shop had not edited it) or conflict (the shop must look at it; message says why).',
  type: 'object',
  required: ['path', 'result'],
  properties: {
    path: { type: 'string', minLength: 1 },
    result: { enum: ['replaced', 'merged', 'added', 'deleted', 'conflict'] },
    message: { type: 'string', minLength: 1 },
  },
  additionalProperties: false,
});

/**
 * The JSON Schema of `PENDING`: the `seed` that the run planned against (`seedDigest`), and the
 * records of the run, each with its `target` (`digest`).
 */
const PENDING_SCHEMA = Object.freeze({
  type: 'object',
  required: ['seed', 'steps'],
  properties: {
    seed: { type: 'string', minLength: 1 },
    steps: {
      type: 'array',
      items: {
        type: 'object',
        required: ['path', 'result', 'target'],
        properties: { ...RESEED_RECORD_SCHEMA.properties, target: { type: ['string', 'null'] } },
        additionalProperties: false,
      },
    },
  },
  additionalProperties: false,
});

/**
 * @typedef {object} Plan  what `bl-reseed` does with one file
 * @property {'replaced'|'merged'|'added'|'deleted'|'conflict'} result
 * @property {string} [message]  why the shop must look at a `conflict`
 * @property {Buffer|null} [bytes]  the file's new bytes, null to delete it, or none to leave it
 */

/**
 * @typedef {{ path: string, shop?: Buffer, target: string|null } & Plan} Step  a plan of the run for the
 *   file at `path`, with the bytes that the run read there (`shop`), and the `digest` of the file
 *   that the backlog has there when the run is done with it (`target`)
 */

/**
 * The SHA-256 of `bytes` in hex, or null for no file: the `target` of a step.
 * @param {Buffer|null|undefined} bytes
 * @returns {string|null}
 */
function digest(bytes) {
  return bytes instanceof Buffer ? createHash('sha256').update(bytes).digest('hex') : null;
}

/**
 * The SHA-256 in hex of the seed `files` (seed path → bytes): of each path in sorted order with the
 * `digest` of its bytes. Two seeds with the same paths and bytes have the same one.
 * @param {Map<string, Buffer>} files
 * @returns {string}
 */
function seedDigest(files) {
  const entries = [...files].map(([path, bytes]) => [path, digest(bytes)]).sort(([a], [b]) => (a < b ? -1 : 1));
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

/**
 * One line of the report (`RESEED_RECORD_SCHEMA`).
 * @param {string} path
 * @param {Plan['result']} result
 * @param {string|undefined} message
 */
function reportLine(path, result, message) {
  return { path, result, ...(message === undefined ? {} : { message }) };
}

/**
 * The steps that a run before this one wrote to `PENDING` in the backlog `real`, by path: none
 * when there is no `PENDING`, so the run before this one finished. A `PENDING` that is not JSON or
 * fails `PENDING_SCHEMA` is an error. So is a `PENDING` of a run that planned against another seed
 * than `seed` (`seedDigest`): its records hold for that seed only, and its files may hold that
 * seed's versions, which the new `.seed-base/` would then not record.
 * @param {string} real  the real path of the backlog
 * @param {string} seed  the `seedDigest` of the new seed
 * @returns {Map<string, Step>}
 */
function readPending(real, seed) {
  const name = `${PENDING} in ${real}`;
  let value;
  try {
    value = JSON.parse(readFileSync(join(real, PENDING), 'utf8'));
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return new Map();
    throw new Error(`${name}: ${/** @type {Error} */ (error).message}`);
  }
  const faults = checkValue(PENDING_SCHEMA, value);
  if (faults.length > 0) throw new Error(faults.map((fault) => lineOf({ ...fault, file: name })).join('; '));
  if (value.seed !== seed) {
    throw new Error(
      `${name} is from a run of ${PROG} with another seed, which stopped before its end: ` +
        `restore the backlog's files and ${SEED_BASE}/ with git, remove ${PENDING}, then run ${PROG} again`,
    );
  }
  return new Map(value.steps.map((/** @type {Step} */ step) => [step.path, step]));
}

/**
 * The plan for one file from its three versions (F-226, Decision 5): the old seed (`.seed-base/`),
 * the shop's file and the new seed, each undefined when that side has no file. It gives undefined
 * when there is nothing to do or to report, `'merge'` when `mergeFile` must merge the three, and
 * `'markers'` when the run must not go on.
 *
 * - The shop's file is the new seed's already: nothing.
 * - The new seed has the file and the shop does not: `added`.
 * - The shop did not edit it: `replaced`, or `deleted` when the new seed dropped it.
 * - Only the shop edited it, or the seed never had it: nothing, the shop's file stays.
 * - The new seed dropped a file that the shop edited: a `conflict`, and the file stays.
 * - The shop's file has a conflict marker line, and the new seed changed it: `'markers'`. A merge
 *   would nest markers in markers, and without a merge the file would not get the new seed's
 *   change that `.seed-base/` then records.
 * - The new seed did not change it: nothing.
 * - Both edited it, or it is new in the seed and the shop has its own: `'merge'`.
 * @param {Buffer|undefined} old
 * @param {Buffer|undefined} shop
 * @param {Buffer|undefined} next
 * @returns {Plan|'merge'|'markers'|undefined}
 */
export function planFile(old, shop, next) {
  const same = (/** @type {Buffer|undefined} */ a, /** @type {Buffer|undefined} */ b) =>
    a !== undefined && b !== undefined && a.equals(b);
  if (shop === undefined) return next === undefined ? undefined : { result: 'added', bytes: next };
  if (same(shop, next)) return undefined;
  if (same(shop, old))
    return next === undefined ? { result: 'deleted', bytes: null } : { result: 'replaced', bytes: next };
  if (old === undefined && next === undefined) return undefined;
  if (next === undefined) return { result: 'conflict', message: DROPPED };
  if (MARKER_LINE.test(shop.toString('utf8')) && !same(old, next)) return 'markers';
  if (same(old, next)) return undefined;
  return 'merge';
}

/**
 * Merge the shop's file and the new seed over the old seed, an empty file when there is none, with
 * `git merge-file --diff3`, on three files in a temporary directory outside the backlog. A clean
 * merge (exit 0) is `merged`. A merge with conflicts (exit 1 to 127) is a `conflict` whose bytes
 * have the markers, labelled `shop`, `old seed` and `new seed`. A git that cannot start, or that
 * exits over 127 (a binary file), is an error that names `path`.
 *
 * With no old file, git reads an empty side as a side that did not change, and takes the other
 * side. So a file new in the seed that differs from the shop's file, where one of the two is empty,
 * is a conflict without git (`emptySideConflict`), as a difference of two text files is.
 * @param {string} path  the backlog path, which an error names
 * @param {Buffer|undefined} old
 * @param {Buffer} shop
 * @param {Buffer} next
 * @returns {Plan}
 */
export function mergeFile(path, old, shop, next) {
  if (old === undefined && (shop.length === 0 || next.length === 0) && !shop.includes(0) && !next.includes(0)) {
    return { result: 'conflict', message: MARKERS, bytes: emptySideConflict(shop, next) };
  }
  const tmp = mkdtempSync(join(tmpdir(), `${PROG}-`));
  try {
    const sides = /** @type {const} */ ([
      ['shop', shop],
      ['old', old ?? Buffer.alloc(0)],
      ['new', next],
    ]);
    for (const [name, bytes] of sides) writeFileSync(join(tmp, name), bytes);
    const labels = LABELS.flatMap((label) => ['-L', label]);
    const r = git(tmp, ['merge-file', '-p', '--diff3', ...labels, ...sides.map(([name]) => name)], {
      encoding: 'buffer',
    });
    if (r.error || r.status === null || r.status > 127) {
      throw new Error(`cannot merge ${path}: ${describeExit(r, 'git merge-file')}`);
    }
    const bytes = /** @type {Buffer} */ (r.stdout);
    return r.status === 0 ? { result: 'merged', bytes } : { result: 'conflict', message: MARKERS, bytes };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * The conflict of two different text files over no old file, one of them empty, as
 * `git merge-file --diff3` writes the conflict of two non-empty ones: the shop's lines, an empty
 * old seed and the new seed's lines, each side ended by a line break, between the labelled markers.
 * @param {Buffer} shop
 * @param {Buffer} next
 * @returns {Buffer}
 */
function emptySideConflict(shop, next) {
  const side = (/** @type {Buffer} */ bytes) =>
    bytes.length === 0 || bytes.at(-1) === 0x0a ? bytes : Buffer.concat([bytes, Buffer.from('\n')]);
  const [ours, base, theirs] = LABELS;
  return Buffer.concat([
    Buffer.from(`<<<<<<< ${ours}\n`),
    side(shop),
    Buffer.from(`||||||| ${base}\n=======\n`),
    side(next),
    Buffer.from(`>>>>>>> ${theirs}\n`),
  ]);
}

/**
 * The bytes of the backlog's file at `path`, undefined when there is none (also when a directory of
 * its path is a file), or null when it is a directory. Any other path that is not a regular file, or
 * that leads through a symlink, is an error.
 * @param {string} real  the real path of the backlog
 * @param {string} path  a backlog path
 * @returns {Buffer|null|undefined}
 */
function readShop(real, path) {
  const full = join(real, path);
  let stat;
  try {
    stat = lstatSync(full, { throwIfNoEntry: false });
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOTDIR') return undefined;
    throw error;
  }
  if (stat === undefined) return undefined;
  if (stat.isDirectory() && realpathSync(full) === full) return null;
  if (!stat.isFile() || realpathSync(full) !== full) throw new Error(`${path} is not a regular file in ${real}`);
  return readFileSync(full);
}

/**
 * Throw when a file that the run writes (`plans` with bytes) cannot take its path after the run
 * deleted its files (`plans` with null bytes): a directory of the path is a file that stays, or the
 * path is a directory that holds a file that stays. This happens when the new seed turns a file of
 * the old seed into a directory, or the reverse, and the shop edited the file in the way or has a
 * file of its own there. The error names both paths.
 * @param {string} real  the real path of the backlog
 * @param {({ path: string } & Plan)[]} plans
 */
function requireRoom(real, plans) {
  const deleted = new Set(plans.filter(({ bytes }) => bytes === null).map(({ path }) => path));
  const blocked = (/** @type {string} */ path, /** @type {string} */ by) =>
    new Error(`the new seed has ${path}, and ${by} in ${real} is in the way: move ${by}, then run ${PROG} again`);
  for (const { path, bytes } of plans) {
    if (!(bytes instanceof Buffer)) continue;
    let parents = true;
    for (let at = path.indexOf('/'); parents && at !== -1; at = path.indexOf('/', at + 1)) {
      const dir = path.slice(0, at);
      const stat = lstatSync(join(real, dir), { throwIfNoEntry: false });
      if (stat?.isDirectory()) continue;
      if (stat !== undefined && !deleted.has(dir)) throw blocked(path, dir);
      parents = false;
    }
    if (parents && lstatSync(join(real, path), { throwIfNoEntry: false })?.isDirectory()) {
      for (const entry of readdirSync(join(real, path), { recursive: true, withFileTypes: true })) {
        const inner = relative(real, join(entry.parentPath, entry.name)).split(sep).join('/');
        if (!entry.isDirectory() && !deleted.has(inner)) throw blocked(path, inner);
      }
    }
  }
}

/**
 * Remove the directory at `path` in the backlog `real`, and every directory under it, deepest
 * first, when there is one. `requireRoom` and the deletes of the run left it with no file.
 * @param {string} real
 * @param {string} path
 */
function clearDirectory(real, path) {
  const full = join(real, path);
  if (!lstatSync(full, { throwIfNoEntry: false })?.isDirectory()) return;
  const dirs = readdirSync(full, { recursive: true, withFileTypes: true }).map((e) => join(e.parentPath, e.name));
  for (const dir of [...dirs.sort().reverse(), full]) rmdirSync(dir);
}

/**
 * Run `bl-reseed`.
 * @param {string[]} argv  the arguments after the program name: `[<dir>]`
 * @param {{ registry: URL|string, manifest: URL|string }} options  `registry` is the URL of
 *   `seeds.yaml`, `manifest` the URL of bl's `package.json`
 * @returns {Promise<number>} the exit code: 2 for a usage error, 1 for a conflict or any other
 *   error, else 0
 */
export async function reseed(argv, { registry, manifest }) {
  if (argv.length > 1) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  try {
    const dir = resolve(argv[0] ?? '.');
    requireSeedBase(dir);
    const registryUrl = new URL(registry);
    const names = await readChecked(registryUrl, SEEDS_SCHEMA);
    const commit = blCommit(manifest);
    return await withSeedBaseLock(dir, async () => {
      const { record, files: old } = await readSeedBase(dir);
      const url = namedSeed(record.seed, names, registryUrl);
      if (url === undefined) {
        throw new Error(`${SEED_RECORD} names the seed ${record.seed}, which is not a pattern name or a URL`);
      }
      const next = await readSeed(url);
      const real = realpathSync(dir);
      const seed = seedDigest(next);
      const pending = readPending(real, seed);
      /** @type {Step[]} */
      const plans = [];
      // Each path of either seed, and each path of the stopped run that neither seed has any more.
      const seedPaths = new Set([...old.keys(), ...next.keys()]);
      const known = new Set([...seedPaths].map(backlogPath));
      const pairs = backlogPaths(new Set([...seedPaths, ...[...pending.keys()].filter((path) => !known.has(path))]));
      for (const [path, seedPath] of pairs) {
        const shop = readShop(real, path);
        // A file that the stopped run before this one has written already keeps its record.
        const done = pending.get(path);
        if (done?.target === digest(shop)) {
          plans.push(done);
          continue;
        }
        const [before, after] = [old.get(seedPath), next.get(seedPath)];
        const plan = planFile(before, shop ?? undefined, after);
        // A directory may be at the path of a file only when a seed has a file under it.
        if (shop === null && !pairs.some(([other]) => other.startsWith(`${path}/`))) {
          throw new Error(`${path} is not a regular file in ${real}`);
        }
        if (plan === undefined) continue;
        if (plan === 'markers') {
          throw new Error(
            `${path} in ${real} has a conflict marker line, and the new seed changed the file: ` +
              `resolve the markers, then run ${PROG} again`,
          );
        }
        const made =
          plan === 'merge'
            ? mergeFile(path, before, /** @type {Buffer} */ (shop), /** @type {Buffer} */ (after))
            : plan;
        if (plan === 'merge' && made.bytes?.equals(/** @type {Buffer} */ (shop))) continue;
        const target = digest(made.bytes === undefined ? shop : made.bytes);
        plans.push({ path, ...made, shop: shop ?? undefined, target });
      }
      requireRoom(real, plans);
      for (const { path, result, message } of plans) {
        process.stdout.write(`${JSON.stringify(reportLine(path, result, message))}\n`);
      }
      const steps = plans.map(({ path, result, message, target }) => ({
        ...reportLine(path, result, message),
        target,
      }));
      writeInside(dir, PENDING, JSON.stringify({ seed, steps }));
      for (const { path, bytes, shop } of plans) {
        if (bytes === null) removeInside(dir, path, /** @type {Buffer} */ (shop));
      }
      for (const { path, bytes, shop } of plans) {
        if (!(bytes instanceof Buffer)) continue;
        clearDirectory(real, path);
        if (!writeInside(dir, path, bytes, shop === undefined ? { exclusive: true } : { unchanged: shop })) {
          throw changedError(dir, path);
        }
      }
      writeSeedBase(dir, next, { seed: record.seed, commit });
      unlinkSync(join(real, PENDING));
      return plans.some(({ result }) => result === 'conflict') ? 1 : 0;
    });
  } catch (error) {
    process.stderr.write(`${PROG}: ${oneLine(/** @type {Error} */ (error).message)}\n`);
    return 1;
  }
}
