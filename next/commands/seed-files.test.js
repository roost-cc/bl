/**
 * `commands/seed-files.js` (F-226, contract 5) without a run of `bl-init`: the path rule of the
 * ignore file, the schemas, `readUrl`, the bundled seeds of `next/seed/`, `writeSeedBase` and
 * `readSeedBase`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { parse } from 'yaml';
import { checkValue } from '../config/check.js';
import { _hooks } from '../lib/atomic-write.js';
import { faultLines, fixture, itemStatusLines, load } from '../test/helpers/config-fixture.js';
import { modeOf, serve, tree, writtenBy } from '../test/helpers/seed-fixture.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import {
  backlogPath,
  backlogPaths,
  readSeedBase,
  readUrl,
  SEED_BASE,
  SEED_BASE_SCHEMA,
  SEED_SCHEMA,
  SEEDS_SCHEMA,
  writeSeedBase,
} from './seed-files.js';

/** The bundled seeds' directory. */
const SEED_DIR = fileURLToPath(new URL('../seed/', import.meta.url));

/** A `backlog.yaml` for an item definition's load. */
const ITEM_BACKLOG = 'color_scheme: mocha\nlanguage: en\nrepos: {}\nid_prefixes:\n  S: story\n';

test('backlogPath gives .gitignore for the top-level gitignore of a seed, and any other path as it is', () => {
  assert.equal(backlogPath('gitignore'), '.gitignore');
  for (const path of ['config/gitignore', 'backlog.yaml', 'config/.hidden']) assert.equal(backlogPath(path), path);
});

test('backlogPaths gives [backlog path, seed path] pairs in sorted order of the backlog path', () => {
  assert.deepEqual(backlogPaths(new Set(['b.md', 'gitignore', 'a/x', 'config/gitignore'])), [
    ['.gitignore', 'gitignore'],
    ['a/x', 'a/x'],
    ['b.md', 'b.md'],
    ['config/gitignore', 'config/gitignore'],
  ]);
});

test('seed and item directory paths share one relative path rule', () => {
  const rejected = ['', '.', '..', '../b', 'a/../b', 'a/..', './a', 'a/./b', '/a', 'a/', 'a//b', 'a\\b', '\\a'];
  // A line break before a . or .. segment does not hide it (F-226, R1-16).
  rejected.push('a\n/../b', 'a\r/./b', 'a\u2028/..', 'a\u2029/../b');
  const accepted = ['a', 'a/b', '.a', 'a..b', 'a/.b/c', 'a\nb/c'];
  for (const [path, ok] of [...rejected.map((p) => [p, false]), ...accepted.map((p) => [p, true])]) {
    const dirs = fixture({
      'backlog/backlog.yaml': ITEM_BACKLOG,
      'backlog/config/items/story.yaml': `dir: ${JSON.stringify(path)}\n${itemStatusLines('story')}`,
    });
    if (ok) assert.equal(load(dirs).file('items', 'story.yaml').dir, path);
    else assert.match(faultLines(dirs).join('\n'), /^config\/items\/story\.yaml: \/dir: pattern: /, `dir ${path}`);
    assert.equal(checkValue(SEED_SCHEMA, { files: [path] }).length === 0, ok, `seed file ${JSON.stringify(path)}`);
  }
});

test('readUrl reads a file: URL, and an http: URL with a status of 200, and fails with the URL on a 404', async (t) => {
  const root = mkTempDir('bl-seed-files-');
  writeFileSync(join(root, 'backlog.yaml'), 'language: en\n');
  const server = await serve(t, root);
  assert.equal((await readUrl(pathToFileURL(join(root, 'backlog.yaml')))).toString('utf8'), 'language: en\n');
  assert.equal((await readUrl(new URL('backlog.yaml', server))).toString('utf8'), 'language: en\n');
  const gone = new URL('gone.md', server);
  await assert.rejects(readUrl(gone), { message: `cannot read ${gone.href}: HTTP 404 Not Found` });
});

test('each bundled seed has a seed.yaml that lists exactly the files of its directory, apart from seed.yaml, and seeds.yaml names each one', () => {
  const registry = parse(readFileSync(join(SEED_DIR, 'seeds.yaml'), 'utf8'));
  assert.deepEqual(checkValue(SEEDS_SCHEMA, registry), []);
  const dirs = readdirSync(SEED_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  assert.deepEqual(Object.values(registry).sort(), dirs.map((name) => `${name}/`).sort());
  for (const name of dirs) {
    const seed = parse(readFileSync(join(SEED_DIR, name, 'seed.yaml'), 'utf8'));
    assert.deepEqual(checkValue(SEED_SCHEMA, seed), [], name);
    const files = tree(join(SEED_DIR, name))
      .map(([path]) => path)
      .filter((path) => path !== 'seed.yaml');
    assert.deepEqual([...seed.files].sort(), files, name);
  }
});

test('SEED_BASE_SCHEMA requires seed, allows commit, and refuses any other key', () => {
  assert.deepEqual(checkValue(SEED_BASE_SCHEMA, { seed: 'roost' }), []);
  assert.deepEqual(checkValue(SEED_BASE_SCHEMA, { seed: 'roost', commit: 'abc' }), []);
  for (const value of [{}, { commit: 'abc' }, { seed: '' }, { seed: 'roost', extra: 1 }]) {
    assert.notDeepEqual(checkValue(SEED_BASE_SCHEMA, value), [], JSON.stringify(value));
  }
});

/** `files` as writeSeedBase takes them: seed path → bytes. */
const asFiles = (/** @type {Record<string, string>} */ files) =>
  new Map(Object.entries(files).map(([path, text]) => [path, Buffer.from(text)]));

test('writeSeedBase writes each file with mode 0444, replaces an older .seed-base/ whole, and writes seed.yaml last', async () => {
  const dir = mkTempDir('bl-seed-base-');
  const seedBase = join(dir, SEED_BASE);
  writeSeedBase(dir, asFiles({ gitignore: '.bl/\n', 'a/b.md': 'old\n', gone: 'g\n', 'deep/x/y': 'y\n', c: 'c\n' }), {
    seed: 'old',
    commit: 'c1',
  });
  // An entry that the seed never had, and the dir `c` and file `a` take each other's place.
  writeFileSync(join(seedBase, 'stray'), 's\n');
  const { written } = await writtenBy(() =>
    writeSeedBase(dir, asFiles({ gitignore: '.bl/\n', a: 'file\n', 'c/d': 'd\n' }), { seed: 'new' }),
  );
  assert.deepEqual(tree(seedBase), [
    ['a', 'file\n'],
    ['c/d', 'd\n'],
    ['gitignore', '.bl/\n'],
    ['seed.yaml', 'seed: new\n'],
  ]);
  assert.deepEqual(readdirSync(seedBase).sort(), ['a', 'c', 'gitignore', 'seed.yaml']);
  for (const [path] of tree(seedBase)) assert.equal(modeOf(join(seedBase, path)), 0o444, path);
  assert.deepEqual(written, ['a', 'd', 'gitignore', 'seed.yaml']);
});

test("writeSeedBase keeps a dropped file that is in nobody's way until it has written seed.yaml", async () => {
  const dir = mkTempDir('bl-seed-base-');
  const seedBase = join(dir, SEED_BASE);
  writeSeedBase(dir, asFiles({ a: 'a\n', gone: 'g\n', 'deep/x': 'x\n' }), { seed: 'old' });
  /** @type {string[][]} the entries of .seed-base/ at each write */
  const seen = [];
  _hooks.beforeRename = () => seen.push(tree(seedBase).map(([path]) => path));
  try {
    writeSeedBase(dir, asFiles({ a: 'b\n' }), { seed: 'new' });
  } finally {
    _hooks.beforeRename = null;
  }
  for (const entries of seen) assert.deepEqual(entries, ['a', 'deep/x', 'gone', 'seed.yaml']);
  assert.equal(seen.length, 2);
  assert.deepEqual(readdirSync(seedBase).sort(), ['a', 'seed.yaml']);
});

test('readSeedBase gives the checked seed.yaml and every other file of .seed-base/ that writeSeedBase wrote', async () => {
  const dir = mkTempDir('bl-seed-base-');
  const files = asFiles({ gitignore: '.bl/\n', 'config/a/b.md': 'b\n', 'seed.yaml.md': 's\n' });
  writeSeedBase(dir, files, { seed: 'roost', commit: 'abc' });
  const read = await readSeedBase(dir);
  assert.deepEqual(read.record, { seed: 'roost', commit: 'abc' });
  assert.deepEqual(read.files, files);
});

test('readSeedBase fails on a missing seed.yaml, a faulty one, an entry that is not a regular file, and a path that a seed cannot list', async () => {
  const dir = mkTempDir('bl-seed-base-');
  await assert.rejects(readSeedBase(dir), { message: `${dir} has no .seed-base/seed.yaml: run bl-init first` });
  writeSeedBase(dir, asFiles({ a: 'a\n' }), { seed: 'roost' });
  const record = join(dir, SEED_BASE, 'seed.yaml');
  unlinkSync(record);
  writeFileSync(record, 'seed: roost\nextra: 1\n');
  await assert.rejects(readSeedBase(dir), { message: /seed\.yaml: .*extra/ });
  unlinkSync(record);
  writeFileSync(record, 'seed: [\n');
  await assert.rejects(readSeedBase(dir), { message: /seed\.yaml: / });
  unlinkSync(record);
  writeFileSync(record, 'seed: roost\n');
  symlinkSync('a', join(dir, SEED_BASE, 'link'));
  await assert.rejects(readSeedBase(dir), { message: `.seed-base/link in ${dir} is not a regular file` });
  unlinkSync(join(dir, SEED_BASE, 'link'));
  for (const path of ['.gitignore', '.seed-base/x', '.bl/lock/reseed.pending']) {
    mkdirSync(dirname(join(dir, SEED_BASE, path)), { recursive: true });
    writeFileSync(join(dir, SEED_BASE, path), 'x\n');
    await assert.rejects(readSeedBase(dir), {
      message: new RegExp(`^\\.seed-base/${RegExp.escape(path)} in .* is not a seed path: `),
    });
    unlinkSync(join(dir, SEED_BASE, path));
  }
  // seed.yaml as a symlink to a sibling that holds a valid record.
  writeFileSync(join(dir, SEED_BASE, 'record'), 'seed: roost\n');
  unlinkSync(record);
  symlinkSync('record', record);
  await assert.rejects(readSeedBase(dir), { message: `.seed-base/seed.yaml in ${dir} is not a regular file` });
  unlinkSync(record);
  unlinkSync(join(dir, SEED_BASE, 'record'));
  writeFileSync(record, 'seed: roost\n');
  // Two files whose backlog paths conflict: gitignore is the backlog's .gitignore.
  writeFileSync(join(dir, SEED_BASE, 'gitignore'), 'x\n');
  mkdirSync(join(dir, SEED_BASE, '.gitignore'));
  writeFileSync(join(dir, SEED_BASE, '.gitignore', 'x'), 'x\n');
  await assert.rejects(readSeedBase(dir), {
    message: `.seed-base in ${dir} gives the backlog .gitignore both as a file and as a directory of .gitignore/x`,
  });
});

test('writeSeedBase records the commit when it is given, and makes no file outside .seed-base/ but .bl/tmp', () => {
  const dir = mkTempDir('bl-seed-base-');
  mkdirSync(join(dir, 'config'));
  writeSeedBase(dir, asFiles({ 'config/x': 'x\n' }), { seed: 'file:///seeds/roost/', commit: 'abc' });
  assert.deepEqual(parse(readFileSync(join(dir, SEED_BASE, 'seed.yaml'), 'utf8')), {
    seed: 'file:///seeds/roost/',
    commit: 'abc',
  });
  assert.deepEqual(readdirSync(join(dir, 'config')), []);
  assert.deepEqual(readdirSync(dir).sort(), ['.bl', SEED_BASE, 'config']);
});
