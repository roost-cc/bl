/**
 * `bl-reseed [<dir>]` (F-226, Decisions 4 to 7 and 12, contracts 7 and 8) on backlogs that
 * `bl-init` made from a fixture seed, which the test then replaces with a newer one: `planFile`
 * case by case, `mergeFile` with git, each case of Decision 5 in a run, the report, the errors, a
 * run that stopped between two writes, and `next/bin/bl-reseed` itself as a process.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { parse } from 'yaml';
import { _hooks } from '../lib/atomic-write.js';
import { git, initRepo } from '../test/helpers/git.js';
import {
  backlogTree as files,
  GIT_HEAD,
  manifest,
  modeOf,
  OLD_GIT_HEAD,
  runProgram,
  serve,
  stepsOf,
  tree,
  writeSeed,
} from '../test/helpers/seed-fixture.js';
import { spawnToFiles } from '../test/helpers/spawn-files.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { INIT_RECORD_SCHEMA, init } from './init.js';
import { mergeFile, planFile, RESEED_RECORD_SCHEMA, reseed } from './reseed.js';
import { SEED_BASE } from './seed-files.js';

/** The program itself, with the real registry. */
const BL_RESEED = fileURLToPath(new URL('../bin/bl-reseed', import.meta.url));

/** The `message` of a conflict with markers, and of a dropped file that the shop edited. */
const MARKERS = 'the file has conflict markers: resolve them, then run bl-validate';
const DROPPED = 'the seed dropped the file, which the shop edited: keep it or delete it';

/**
 * The conflict that `git merge-file --diff3` writes for one line on each side.
 * @param {string} shop
 * @param {string} old  empty for no line
 * @param {string} next
 */
const conflict = (shop, old, next) => `<<<<<<< shop\n${shop}||||||| old seed\n${old}=======\n${next}>>>>>>> new seed\n`;

/**
 * A backlog that `bl-init` made from the seed `s` with `old`, then edited as `shop` says (path →
 * text, or null to delete the file), and a seed `s` that now has `next`. Each map is path → text,
 * by seed path for the seeds and by backlog path for `shop`. An older bl runs `bl-init`: an
 * installed one with `OLD_GIT_HEAD`, or with `checkout` one from a checkout, with no commit. The
 * installed bl with `GIT_HEAD` runs `bl-reseed`.
 * @param {Record<string, string>} old
 * @param {Record<string, string|null>} shop
 * @param {Record<string, string>} next
 * @param {{ checkout?: boolean }} [options]
 */
async function prepare(old, shop, next, { checkout = false } = {}) {
  const initHead = checkout ? undefined : OLD_GIT_HEAD;
  const base = mkTempDir('bl-reseed-');
  process.env.GIT_CEILING_DIRECTORIES = base;
  const seedRoot = join(base, 'seed');
  writeSeed(join(seedRoot, 's'), old);
  const registry = pathToFileURL(join(seedRoot, 'seeds.yaml'));
  writeFileSync(registry, 's: s/\n');
  const dir = join(base, 'backlog');
  const older = manifest(join(base, 'older.json'), initHead);
  const made = await runProgram(() => init(['s', dir], { registry, manifest: older }), INIT_RECORD_SCHEMA);
  assert.equal(made.code, 0, made.stderr);
  assert.deepEqual(record(dir), { seed: 's', ...(initHead === undefined ? {} : { commit: initHead }) });
  for (const [path, text] of Object.entries(shop)) {
    if (text === null) unlinkSync(join(dir, path));
    else {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
  }
  rmSync(join(seedRoot, 's'), { recursive: true });
  writeSeed(join(seedRoot, 's'), next);
  /** Run `reseed` on the backlog (`runProgram`). */
  const options = { registry, manifest: manifest(join(base, 'installed.json'), GIT_HEAD) };
  const run = (argv = [dir]) => runProgram(() => reseed(argv, options), RESEED_RECORD_SCHEMA);
  return { base, seedRoot, dir, run, options };
}

/** The value of `.seed-base/seed.yaml` in the backlog `dir`. */
const record = (/** @type {string} */ dir) => parse(readFileSync(join(dir, SEED_BASE, 'seed.yaml'), 'utf8'));

/** `files` as `tree` gives them: sorted [path, text] pairs. */
const sorted = (/** @type {Record<string, string>} */ map) => Object.entries(map).sort(([a], [b]) => (a < b ? -1 : 1));

/** A file that every seed of the case tests has, so a seed always lists one. */
const KEEP = { 'keep.md': 'k\n' };

/**
 * One case of F-226, Decision 5 for the file `f.md`: its text in the old seed, in the shop after
 * `bl-init` (`null` deletes it, no key leaves it as `bl-init` wrote it) and in the new seed, and
 * what a run gives: the records, the exit code and the file's text afterwards (undefined: gone).
 * @type {{ name: string, old?: string, shop?: string|null, next?: string, records: object[],
 *   code: number, after: string|undefined }[]}
 */
const CASES = [
  {
    name: 'a file that the shop did not edit is replaced',
    old: 'a\n',
    next: 'b\n',
    records: [{ path: 'f.md', result: 'replaced' }],
    code: 0,
    after: 'b\n',
  },
  {
    name: 'a file that only the shop edited is kept, with no record',
    old: 'a\n',
    shop: 'mine\n',
    next: 'a\n',
    records: [],
    code: 0,
    after: 'mine\n',
  },
  {
    name: 'a file that both edited on other lines is merged',
    old: '1\n2\n3\n4\n5\n',
    shop: '1\n2\n3\n4\n5\n6\n',
    next: '0\n1\n2\n3\n4\n5\n',
    records: [{ path: 'f.md', result: 'merged' }],
    code: 0,
    after: '0\n1\n2\n3\n4\n5\n6\n',
  },
  {
    name: 'a file that both edited on one line is a conflict with the markers shop, old seed and new seed',
    old: 'x\n',
    shop: 'z\n',
    next: 'y\n',
    records: [{ path: 'f.md', result: 'conflict', message: MARKERS }],
    code: 1,
    after: conflict('z\n', 'x\n', 'y\n'),
  },
  {
    name: 'a seed file that the shop deleted is added',
    old: 'a\n',
    shop: null,
    next: 'a\n',
    records: [{ path: 'f.md', result: 'added' }],
    code: 0,
    after: 'a\n',
  },
  {
    name: 'a file new in the seed that the shop does not have is added',
    next: 'n\n',
    records: [{ path: 'f.md', result: 'added' }],
    code: 0,
    after: 'n\n',
  },
  {
    name: 'a file new in the seed where the shop has its own file is merged with an empty base, so a difference is a conflict',
    shop: 'own\n',
    next: 'seed\n',
    records: [{ path: 'f.md', result: 'conflict', message: MARKERS }],
    code: 1,
    after: conflict('own\n', '', 'seed\n'),
  },
  {
    name: 'a file new in the seed where the shop has its own empty file is a conflict',
    shop: '',
    next: 'seed\n',
    records: [{ path: 'f.md', result: 'conflict', message: MARKERS }],
    code: 1,
    after: conflict('', '', 'seed\n'),
  },
  {
    name: 'an empty file new in the seed where the shop has its own file is a conflict',
    shop: 'own\n',
    next: '',
    records: [{ path: 'f.md', result: 'conflict', message: MARKERS }],
    code: 1,
    after: conflict('own\n', '', ''),
  },
  {
    name: 'a file that the seed dropped and the shop did not edit is deleted',
    old: 'a\n',
    records: [{ path: 'f.md', result: 'deleted' }],
    code: 0,
    after: undefined,
  },
  {
    name: 'a file that the seed dropped and the shop edited is kept and is a conflict',
    old: 'a\n',
    shop: 'mine\n',
    records: [{ path: 'f.md', result: 'conflict', message: DROPPED }],
    code: 1,
    after: 'mine\n',
  },
  {
    name: 'a file that the seed never had is untouched',
    shop: 'mine\n',
    records: [],
    code: 0,
    after: 'mine\n',
  },
];

for (const c of CASES) {
  test(`F-226, Decision 5: ${c.name}`, async () => {
    const side = (/** @type {string|undefined} */ text) => ({
      ...KEEP,
      ...(text === undefined ? {} : { 'f.md': text }),
    });
    const { dir, run } = await prepare(side(c.old), c.shop === undefined ? {} : { 'f.md': c.shop }, side(c.next));
    const { code, records, stderr } = await run();
    assert.equal(stderr, '');
    assert.deepEqual(records, c.records);
    assert.equal(code, c.code);
    assert.deepEqual(files(dir), sorted({ ...KEEP, ...(c.after === undefined ? {} : { 'f.md': c.after }) }));
  });
}

/**
 * Check that a run that stopped at any step that changes a file (`stepsOf`: a write, or a removal
 * that fails) has printed every record, and that a second run then prints the same records, exits
 * as one run does, and leaves the same files, `.seed-base/` with the new commit among them.
 * @param {() => ReturnType<typeof prepare>} make  a fresh backlog of the case
 */
async function stoppedRuns(make) {
  const done = await make();
  const { steps, result: all } = await stepsOf(() => done.run());
  const expected = tree(done.dir, ['.bl']);
  assert.equal(record(done.dir).commit, GIT_HEAD);
  for (let stop = 1; stop <= steps.length; stop += 1) {
    const { dir, run } = await make();
    const at = `stop at ${stop}: ${steps[stop - 1]}`;
    const { result: first } = await stepsOf(run, stop);
    assert.deepEqual([first.code, first.stderr, first.records], [1, 'bl-reseed: stopped\n', all.records], at);
    const second = await run();
    assert.deepEqual(second, all, at);
    assert.deepEqual(tree(dir, ['.bl']), expected, at);
  }
}

/**
 * The cases of a reshape: the new seed turns the old seed's file `a` into a directory, or its
 * directory `a` into a file. A case gives the records and the files after a run, or the paths of
 * the error that ends the run with nothing written: the path of the new seed and the path in its way.
 * @type {{ name: string, old: Record<string, string>, shop: Record<string, string>,
 *   next: Record<string, string>, records?: object[], after?: Record<string, string>, error?: [string, string] }[]}
 */
const RESHAPES = [
  {
    name: 'a file that the shop did not edit becomes a directory: the file is deleted and the new one added',
    old: { a: 'a\n' },
    shop: {},
    next: { 'a/b': 'b\n' },
    records: [
      { path: 'a', result: 'deleted' },
      { path: 'a/b', result: 'added' },
    ],
    after: { 'a/b': 'b\n' },
  },
  {
    name: 'a file that the shop edited becomes a directory: an error that names both paths',
    old: { a: 'a\n' },
    shop: { a: 'mine\n' },
    next: { 'a/b': 'b\n' },
    error: ['a/b', 'a'],
  },
  {
    name: 'a directory whose files the shop did not edit becomes a file: its files are deleted and the file added',
    old: { 'a/b': 'b\n', 'a/c/d': 'd\n' },
    shop: {},
    next: { a: 'a\n' },
    records: [
      { path: 'a', result: 'added' },
      { path: 'a/b', result: 'deleted' },
      { path: 'a/c/d', result: 'deleted' },
    ],
    after: { a: 'a\n' },
  },
  {
    name: 'a directory with a file that the shop edited becomes a file: an error that names both paths',
    old: { 'a/b': 'b\n' },
    shop: { 'a/b': 'mine\n' },
    next: { a: 'a\n' },
    error: ['a', 'a/b'],
  },
  {
    name: 'a directory with a file of the shop becomes a file: an error that names both paths',
    old: { 'a/b': 'b\n' },
    shop: { 'a/own': 'own\n' },
    next: { a: 'a\n' },
    error: ['a', 'a/own'],
  },
];

for (const c of RESHAPES) {
  test(`F-226, Decision 5, a reshape: ${c.name}`, async () => {
    const reshape = await prepare({ ...KEEP, ...c.old }, c.shop, { ...KEEP, ...c.next });
    const before = tree(reshape.dir, ['.bl']);
    const { code, records, stderr } = await reshape.run();
    if (c.error !== undefined) {
      const [path, by] = c.error;
      const line = `the new seed has ${path}, and ${by} in ${reshape.dir} is in the way: move ${by}, then run bl-reseed again`;
      assert.deepEqual([code, records, stderr], [1, [], `bl-reseed: ${line}\n`]);
      assert.deepEqual(tree(reshape.dir, ['.bl']), before);
      return;
    }
    assert.deepEqual([code, records, stderr], [0, c.records, '']);
    assert.deepEqual(files(reshape.dir), sorted({ ...KEEP, ...c.after }));
    assert.deepEqual(
      tree(join(reshape.dir, SEED_BASE)).filter(([path]) => path !== 'seed.yaml'),
      sorted({ ...KEEP, ...c.next }),
    );
    const again = await reshape.run();
    assert.deepEqual([again.code, again.records, again.stderr], [0, [], '']);
    await stoppedRuns(() => prepare({ ...KEEP, ...c.old }, c.shop, { ...KEEP, ...c.next }));
  });
}

test('planFile gives the plan of each combination of the three versions', () => {
  const [a, b, s] = ['a\n', 'b\n', 's\n'].map((text) => Buffer.from(text));
  const marked = Buffer.from(conflict('s\n', 'a\n', 'b\n'));
  /** @type {[Buffer|undefined, Buffer|undefined, Buffer|undefined, unknown][]} old, shop, next, plan */
  const rows = [
    [a, a, a, undefined],
    [a, a, b, { result: 'replaced', bytes: b }],
    [a, s, a, undefined],
    [a, s, b, 'merge'],
    [a, b, b, undefined],
    [a, marked, b, 'markers'],
    [undefined, marked, b, 'markers'],
    [a, marked, a, undefined],
    [undefined, undefined, b, { result: 'added', bytes: b }],
    [a, undefined, b, { result: 'added', bytes: b }],
    [a, undefined, a, { result: 'added', bytes: a }],
    [undefined, s, b, 'merge'],
    [undefined, b, b, undefined],
    [a, a, undefined, { result: 'deleted', bytes: null }],
    [a, s, undefined, { result: 'conflict', message: DROPPED }],
    [a, undefined, undefined, undefined],
    [undefined, s, undefined, undefined],
  ];
  for (const [old, shop, next, plan] of rows) {
    assert.deepEqual(planFile(old, shop, next), plan, [old, shop, next].map(String).join(' | '));
  }
});

test('mergeFile merges cleanly, leaves labelled markers on a conflict, takes an empty old file, and fails on a binary file', () => {
  const buf = (/** @type {string} */ text) => Buffer.from(text);
  assert.deepEqual(mergeFile('f.md', buf('1\n2\n3\n4\n5\n'), buf('1\n2\n3\n4\n5\n6\n'), buf('0\n1\n2\n3\n4\n5\n')), {
    result: 'merged',
    bytes: buf('0\n1\n2\n3\n4\n5\n6\n'),
  });
  assert.deepEqual(mergeFile('f.md', buf('x\n'), buf('z\n'), buf('y\n')), {
    result: 'conflict',
    message: MARKERS,
    bytes: buf(conflict('z\n', 'x\n', 'y\n')),
  });
  assert.deepEqual(mergeFile('f.md', undefined, buf('same\n'), buf('same\n')), {
    result: 'merged',
    bytes: buf('same\n'),
  });
  assert.deepEqual(mergeFile('f.md', undefined, buf('own\n'), buf('seed\n')), {
    result: 'conflict',
    message: MARKERS,
    bytes: buf(conflict('own\n', '', 'seed\n')),
  });
  // With no old file, an empty side is a side of its own, also without a final line break.
  for (const [shop, next] of [
    ['', 'seed\n'],
    ['own', ''],
  ]) {
    assert.deepEqual(mergeFile('f.md', undefined, buf(shop), buf(next)), {
      result: 'conflict',
      message: MARKERS,
      bytes: buf(conflict(shop === '' ? '' : `${shop}\n`, '', next)),
    });
  }
  assert.throws(() => mergeFile('f.bin', buf('a\0b'), buf('a\0c'), buf('a\0d')), {
    message: /^cannot merge f\.bin: .*Cannot merge binary files/,
  });
});

/** The old seed of the run with every case at once. */
const OLD = {
  gitignore: '.bl/\n',
  'backlog.yaml': 'language: en\n',
  'unedited.md': 'u1\n',
  'shop-only.md': 'a\n',
  'both.md': '1\n2\n3\n4\n5\n',
  'clash.md': 'x\n',
  'missing.md': 'm\n',
  'dropped.md': 'd\n',
  'dropped-edited.md': 'e\n',
};

/** The shop's edits of the run with every case at once; its `backlog.yaml` does not parse. */
const SHOP = {
  'backlog.yaml': 'language: [\n',
  'shop-only.md': 'mine\n',
  'both.md': '1\n2\n3\n4\n5\n6\n',
  'clash.md': 'z\n',
  'missing.md': null,
  'own.md': 'own\n',
  'dropped-edited.md': 'mine\n',
  'shop-file.md': 'shop\n',
};

/** The new seed of the run with every case at once. */
const NEXT = {
  gitignore: '.bl/\nnew/\n',
  'backlog.yaml': 'language: en\n',
  'unedited.md': 'u2\n',
  'shop-only.md': 'a\n',
  'both.md': '0\n1\n2\n3\n4\n5\n',
  'clash.md': 'y\n',
  'missing.md': 'm\n',
  'new.md': 'n\n',
  'own.md': 'seed\n',
  'sub/new.md': 'deep\n',
};

/** The backlog's files after the run with every case at once. */
const AFTER = sorted({
  '.gitignore': '.bl/\nnew/\n',
  'backlog.yaml': 'language: [\n',
  'both.md': '0\n1\n2\n3\n4\n5\n6\n',
  'clash.md': conflict('z\n', 'x\n', 'y\n'),
  'dropped-edited.md': 'mine\n',
  'missing.md': 'm\n',
  'new.md': 'n\n',
  'own.md': conflict('own\n', '', 'seed\n'),
  'shop-file.md': 'shop\n',
  'shop-only.md': 'mine\n',
  'sub/new.md': 'deep\n',
  'unedited.md': 'u2\n',
});

test('a run prints one record per file in sorted order of the backlog path, exits 1 on a conflict, and leaves .seed-base/ the new seed with the new commit; a second run prints nothing and exits 0', async () => {
  const { dir, run } = await prepare(OLD, SHOP, NEXT);
  const first = await run();
  assert.equal(first.stderr, '');
  assert.deepEqual(first.records, [
    { path: '.gitignore', result: 'replaced' },
    { path: 'both.md', result: 'merged' },
    { path: 'clash.md', result: 'conflict', message: MARKERS },
    { path: 'dropped-edited.md', result: 'conflict', message: DROPPED },
    { path: 'dropped.md', result: 'deleted' },
    { path: 'missing.md', result: 'added' },
    { path: 'new.md', result: 'added' },
    { path: 'own.md', result: 'conflict', message: MARKERS },
    { path: 'sub/new.md', result: 'added' },
    { path: 'unedited.md', result: 'replaced' },
  ]);
  assert.equal(first.code, 1);
  assert.deepEqual(files(dir), AFTER);
  const seedBase = sorted({ ...NEXT, 'seed.yaml': `seed: s\ncommit: ${GIT_HEAD}\n` });
  assert.deepEqual(tree(join(dir, SEED_BASE)), seedBase);
  const second = await run();
  assert.deepEqual(second, { code: 0, stderr: '', records: [] });
  assert.deepEqual(files(dir), AFTER);
  assert.deepEqual(tree(join(dir, SEED_BASE)), seedBase);
});

/**
 * A clean merge with repeated lines, which conflicts when it is merged a second time over the same
 * old seed: the shop appends S, and the new seed replaces the middle.
 */
const REPEATED = {
  old: 'c\na\nb\nc\nb\n',
  shop: 'c\na\nb\nc\nb\nS\n',
  next: 'c\na\nN\nb\n',
  merged: 'c\na\nN\nb\nS\n',
};

test('of two runs that overlap in one process, the second waits for the first and then has nothing to do', async (t) => {
  const { dir, seedRoot, options } = await prepare(
    { ...KEEP, 'f.md': REPEATED.old },
    { 'f.md': REPEATED.shop },
    { ...KEEP, 'f.md': REPEATED.next },
  );
  // Over HTTP, each run awaits its reads of the seed, so the two runs interleave.
  const registry = new URL('seeds.yaml', await serve(t, seedRoot));
  /** @type {number[]} */
  let codes = [];
  const { records } = await runProgram(async () => {
    codes = await Promise.all([reseed([dir], { ...options, registry }), reseed([dir], { ...options, registry })]);
    return 0;
  }, RESEED_RECORD_SCHEMA);
  assert.deepEqual(codes, [0, 0]);
  assert.deepEqual(records, [{ path: 'f.md', result: 'merged' }]);
  assert.deepEqual(files(dir), sorted({ ...KEEP, 'f.md': REPEATED.merged }));
});

test('a file that changes after the run read it keeps the change, whatever the run would do with it, and the run stops with an error', async () => {
  /** Each case: the file f.md in the old seed, the shop and the new seed, as `CASES` gives it. */
  const cases = [
    { name: 'replaced', old: 'a\n', next: 'b\n' },
    { name: 'merged', old: '1\n2\n3\n4\n5\n', shop: '1\n2\n3\n4\n5\n6\n', next: '0\n1\n2\n3\n4\n5\n' },
    { name: 'a conflict', old: 'x\n', shop: 'z\n', next: 'y\n' },
    { name: 'deleted', old: 'a\n' },
    { name: 'added', next: 'n\n' },
    { name: 'deleted for a reshape', old: 'a\n', next: undefined, reshape: true },
  ];
  for (const c of cases) {
    const side = (/** @type {string|undefined} */ text) => ({
      ...KEEP,
      ...(text === undefined ? {} : { 'f.md': text }),
    });
    const next = c.reshape ? { ...KEEP, 'f.md/b': 'b\n' } : side(c.next);
    const { dir, run } = await prepare(side(c.old), c.shop === undefined ? {} : { 'f.md': c.shop }, next);
    // The edit comes after the run read every file and before its first write to the backlog.
    _hooks.beforeRename = (tmp) => {
      if (tmp.includes('reseed.pending')) writeFileSync(join(dir, 'f.md'), 'operator edit\n');
    };
    let result;
    try {
      result = await run();
    } finally {
      _hooks.beforeRename = null;
    }
    const line = `bl-reseed: f.md in ${dir} changed after bl read it, and keeps the change: run the command again\n`;
    assert.deepEqual([result.code, result.stderr], [1, line], c.name);
    assert.equal(readFileSync(join(dir, 'f.md'), 'utf8'), 'operator edit\n', c.name);
  }
});

test('a file that the run replaces keeps its mode', async () => {
  /** Each case: the file f.md in the old seed, the shop and the new seed, the shop's mode, and the record. */
  const cases = [
    { old: 'a\n', next: 'b\n', mode: 0o755, result: 'replaced' },
    { old: '1\n2\n3\n4\n5\n', shop: '1\n2\n3\n4\n5\n6\n', next: '0\n1\n2\n3\n4\n5\n', mode: 0o600, result: 'merged' },
    { old: 'x\n', shop: 'z\n', next: 'y\n', mode: 0o600, result: 'conflict' },
  ];
  for (const c of cases) {
    const { dir, run } = await prepare({ ...KEEP, 'f.md': c.old }, c.shop === undefined ? {} : { 'f.md': c.shop }, {
      ...KEEP,
      'f.md': c.next,
    });
    chmodSync(join(dir, 'f.md'), c.mode);
    const { records } = await run();
    assert.deepEqual(
      records.map(({ result }) => result),
      [c.result],
    );
    assert.equal(modeOf(join(dir, 'f.md')), c.mode, c.result);
  }
});

test('without a conflict, a run exits 0, and records its commit where a bl from a checkout recorded none; without a directory, it takes the current one', async () => {
  const { dir, run } = await prepare({ 'a.md': 'a\n' }, {}, { 'a.md': 'b\n' }, { checkout: true });
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    assert.deepEqual(await run([]), { code: 0, stderr: '', records: [{ path: 'a.md', result: 'replaced' }] });
  } finally {
    process.chdir(cwd);
  }
  assert.deepEqual(record(dir), { seed: 's', commit: GIT_HEAD });
});

test('bl-reseed runs on a backlog whose backlog.yaml does not parse, and makes no commit', async () => {
  const { dir, run } = await prepare(OLD, SHOP, NEXT);
  initRepo(dir);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'before');
  const head = git(dir, 'rev-parse', 'HEAD');
  assert.equal((await run()).code, 1);
  assert.deepEqual(tree(dir, ['.bl', '.git', SEED_BASE]), AFTER);
  assert.equal(git(dir, 'rev-parse', 'HEAD'), head);
  assert.match(git(dir, 'status', '--porcelain'), /^ M unedited\.md$/m);
});

test('a run that stopped at any write or failed removal has printed its records, and a second run prints them again, exits as one run and leaves its files', async () => {
  await stoppedRuns(() => prepare(OLD, SHOP, NEXT));
  // A clean merge that a second merge over the same old seed would turn into a conflict.
  await stoppedRuns(() =>
    prepare({ ...KEEP, 'f.md': REPEATED.old }, { 'f.md': REPEATED.shop }, { ...KEEP, 'f.md': REPEATED.next }),
  );
  // Two dropped files that the shop edited, which .seed-base/ loses at different steps.
  await stoppedRuns(() => prepare({ ...KEEP, 'a/f': 'a\n', z: 'z\n' }, { 'a/f': 'mine\n', z: 'mine\n' }, KEEP));
  // The seed's gitignore becomes a directory, and the reverse, where the shop edited the dropped file.
  await stoppedRuns(() =>
    prepare({ ...KEEP, gitignore: 'x\n' }, { '.gitignore': 'mine\n' }, { ...KEEP, 'gitignore/b': 'b\n' }),
  );
  await stoppedRuns(() =>
    prepare({ ...KEEP, 'gitignore/b': 'b\n' }, { 'gitignore/b': 'mine\n' }, { ...KEEP, gitignore: 'x\n' }),
  );
});

test('a run never records in .seed-base/ a new seed version that the shop file did not get: it refuses a stopped run of another seed, and a marker file that the new seed changed', async () => {
  /** Make the seed s of `seedRoot` hold `files`, as a newer bl would. */
  const newSeed = (/** @type {string} */ seedRoot, /** @type {Record<string, string>} */ files) => {
    rmSync(join(seedRoot, 's'), { recursive: true });
    writeSeed(join(seedRoot, 's'), files);
  };
  /**
   * Run once more, and check that the run wrote nothing, also to its `PENDING`, and gave `error` as
   * its one line. The lock file holds the time of each run, so it is left out.
   */
  const refused = async (
    /** @type {Awaited<ReturnType<typeof prepare>>} */ { dir, run },
    /** @type {string} */ error,
  ) => {
    const state = () => tree(dir).filter(([path]) => path !== '.bl/lock/seed-base.lock');
    const before = state();
    assert.deepEqual(await run(), { code: 1, stderr: `bl-reseed: ${error}\n`, records: [] });
    assert.deepEqual(state(), before);
  };
  const otherSeed = (/** @type {string} */ dir) =>
    `.bl/lock/reseed.pending in ${dir} is from a run of bl-reseed with another seed, which stopped before its end: ` +
    "restore the backlog's files and .seed-base/ with git, remove .bl/lock/reseed.pending, then run bl-reseed again";

  // 1. A run stops after it replaced f.md with v2, and then a newer bl has v3.
  const stopped = await prepare({ ...KEEP, 'f.md': 'v1\n' }, {}, { ...KEEP, 'f.md': 'v2\n' });
  await stepsOf(stopped.run, 3);
  assert.deepEqual(files(stopped.dir), sorted({ ...KEEP, 'f.md': 'v2\n' }));
  assert.equal(readFileSync(join(stopped.dir, SEED_BASE, 'f.md'), 'utf8'), 'v1\n');
  newSeed(stopped.seedRoot, { ...KEEP, 'f.md': 'v3\n' });
  await refused(stopped, otherSeed(stopped.dir));

  // 2. A run stops before it is done with a dropped file that the shop edited, the shop leaves it
  // so, and a newer seed has the file again.
  const stale = await prepare({ ...KEEP, 'd.md': '1\n2\n3\n' }, { 'd.md': '1\n2\n3\nmine\n' }, KEEP);
  await stepsOf(stale.run, 2);
  assert.ok(existsSync(join(stale.dir, '.bl', 'lock', 'reseed.pending')));
  newSeed(stale.seedRoot, { ...KEEP, 'd.md': '0\n1\n2\n3\n' });
  await refused(stale, otherSeed(stale.dir));

  // 3. A run leaves markers in f.md, and a newer seed changes f.md before the shop resolves them.
  const marked = await prepare({ ...KEEP, 'f.md': 'x\n' }, { 'f.md': 'z\n' }, { ...KEEP, 'f.md': 'y\n' });
  assert.equal((await marked.run()).code, 1);
  newSeed(marked.seedRoot, { ...KEEP, 'f.md': 'y\nNEW3\n' });
  await refused(
    marked,
    `f.md in ${marked.dir} has a conflict marker line, and the new seed changed the file: resolve the markers, then run bl-reseed again`,
  );
  // Once the shop resolves the markers, the next run brings the change of the newer seed.
  writeFileSync(join(marked.dir, 'f.md'), 'y\n');
  assert.deepEqual(await marked.run(), { code: 0, stderr: '', records: [{ path: 'f.md', result: 'replaced' }] });
  assert.equal(readFileSync(join(marked.dir, 'f.md'), 'utf8'), 'y\nNEW3\n');
});

test('each error of contract 8 prints one line, exits 1 and writes nothing', async (t) => {
  /** Each case: how it breaks the prepared backlog or its seed, and the error line it gives. */
  const cases = [
    {
      name: 'no .seed-base/seed.yaml',
      breaks: ({ dir }) => rmSync(join(dir, SEED_BASE), { recursive: true }),
      error: (dir) => `${dir} has no .seed-base/seed.yaml: run bl-init first`,
    },
    {
      name: 'a faulty .seed-base/seed.yaml',
      breaks: ({ dir }) => {
        unlinkSync(join(dir, SEED_BASE, 'seed.yaml'));
        writeFileSync(join(dir, SEED_BASE, 'seed.yaml'), 'seed: s\nextra: 1\n');
      },
      error: () => /seed\.yaml: .*extra/,
    },
    {
      name: 'a .seed-base/ with a path that a seed cannot list, such as .gitignore beside gitignore',
      breaks: ({ dir }) => writeFileSync(join(dir, SEED_BASE, '.gitignore'), '.bl/\n'),
      error: (dir) => new RegExp(`^\\.seed-base/\\.gitignore in ${RegExp.escape(dir)} is not a seed path: `),
    },
    {
      name: 'a gitHead of bl that .seed-base/seed.yaml cannot record',
      breaks: ({ base }) => writeFileSync(join(base, 'installed.json'), JSON.stringify({ name: 'bl', gitHead: 42 })),
      error: () => /installed\.json: \/gitHead: type: /,
    },
    {
      name: 'a lock file of .seed-base/ that is a symlink to a file of the shop',
      breaks: ({ dir }) => {
        unlinkSync(join(dir, '.bl', 'lock', 'seed-base.lock'));
        symlinkSync(join(dir, 'shop-file.md'), join(dir, '.bl', 'lock', 'seed-base.lock'));
      },
      error: () => /seed-base\.lock is a symlink: bl locks only a regular file with one link$/,
    },
    {
      name: 'a seed that the registry does not name',
      breaks: ({ dir }) => {
        unlinkSync(join(dir, SEED_BASE, 'seed.yaml'));
        writeFileSync(join(dir, SEED_BASE, 'seed.yaml'), 'seed: nope\n');
      },
      error: () => '.seed-base/seed.yaml names the seed nope, which is not a pattern name or a URL',
    },
    {
      name: 'a new seed with a path that leaves its directory after a line break',
      breaks: ({ seedRoot }) => {
        const seed = join(seedRoot, 's', 'seed.yaml');
        writeFileSync(seed, readFileSync(seed, 'utf8').replace('- unedited.md', '- "x\\n/../unedited.md"'));
      },
      error: () => /seed\.yaml: \/files\/\d+: pattern: /,
    },
    {
      name: "a new seed with a path that bl owns, such as bl-reseed's own .bl/lock/reseed.pending",
      breaks: ({ seedRoot }) => {
        const seed = join(seedRoot, 's', 'seed.yaml');
        writeFileSync(seed, readFileSync(seed, 'utf8').replace('- unedited.md', '- .bl/lock/reseed.pending'));
      },
      error: () => /seed\.yaml: \/files\/\d+: not: /,
    },
    {
      name: 'a seed name with a line break that the registry does not name: the line break is escaped',
      breaks: ({ dir }) => {
        unlinkSync(join(dir, SEED_BASE, 'seed.yaml'));
        writeFileSync(join(dir, SEED_BASE, 'seed.yaml'), 'seed: "no\\nsuch"\n');
      },
      error: () => '.seed-base/seed.yaml names the seed no\\nsuch, which is not a pattern name or a URL',
    },
    {
      name: 'a directory at a seed path with a line break and a carriage return: both are escaped',
      breaks: ({ dir, seedRoot }) => {
        const seed = join(seedRoot, 's', 'seed.yaml');
        writeFileSync(seed, readFileSync(seed, 'utf8').replace('- unedited.md', '- unedited.md\n  - "x\\ny\\r.md"'));
        writeFileSync(join(seedRoot, 's', 'x\ny\r.md'), 'n\n');
        mkdirSync(join(dir, 'x\ny\r.md'));
      },
      error: (dir) => `x\\ny\\r.md is not a regular file in ${dir}`,
    },
    {
      name: 'a seed that cannot be read',
      breaks: ({ seedRoot }) => unlinkSync(join(seedRoot, 's', 'unedited.md')),
      error: () => /^cannot read file:.*unedited\.md: ENOENT/,
    },
    {
      name: 'a directory at a seed path',
      breaks: ({ dir }) => {
        unlinkSync(join(dir, 'unedited.md'));
        mkdirSync(join(dir, 'unedited.md'));
      },
      error: (dir) => `unedited.md is not a regular file in ${dir}`,
    },
    {
      name: 'a symlink at a seed path',
      breaks: ({ dir }) => {
        unlinkSync(join(dir, 'unedited.md'));
        symlinkSync('shop-only.md', join(dir, 'unedited.md'));
      },
      error: (dir) => `unedited.md is not a regular file in ${dir}`,
    },
    {
      name: 'a merge of a binary file',
      breaks: ({ dir, seedRoot }) => {
        writeFileSync(join(dir, 'both.md'), 'a\0shop');
        writeFileSync(join(seedRoot, 's', 'both.md'), 'a\0seed');
      },
      error: () => /^cannot merge both\.md: .*Cannot merge binary files/,
    },
  ];
  for (const c of cases) {
    await t.test(c.name, async () => {
      const prepared = await prepare(OLD, SHOP, NEXT);
      c.breaks(prepared);
      const { dir, run } = prepared;
      const before = tree(dir, ['.bl']);
      const { code, stderr, records } = await run();
      assert.equal(code, 1);
      assert.deepEqual(records, []);
      assert.match(stderr, /^bl-reseed: [^\n]+\n$/);
      const error = c.error(dir);
      const line = stderr.slice('bl-reseed: '.length, -1);
      if (typeof error === 'string') assert.equal(line, error);
      else assert.match(line, error);
      assert.deepEqual(tree(dir, ['.bl']), before);
      assert.equal(existsSync(join(dir, '.bl', 'tmp')) ? tree(join(dir, '.bl', 'tmp')).length : 0, 0);
    });
  }
});

test('next/bin/bl-reseed with two arguments prints the usage and exits 2', async () => {
  const r = await spawnToFiles(process.execPath, [BL_RESEED, 'a', 'b']).closed;
  assert.deepEqual([r.status, r.stdout, r.stderr], [2, '', 'usage: bl-reseed [<dir>]\n']);
});
