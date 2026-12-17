/**
 * `commands/seed-files.js` (F-226, contract 5) without a run of `bl-init`: the path rule of the
 * ignore file, the schemas, `readUrl`, the bundled seeds of `next/seed/`, and `writeSeedBase`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'fs';
import { join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { parse } from 'yaml';
import { checkValue } from '../config/check.js';
import { _hooks } from '../lib/atomic-write.js';
import { faultLines, fixture, itemStatusLines, load } from '../test/helpers/config-fixture.js';
import { serve, tree } from '../test/helpers/seed-fixture.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import {
  backlogPath,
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

test('seed and item directory paths share one relative path rule', () => {
  const rejected = ['', '.', '..', '../b', 'a/../b', 'a/..', './a', 'a/./b', '/a', 'a/', 'a//b', 'a\\b', '\\a'];
  const accepted = ['a', 'a/b', '.a', 'a..b', 'a/.b/c'];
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

test('writeSeedBase writes each file with mode 0444, replaces an older .seed-base/ whole, and writes seed.yaml last', () => {
  const dir = mkTempDir('bl-seed-base-');
  const seedBase = join(dir, SEED_BASE);
  writeSeedBase(dir, asFiles({ gitignore: '.bl/\n', 'a/b.md': 'old\n', gone: 'g\n', 'deep/x/y': 'y\n', c: 'c\n' }), {
    seed: 'old',
    commit: 'c1',
  });
  // An entry that the seed never had, and the dir `c` and file `a` take each other's place.
  writeFileSync(join(seedBase, 'stray'), 's\n');
  /** The basename of each file that a write renames into place, in order. */
  const written = [];
  _hooks.beforeRename = (tmp) =>
    written.push(
      tmp
        .split('/')
        .at(-1)
        .replace(/\.\d+\.\w+\.tmp$/, ''),
    );
  try {
    writeSeedBase(dir, asFiles({ gitignore: '.bl/\n', a: 'file\n', 'c/d': 'd\n' }), { seed: 'new' });
  } finally {
    _hooks.beforeRename = null;
  }
  assert.deepEqual(tree(seedBase), [
    ['a', 'file\n'],
    ['c/d', 'd\n'],
    ['gitignore', '.bl/\n'],
    ['seed.yaml', 'seed: new\n'],
  ]);
  assert.deepEqual(readdirSync(seedBase).sort(), ['a', 'c', 'gitignore', 'seed.yaml']);
  for (const [path] of tree(seedBase)) assert.equal(statSync(join(seedBase, path)).mode & 0o7777, 0o444, path);
  assert.deepEqual(written, ['a', 'd', 'gitignore', 'seed.yaml']);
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
