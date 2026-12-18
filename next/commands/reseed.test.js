/**
 * `bl-reseed [<dir>]` (F-226, Decisions 4 to 7 and 12, contracts 7 and 8) on backlogs that
 * `bl-init` made from a fixture seed, which the test then replaces with a newer one: `planFile`
 * case by case, `mergeFile` with git, each case of Decision 5 in a run, the report, the errors, a
 * run that stopped between two writes, and `next/bin/bl-reseed` itself as a process.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { _hooks } from '../lib/atomic-write.js';
import { git, initRepo } from '../test/helpers/git.js';
import { runProgram, serve, tree, writeSeed, writtenBy } from '../test/helpers/seed-fixture.js';
import { spawnToFiles } from '../test/helpers/spawn-files.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { INIT_RECORD_SCHEMA, init } from './init.js';
import { mergeFile, planFile, RESEED_RECORD_SCHEMA, reseed } from './reseed.js';
import { SEED_BASE } from './seed-files.js';

/** The program itself, with the real registry. */
const BL_RESEED = fileURLToPath(new URL('../bin/bl-reseed', import.meta.url));

/** The commit in the manifest of the bl that runs `bl-reseed` in these tests. */
const GIT_HEAD = '0123456789abcdef0123456789abcdef01234567';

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
 * by seed path for the seeds and by backlog path for `shop`.
 * @param {Record<string, string>} old
 * @param {Record<string, string|null>} shop
 * @param {Record<string, string>} next
 */
async function prepare(old, shop, next) {
  const base = mkTempDir('bl-reseed-');
  process.env.GIT_CEILING_DIRECTORIES = base;
  const seedRoot = join(base, 'seed');
  writeSeed(join(seedRoot, 's'), old);
  const registry = pathToFileURL(join(seedRoot, 'seeds.yaml'));
  writeFileSync(registry, 's: s/\n');
  const manifest = pathToFileURL(join(base, 'installed.json'));
  writeFileSync(manifest, JSON.stringify({ name: 'bl', gitHead: GIT_HEAD }));
  const dir = join(base, 'backlog');
  const made = await runProgram(() => init(['s', dir], { registry, manifest }), INIT_RECORD_SCHEMA);
  assert.equal(made.code, 0, made.stderr);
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
  const options = { registry, manifest };
  const run = (argv = [dir]) => runProgram(() => reseed(argv, options), RESEED_RECORD_SCHEMA);
  return { base, seedRoot, dir, run, options };
}

/** The files of a backlog without `.bl/` and `.seed-base/`. */
const files = (/** @type {string} */ dir) => tree(dir, ['.bl', SEED_BASE]);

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
    // A run that stopped at any write is finished by a second run.
    const counted = await prepare({ ...KEEP, ...c.old }, c.shop, { ...KEEP, ...c.next });
    const { written } = await writtenBy(() => counted.run());
    for (let stop = 1; stop <= written.length; stop += 1) {
      const { dir, run } = await prepare({ ...KEEP, ...c.old }, c.shop, { ...KEEP, ...c.next });
      let count = 0;
      _hooks.beforeRename = () => {
        count += 1;
        if (count === stop) throw new Error('stopped');
      };
      try {
        await run();
      } finally {
        _hooks.beforeRename = null;
      }
      const second = await run();
      assert.deepEqual([second.code, second.stderr], [0, ''], `stop at ${stop}`);
      assert.deepEqual(files(dir), sorted({ ...KEEP, ...c.after }), `stop at ${stop}`);
    }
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
    [a, marked, b, { result: 'conflict', message: MARKERS }],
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
  // After a run that stopped, a file with markers is a conflict also where .seed-base/ has the new seed.
  for (const old of [a, b, undefined]) {
    assert.deepEqual(planFile(old, marked, b, true), { result: 'conflict', message: MARKERS }, String(old));
  }
  assert.deepEqual(planFile(a, s, a, true), undefined);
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

test('without a conflict, a run exits 0; without a directory, it takes the current one', async () => {
  const { dir, run } = await prepare({ 'a.md': 'a\n' }, {}, { 'a.md': 'b\n' });
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    assert.deepEqual(await run([]), { code: 0, stderr: '', records: [{ path: 'a.md', result: 'replaced' }] });
  } finally {
    process.chdir(cwd);
  }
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

test('a run that stopped at any write has printed its records, and a second run reports every conflict and finishes it: the files are as after one run', async () => {
  const done = await prepare(OLD, SHOP, NEXT);
  const { written, result: all } = await writtenBy(() => done.run());
  const expected = tree(done.dir, ['.bl']);
  const conflicts = all.records.filter(({ result }) => result === 'conflict');
  assert.equal(conflicts.length, 3);
  assert.ok(written.length > 10, written.join(' '));
  for (let stop = 1; stop <= written.length; stop += 1) {
    const { dir, run } = await prepare(OLD, SHOP, NEXT);
    let count = 0;
    _hooks.beforeRename = () => {
      count += 1;
      if (count === stop) throw new Error('stopped');
    };
    let first;
    try {
      first = await run();
    } finally {
      _hooks.beforeRename = null;
    }
    const at = `stop at ${stop}: ${written[stop - 1]}`;
    assert.deepEqual([first.code, first.stderr, first.records], [1, 'bl-reseed: stopped\n', all.records], at);
    const second = await run();
    assert.deepEqual([second.code, second.stderr], [1, ''], at);
    assert.deepEqual(
      second.records.filter(({ result }) => result === 'conflict'),
      conflicts,
      at,
    );
    assert.deepEqual(tree(dir, ['.bl']), expected, at);
  }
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
