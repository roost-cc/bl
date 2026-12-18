/**
 * `bl-init <seed> [<dir>]` (F-193, Design, "`bl-init`"; F-194, Decision A1; F-226, contract 6) on
 * small fixture seeds in a temp seed root with its own registry, by name, by `file:` URL and by
 * `http:` URL from a local server; and `next/bin/bl-init` itself as a process.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import fs, {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { syncBuiltinESMExports } from 'module';
import { dirname, join, relative } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { parse } from 'yaml';
import { checkValue } from '../config/check.js';
import { _hooks } from '../lib/atomic-write.js';
import { initRepo } from '../test/helpers/git.js';
import {
  backlogTree as tree,
  GIT_HEAD,
  manifest,
  modeOf,
  runProgram,
  serve,
  tree as treeOf,
  writeSeed,
  writtenBy,
} from '../test/helpers/seed-fixture.js';
import { spawnToFiles } from '../test/helpers/spawn-files.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { INIT_RECORD_SCHEMA, init } from './init.js';
import { backlogPath, SEED_BASE, SEED_BASE_SCHEMA } from './seed-files.js';

/** The program itself, with the real registry. */
const BL_INIT = fileURLToPath(new URL('../bin/bl-init', import.meta.url));

/** The fixture seed `small`: path → text. */
const SMALL = {
  gitignore: '.bl/\n',
  'backlog.yaml': 'language: en\n',
  'config/b.yaml': 'b: 1\n',
  'config/a/z.md': 'z\n',
  'config/.hidden': 'h\n',
};

/** What `bl-init small` writes: backlog path → text. */
const COPIED = Object.fromEntries(Object.entries(SMALL).map(([path, text]) => [backlogPath(path), text]));

/** `COPIED`'s paths in sorted order. */
const SORTED = ['.gitignore', 'backlog.yaml', 'config/.hidden', 'config/a/z.md', 'config/b.yaml'];

/**
 * A temp directory that git's search for a repository does not leave, with a seed root that
 * holds the seeds `small` and `other` and a registry `seeds.yaml` that names them, and two
 * manifests of bl: `checkout.json` with no `gitHead`, as a checkout has, and `installed.json` with
 * `GIT_HEAD`.
 */
function setup() {
  const base = mkTempDir('bl-init-');
  process.env.GIT_CEILING_DIRECTORIES = base;
  const seedRoot = join(base, 'seed');
  writeSeed(join(seedRoot, 'small'), SMALL);
  writeSeed(join(seedRoot, 'other'), { x: 'x\n' });
  const registry = pathToFileURL(join(seedRoot, 'seeds.yaml'));
  writeFileSync(registry, 'small: small/\nother: other\n');
  manifest(join(base, 'checkout.json'));
  manifest(join(base, 'installed.json'), GIT_HEAD);
  return { base, seedRoot, registry };
}

/**
 * Run `init(argv)` in this process (`runProgram`).
 * @param {string[]} argv
 * @param {URL} registry
 * @param {URL} [manifest]  bl's `package.json`: by default `checkout.json` beside the registry's
 *   seed root
 */
const run = (argv, registry, manifest = new URL('../checkout.json', registry)) =>
  runProgram(() => init(argv, { registry, manifest }), INIT_RECORD_SCHEMA);

const WARNING = (dir) =>
  `bl-init: ${dir} is not in a git repository; bl commits every backlog change, so run git init there\n`;

test('bl-init copies every listed file of the seed, dot files included, and prints one record per file in sorted order', async () => {
  const { base, registry } = setup();
  const dir = join(base, 'backlog');
  mkdirSync(dir);
  const { code, records } = await run(['small', dir], registry);
  assert.equal(code, 0);
  assert.deepEqual(
    records,
    SORTED.map((path) => ({ path })),
  );
  assert.deepEqual(
    tree(dir),
    Object.entries(COPIED).sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  assert.equal(existsSync(join(dir, 'seed.yaml')), false);
});

test('a file that exists keeps its text and is not printed, and a second run writes nothing, names bl-reseed and exits 1', async () => {
  const { base, registry } = setup();
  const dir = join(base, 'backlog');
  mkdirSync(join(dir, 'config'), { recursive: true });
  writeFileSync(join(dir, 'config', 'b.yaml'), 'mine\n');
  const first = await run(['small', dir], registry);
  assert.equal(first.code, 0);
  assert.deepEqual(
    first.records,
    SORTED.filter((path) => path !== 'config/b.yaml').map((path) => ({ path })),
  );
  assert.equal(readFileSync(join(dir, 'config', 'b.yaml'), 'utf8'), 'mine\n');
  const before = treeOf(dir);
  const second = await run(['other', dir], registry);
  assert.equal(second.code, 1);
  assert.deepEqual(second.records, []);
  assert.equal(
    second.stderr,
    `bl-init: ${dir} has .seed-base/seed.yaml, so a seed was applied there already; run bl-reseed to take a newer seed\n`,
  );
  assert.deepEqual(treeOf(dir), before);
  assert.equal(parse(readFileSync(join(dir, SEED_BASE, 'seed.yaml'), 'utf8')).seed, 'small');
});

test('each line on stderr is one line: a line break in the directory or in an error is escaped', async () => {
  const { base, seedRoot, registry } = setup();
  const dir = join(base, 'back\nlog\r');
  const shown = `${base}/back\\nlog\\r`;
  assert.equal((await run(['small', dir], registry)).stderr, WARNING(shown));
  const again = await run(['small', dir], registry);
  assert.equal(
    again.stderr,
    `bl-init: ${shown} has .seed-base/seed.yaml, so a seed was applied there already; run bl-reseed to take a newer seed\n`,
  );
  writeSeed(join(seedRoot, 'missing'), { m: 'm\n' }, { seed: { files: ['m', 'gone\nfile'] } });
  const missing = await run([pathToFileURL(join(seedRoot, 'missing')).href, join(base, 'other')], registry);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /^bl-init: cannot read [^\n]*gone%0Afile: ENOENT[^\n]*'[^\n]*gone\\nfile'\n$/);
});

test('bl-init writes every seed file to .seed-base/ under its seed path, read-only, also one the directory had, and seed.yaml last, and prints no record of it', async () => {
  const { base, registry } = setup();
  const dir = join(base, 'backlog');
  mkdirSync(join(dir, 'config'), { recursive: true });
  writeFileSync(join(dir, 'config', 'b.yaml'), 'mine\n');
  const { result, written } = await writtenBy(() => run(['small', dir], registry));
  assert.equal(result.code, 0, result.stderr);
  assert.ok(!result.records.some(({ path }) => path.startsWith(SEED_BASE)), JSON.stringify(result.records));
  const seedBase = join(dir, SEED_BASE);
  assert.deepEqual(
    treeOf(seedBase),
    [...Object.entries(SMALL), ['seed.yaml', 'seed: small\n']].sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  for (const [path] of treeOf(seedBase)) assert.equal(modeOf(join(seedBase, path)), 0o444, path);
  assert.equal(written.at(-1), 'seed.yaml');
  assert.equal(written.filter((name) => name === 'seed.yaml').length, 1);
});

test('.seed-base/seed.yaml holds the seed as given, and the commit when bl has a gitHead', async () => {
  const { base, seedRoot, registry } = setup();
  const url = pathToFileURL(join(seedRoot, 'small')).href;
  const installed = pathToFileURL(join(base, 'installed.json'));
  const cases = [
    { name: 'a name, from a checkout', argv: 'small', record: { seed: 'small' } },
    { name: 'a name, installed', argv: 'small', manifest: installed, record: { seed: 'small', commit: GIT_HEAD } },
    { name: 'a URL, installed', argv: url, manifest: installed, record: { seed: url, commit: GIT_HEAD } },
  ];
  for (const [index, { name, argv, manifest, record }] of cases.entries()) {
    const dir = join(base, `backlog-${index}`);
    const result = await run([argv, dir], registry, manifest);
    assert.equal(result.code, 0, `${name}: ${result.stderr}`);
    const value = parse(readFileSync(join(dir, SEED_BASE, 'seed.yaml'), 'utf8'));
    assert.deepEqual(value, record, name);
    assert.deepEqual(checkValue(SEED_BASE_SCHEMA, value), [], name);
  }
});

test('a gitHead that .seed-base/seed.yaml cannot record (empty, a number, an array) is an error: exit 1, nothing written', async () => {
  const { base, registry } = setup();
  for (const [index, gitHead] of ['', 42, ['x']].entries()) {
    const manifest = pathToFileURL(join(base, `bad-${index}.json`));
    writeFileSync(manifest, JSON.stringify({ name: 'bl', gitHead }));
    const dir = join(base, `backlog-${index}`);
    mkdirSync(dir);
    const { code, stderr, records } = await run(['small', dir], registry, manifest);
    assert.deepEqual([code, records], [1, []], JSON.stringify(gitHead));
    assert.match(stderr, new RegExp(`^bl-init: ${RegExp.escape(manifest.href)}: /gitHead: \\w+: [^\\n]+\\n$`));
    assert.deepEqual(readdirSync(dir), [], JSON.stringify(gitHead));
  }
});

test('without .seed-base/seed.yaml, a second run finishes the copy of .seed-base/', async () => {
  const { base, registry } = setup();
  const dir = join(base, 'backlog');
  assert.equal((await run(['small', dir], registry)).code, 0);
  const complete = treeOf(join(dir, SEED_BASE));
  // A run that stopped after some files of .seed-base/: one is missing and seed.yaml is not there.
  unlinkSync(join(dir, SEED_BASE, 'seed.yaml'));
  unlinkSync(join(dir, SEED_BASE, 'config', 'b.yaml'));
  const second = await run(['small', dir], registry);
  assert.equal(second.code, 0, second.stderr);
  assert.deepEqual(second.records, []);
  assert.equal(second.stderr, WARNING(dir));
  assert.deepEqual(treeOf(join(dir, SEED_BASE)), complete);
});

test('of two bl-init processes on one directory, one copies its seed and the other names bl-reseed and exits 1', async (t) => {
  const { base, seedRoot } = setup();
  writeSeed(join(seedRoot, 'a'), { 'from-a.md': 'a\n' });
  writeSeed(join(seedRoot, 'b'), { 'from-b.md': 'b\n' });
  const dir = join(base, 'backlog');
  mkdirSync(dir);
  // The server answers no seed.yaml before both processes ask for theirs, so both have checked
  // <dir> for .seed-base/seed.yaml before either one writes.
  let asked = 0;
  /** @type {() => void} */
  let both = () => {};
  const bothAsked = new Promise((done) => (both = () => done(undefined)));
  const server = await serve(t, seedRoot, {
    gate: (path) => {
      if (!path.endsWith('/seed.yaml')) return Promise.resolve();
      asked += 1;
      if (asked === 2) both();
      return bothAsked;
    },
  });
  const results = await Promise.all(
    ['a', 'b'].map((name) => spawnToFiles(process.execPath, [BL_INIT, new URL(`${name}/`, server).href, dir]).closed),
  );
  const winner = results.findIndex(({ status }) => status === 0);
  assert.notEqual(winner, -1, JSON.stringify(results));
  const loser = results[1 - winner];
  assert.equal(loser.status, 1, loser.stderr);
  assert.match(loser.stderr, /has \.seed-base\/seed\.yaml, so a seed was applied there already; run bl-reseed/);
  assert.equal(loser.stdout, '');
  const name = ['a', 'b'][winner];
  assert.deepEqual(tree(dir), [[`from-${name}.md`, `${name}\n`]]);
  assert.deepEqual(
    treeOf(join(dir, SEED_BASE)).map(([path]) => path),
    [`from-${name}.md`, 'seed.yaml'],
  );
});

test('bl-init rejects a directory at a seed path', async () => {
  const at = 'config/b.yaml';
  /** Each case: what it puts at `at` (before the run, or in the race window) and the outcome. */
  const cases = [
    { name: 'regular file', before: (t) => writeFileSync(t, 'mine\n'), skipped: true },
    {
      name: 'symlink to a regular file',
      before: (t) => {
        writeFileSync(`${t}.real`, 'mine\n');
        symlinkSync(`${t}.real`, t);
      },
      skipped: true,
    },
    { name: 'file made by a racing caller', race: (t) => writeFileSync(t, 'mine\n'), skipped: true },
    { name: 'directory', before: (t) => mkdirSync(t), skipped: false },
    {
      name: 'symlink to a directory',
      before: (t) => {
        mkdirSync(`${t}.d`);
        symlinkSync(`${t}.d`, t);
      },
      skipped: false,
    },
    { name: 'dangling symlink', before: (t) => symlinkSync(`${t}.gone`, t), skipped: false },
  ];
  for (const { name, before, race, skipped } of cases) {
    const { base, registry } = setup();
    const dir = join(base, 'backlog');
    const target = join(dir, at);
    mkdirSync(dirname(target), { recursive: true });
    before?.(target);
    if (race) _hooks.beforeRename = (tmp) => tmp.includes('b.yaml') && race(target);
    let result;
    try {
      result = await run(['small', dir], registry);
    } finally {
      _hooks.beforeRename = null;
    }
    if (skipped) {
      assert.equal(result.code, 0, name);
      assert.ok(!result.records.some((r) => r.path === at), name);
      assert.equal(readFileSync(target, 'utf8'), 'mine\n', name);
    } else {
      assert.equal(result.code, 1, name);
      assert.equal(result.stderr, `bl-init: ${at} exists in ${dir} and is not a regular file\n`, name);
    }
  }
});

test('bl-init creates a directory that does not exist', async () => {
  const { base, registry } = setup();
  const dir = join(base, 'a', 'b');
  const { code, records } = await run(['small', dir], registry);
  assert.equal(code, 0);
  assert.equal(records.length, SORTED.length);
  assert.equal(readFileSync(join(dir, 'backlog.yaml'), 'utf8'), SMALL['backlog.yaml']);
});

test('without a directory, bl-init copies into the current directory', async () => {
  const { base, registry } = setup();
  const dir = join(base, 'here');
  mkdirSync(dir);
  const cwd = process.cwd();
  process.chdir(dir);
  let result;
  try {
    result = await run(['small'], registry);
  } finally {
    process.chdir(cwd);
  }
  assert.equal(result.code, 0);
  assert.deepEqual(
    result.records,
    SORTED.map((path) => ({ path })),
  );
  assert.equal(readFileSync(join(dir, 'config', 'a', 'z.md'), 'utf8'), SMALL['config/a/z.md']);
  assert.equal(result.stderr, WARNING(dir));
});

test('outside a git work tree bl-init warns on stderr and exits 0, also when it copies nothing', async () => {
  const { base, registry } = setup();
  const dir = join(base, 'backlog');
  const first = await run(['small', dir], registry);
  assert.equal(first.code, 0);
  assert.equal(first.stderr, WARNING(dir));
  unlinkSync(join(dir, SEED_BASE, 'seed.yaml'));
  const second = await run(['small', dir], registry);
  assert.equal(second.code, 0);
  assert.deepEqual(second.records, []);
  assert.equal(second.stderr, WARNING(dir));
});

test('inside a git work tree bl-init prints no warning', async () => {
  const { base, registry } = setup();
  const repo = join(base, 'repo');
  mkdirSync(repo);
  initRepo(repo);
  const { code, stderr, records } = await run(['small', join(repo, 'backlog')], registry);
  assert.equal(code, 0);
  assert.equal(stderr, '');
  assert.equal(records.length, SORTED.length);
});

test('a missing or unknown name, a relative URL, another scheme, or a wrong number of arguments prints the usage and the names, exits 2 and writes nothing', async () => {
  const { base, seedRoot, registry } = setup();
  const dir = join(base, 'backlog');
  const argvs = [[], ['nope', dir], ['small', dir, 'extra'], ['seed/small/', dir], ['../seed/small', dir]];
  argvs.push(['ftp://127.0.0.1/small/', dir], [relative(process.cwd(), join(seedRoot, 'small')), dir]);
  for (const argv of argvs) {
    const { code, stderr, records } = await run(argv, registry);
    assert.equal(code, 2, JSON.stringify(argv));
    assert.equal(stderr, 'usage: bl-init <seed> [<dir>]\npatterns: other small\n', JSON.stringify(argv));
    assert.deepEqual(records, []);
    assert.equal(existsSync(dir), false, JSON.stringify(argv));
  }
  assert.deepEqual(readdirSync(base).sort(), ['checkout.json', 'installed.json', 'seed']);
});

/**
 * A seed root with the chain `top` → `mid` → `small`, each `base` a relative URL: `mid` adds a
 * file and replaces one of `small`'s; `top` replaces one of `small`'s and one of `mid`'s.
 */
function chain() {
  const setupResult = setup();
  const { seedRoot, registry } = setupResult;
  writeSeed(join(seedRoot, 'mid'), { 'backlog.yaml': 'language: de\n', 'mid.md': 'mid\n' }, { base: '../small/' });
  writeSeed(join(seedRoot, 'top'), { 'config/b.yaml': 'b: 3\n', 'mid.md': 'top\n' }, { base: '../mid' });
  writeFileSync(registry, 'small: small/\nother: other/\nmid: mid/\ntop: top/\n');
  /** The files that `bl-init top` copies: path → text. */
  const expected = { ...COPIED, 'backlog.yaml': 'language: de\n', 'config/b.yaml': 'b: 3\n', 'mid.md': 'top\n' };
  return { ...setupResult, expected: Object.entries(expected).sort(([a], [b]) => (a < b ? -1 : 1)) };
}

test("a seed with a base copies the base's files and its own, its own file wins a path that both list, and a chain of three works", async () => {
  const { base, registry, seedRoot, expected } = chain();
  const mid = join(base, 'mid');
  const result = await run(['mid', mid], registry);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(
    result.records,
    [...SORTED, 'mid.md'].sort().map((path) => ({ path })),
  );
  assert.equal(readFileSync(join(mid, 'backlog.yaml'), 'utf8'), 'language: de\n');
  assert.equal(readFileSync(join(mid, 'config', 'b.yaml'), 'utf8'), SMALL['config/b.yaml']);

  const top = join(base, 'top');
  const { code, records } = await run(['top', top], registry);
  assert.equal(code, 0);
  assert.deepEqual(
    records,
    [...SORTED, 'mid.md'].sort().map((path) => ({ path })),
  );
  assert.deepEqual(tree(top), expected);
  assert.equal(existsSync(join(top, 'seed.yaml')), false);
  assert.ok(existsSync(join(seedRoot, 'top', 'seed.yaml')));
  // .seed-base/ holds the chain under its seed paths (gitignore, not .gitignore): the files that
  // only the farthest base has, and at each path that two seeds list, the nearer seed's file.
  const seedBase = join(top, SEED_BASE);
  const saved = { ...SMALL, 'backlog.yaml': 'language: de\n', 'config/b.yaml': 'b: 3\n', 'mid.md': 'top\n' };
  assert.deepEqual(
    treeOf(seedBase),
    [...Object.entries(saved), ['seed.yaml', 'seed: top\n']].sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  for (const [path] of treeOf(seedBase)) assert.equal(modeOf(join(seedBase, path)), 0o444, path);
});

test('bl-init takes a file: URL and an http: URL of a seed whose base is relative, with and without a final /, and copies the same files as by name', async (t) => {
  const { base, registry, seedRoot, expected } = chain();
  const byName = join(base, 'by-name');
  assert.equal((await run(['top', byName], registry)).code, 0);
  assert.deepEqual(tree(byName), expected);
  const server = await serve(t, seedRoot);
  const fileUrl = pathToFileURL(join(seedRoot, 'top')).href;
  const httpUrl = new URL('top', server).href;
  for (const url of [fileUrl, `${fileUrl}/`, httpUrl, `${httpUrl}/`]) {
    const dir = join(base, `copy-${encodeURIComponent(url)}`);
    const { code, stderr, records } = await run([url, dir], registry);
    assert.equal(code, 0, `${url}: ${stderr}`);
    assert.deepEqual(
      records,
      expected.map(([path]) => ({ path })),
      url,
    );
    assert.deepEqual(tree(dir), expected, url);
  }
});

test('a relative URL in seeds.yaml and in base resolves against the file that holds it', async () => {
  const { base, seedRoot } = setup();
  // The registry and a seed sit in other directories than the seeds they name.
  const registry = pathToFileURL(join(base, 'registry', 'list', 'seeds.yaml'));
  mkdirSync(join(base, 'registry', 'list'), { recursive: true });
  writeFileSync(registry, 'far: ../../seed/far\n');
  writeSeed(join(seedRoot, 'far'), { 'far.md': 'far\n' }, { base: '../small/' });
  const dir = join(base, 'backlog');
  const { code, stderr, records } = await run(['far', dir], registry, pathToFileURL(join(base, 'checkout.json')));
  assert.equal(code, 0, stderr);
  assert.deepEqual(
    records,
    [...SORTED, 'far.md'].sort().map((path) => ({ path })),
  );
});

test('a base cycle, a missing listed file, a seed.yaml that fails SEED_SCHEMA (also a path in .seed-base/), an HTTP 404, a file: base of an HTTP seed and a base of another scheme each exit 1 and write nothing', async (t) => {
  const { base, seedRoot, registry } = setup();
  const server = await serve(t, seedRoot);
  writeSeed(join(seedRoot, 'a'), { a: 'a\n' }, { base: '../b/' });
  writeSeed(join(seedRoot, 'b'), { b: 'b\n' }, { base: '../a' });
  writeSeed(join(seedRoot, 'self'), { s: 's\n' }, { base: '.' });
  writeSeed(join(seedRoot, 'missing'), { m: 'm\n' }, { seed: { files: ['m', 'gone.md'] } });
  writeSeed(join(seedRoot, 'missing-base'), { m: 'm\n' }, { base: '../nowhere/' });
  writeSeed(join(seedRoot, 'no-files'), { m: 'm\n' }, { seed: { base: '../small/' } });
  writeSeed(join(seedRoot, 'unknown-key'), { m: 'm\n' }, { seed: { files: ['m'], extra: true } });
  writeSeed(join(seedRoot, 'dot-dot'), { m: 'm\n' }, { seed: { files: ['m', '../small/backlog.yaml'] } });
  writeSeed(join(seedRoot, 'absolute'), { m: 'm\n' }, { seed: { files: ['/etc/hostname'] } });
  // A line break before a . or .. segment (LF, CR, U+2028, U+2029): the path would not round-trip.
  const BREAKS = ['folder\n/../m', 'folder\r/./m', 'folder\u2028/../m', 'folder\u2029/./m'];
  for (const [index, path] of BREAKS.entries()) {
    writeSeed(join(seedRoot, `break-${index}`), { m: 'm\n' }, { seed: { files: ['k', path] } });
    writeFileSync(join(seedRoot, `break-${index}`, 'k'), 'k\n');
  }
  writeSeed(join(seedRoot, 'lists-itself'), { m: 'm\n' }, { seed: { files: ['m', 'seed.yaml'] } });
  writeSeed(
    join(seedRoot, 'lists-ignore'),
    { m: 'm\n', '.gitignore': 'x\n' },
    { seed: { files: ['m', '.gitignore'] } },
  );
  // .seed-base/ is bl's: a file under it, its seed.yaml, and .seed-base itself as a file.
  writeSeed(join(seedRoot, 'in-seed-base'), { a: 'a\n', '.seed-base/notes.md': 'n\n' });
  writeSeed(join(seedRoot, 'seed-base-record'), { a: 'a\n', '.seed-base/seed.yaml': 'seed: forged\n' });
  writeSeed(join(seedRoot, 'seed-base-file'), { a: 'a\n', '.seed-base': 'f\n' });
  // bl's other files: under the record seed.yaml of .seed-base/, and bl's lock and staging files.
  const OWNED = ['seed.yaml/child', '.bl/lock/seed-base.lock', '.bl/lock/reseed.pending', '.bl/tmp/x', '.bl'];
  for (const [index, path] of OWNED.entries()) {
    writeSeed(join(seedRoot, `owned-${index}`), { a: 'a\n' }, { seed: { files: ['a', path] } });
  }
  writeSeed(join(seedRoot, 'file-base'), { m: 'm\n' }, { base: pathToFileURL(join(seedRoot, 'small')).href });
  writeSeed(join(seedRoot, 'ftp-base'), { m: 'm\n' }, { base: 'ftp://127.0.0.1/small/' });
  writeSeed(join(seedRoot, 'not-yaml'), { m: 'm\n' }, { seed: 'x' });
  writeFileSync(join(seedRoot, 'not-yaml', 'seed.yaml'), 'files: [m\n');
  const at = (/** @type {string} */ name) => pathToFileURL(join(seedRoot, name)).href;
  /** A pattern of the whole message, from text that holds no pattern syntax. */
  const exactly = (/** @type {string} */ text) => new RegExp(`^${RegExp.escape(text)}`);
  const cases = [
    { argv: at('a'), message: exactly(`base cycle: ${at('a')}/ -> ${at('b')}/ -> ${at('a')}/\n`) },
    { argv: at('self'), message: exactly(`base cycle: ${at('self')}/ -> ${at('self')}/\n`) },
    { argv: at('missing'), message: exactly(`cannot read ${at('missing')}/gone.md: ENOENT`) },
    { argv: at('missing-base'), message: exactly(`cannot read ${at('nowhere')}/seed.yaml: ENOENT`) },
    { argv: at('no-files'), message: /seed.yaml: \/files: required: must have required property 'files'\n$/ },
    { argv: at('unknown-key'), message: /seed.yaml: \/extra: additionalProperties: / },
    { argv: at('dot-dot'), message: /seed.yaml: \/files\/1: pattern: / },
    { argv: at('absolute'), message: /seed.yaml: \/files\/0: pattern: / },
    ...BREAKS.map((_, index) => ({ argv: at(`break-${index}`), message: /seed.yaml: \/files\/1: pattern: / })),
    { argv: at('lists-itself'), message: /seed.yaml: \/files\/1: not: / },
    { argv: at('lists-ignore'), message: /seed.yaml: \/files\/1: not: / },
    { argv: at('in-seed-base'), message: /seed.yaml: \/files\/1: not: / },
    { argv: at('seed-base-record'), message: /seed.yaml: \/files\/1: not: / },
    { argv: at('seed-base-file'), message: /seed.yaml: \/files\/1: not: / },
    ...OWNED.map((_, index) => ({ argv: at(`owned-${index}`), message: /seed.yaml: \/files\/1: not: / })),
    { argv: at('not-yaml'), message: /seed.yaml: / },
    {
      argv: new URL('nowhere/', server).href,
      message: exactly(`cannot read ${server.href}nowhere/seed.yaml: HTTP 404 Not Found\n`),
    },
    {
      argv: new URL('missing/', server).href,
      message: exactly(`cannot read ${server.href}missing/gone.md: HTTP 404 Not Found\n`),
    },
    {
      argv: new URL('file-base/', server).href,
      message: exactly(
        `${server.href}file-base/seed.yaml: a seed read over HTTP cannot have the file: base ${at('small')}/\n`,
      ),
    },
    { argv: at('ftp-base'), message: exactly('cannot read ftp://127.0.0.1/small/seed.yaml: ftp: is not file:') },
  ];
  for (const { argv, message } of cases) {
    const dir = join(base, 'backlog');
    mkdirSync(dir, { recursive: true });
    const { code, stderr, records } = await run([argv, dir], registry);
    assert.equal(code, 1, `${argv}: ${stderr}`);
    assert.match(stderr, /^bl-init: [^\n]*\n$/, argv);
    assert.match(stderr.slice('bl-init: '.length), message, argv);
    assert.deepEqual(records, [], argv);
    assert.deepEqual(readdirSync(dir), [], argv);
  }
});

test('bl-init rejects external listed paths before reading', { timeout: 30_000 }, async () => {
  const { base, seedRoot, registry } = setup();
  const outside = join(base, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'secret'), 'secret\n');
  // A FIFO blocks a read until a writer opens it, so reading one would hang the test.
  mkfifo(join(outside, 'fifo'));
  writeSeed(join(seedRoot, 'fifo-link'), { m: 'm\n' }, { seed: { files: ['m', 'linked'] } });
  symlinkSync(join(outside, 'fifo'), join(seedRoot, 'fifo-link', 'linked'));
  writeSeed(join(seedRoot, 'fifo-inside'), { m: 'm\n' }, { seed: { files: ['m', 'fifo'] } });
  mkfifo(join(seedRoot, 'fifo-inside', 'fifo'));
  writeSeed(join(seedRoot, 'file-link'), { m: 'm\n' }, { seed: { files: ['m', 'linked'] } });
  symlinkSync(join(outside, 'secret'), join(seedRoot, 'file-link', 'linked'));
  writeSeed(join(seedRoot, 'dir-link'), { m: 'm\n' }, { seed: { files: ['m', 'linked/secret'] } });
  symlinkSync(outside, join(seedRoot, 'dir-link', 'linked'));
  writeSeed(join(seedRoot, 'base-link'), { m: 'm\n' }, { base: '../file-link/' });
  writeSeed(join(seedRoot, 'inner-link'), { m: 'm\n' }, { seed: { files: ['m', 'again'] } });
  symlinkSync('m', join(seedRoot, 'inner-link', 'again'));
  symlinkSync(join(seedRoot, 'small'), join(seedRoot, 'linked-seed'));
  const at = (/** @type {string} */ name) => pathToFileURL(join(seedRoot, name)).href;
  const leaves = (/** @type {string} */ seed, /** @type {string} */ path) =>
    `bl-init: ${at(`${seed}/${path}`)} resolves to ${join(outside, 'secret')}, outside its seed ${join(seedRoot, seed)}\n`;
  const cases = [
    { name: 'a listed symlink', argv: at('file-link'), stderr: leaves('file-link', 'linked') },
    { name: 'a symlink in the parent path', argv: at('dir-link'), stderr: leaves('dir-link', 'linked/secret') },
    { name: "a base seed's listed symlink", argv: at('base-link'), stderr: leaves('file-link', 'linked') },
    {
      name: 'a listed symlink to a FIFO outside',
      argv: at('fifo-link'),
      stderr: `bl-init: ${at('fifo-link/linked')} resolves to ${join(outside, 'fifo')}, outside its seed ${join(seedRoot, 'fifo-link')}\n`,
    },
    {
      name: 'a FIFO inside the seed',
      argv: at('fifo-inside'),
      stderr: `bl-init: cannot read ${at('fifo-inside/fifo')}: ${join(seedRoot, 'fifo-inside', 'fifo')} is not a regular file\n`,
    },
    { name: 'a symlink to a file inside the seed', argv: at('inner-link'), code: 0 },
    { name: 'a seed directory that is a symlink', argv: at('linked-seed'), code: 0 },
  ];
  for (const { name, argv, stderr, code = 1 } of cases) {
    const dir = join(base, `backlog-${relative(seedRoot, fileURLToPath(argv))}`);
    mkdirSync(dir);
    const result = await run([argv, dir], registry);
    assert.equal(result.code, code, `${name}: ${result.stderr}`);
    if (code === 1) {
      assert.equal(result.stderr, stderr, name);
      assert.deepEqual(readdirSync(dir), [], name);
    }
  }
});

/** Make a FIFO at `path`: Node has no call for it. */
function mkfifo(path) {
  assert.equal(spawnSync('mkfifo', [path], { stdio: ['ignore', 'pipe', 'pipe'] }).status, 0, `mkfifo ${path}`);
}

/**
 * Run `body` while `fs.openSync` calls `hook(path, 'before')` before it opens a path and
 * `hook(path, 'after')` after it, also in `init.js`'s named import (`syncBuiltinESMExports`).
 * @param {(path: string, when: 'before'|'after') => void} hook
 * @param {() => Promise<T>} body
 * @template T
 */
async function onOpen(hook, body) {
  const original = fs.openSync;
  fs.openSync = (path, ...rest) => {
    hook(String(path), 'before');
    const fd = original(path, ...rest);
    hook(String(path), 'after');
    return fd;
  };
  syncBuiltinESMExports();
  try {
    return await body();
  } finally {
    fs.openSync = original;
    syncBuiltinESMExports();
  }
}

test('rejectSourceSymlinkSwapBeforeCopy', async () => {
  const { base, seedRoot, registry } = setup();
  const outside = join(base, 'outside');
  writeSeed(outside, { a: 'secret\n' });
  const at = (/** @type {string} */ name) => pathToFileURL(join(seedRoot, name)).href;
  const changed = (/** @type {string} */ seed, /** @type {string} */ path) =>
    `bl-init: cannot read ${at(`${seed}/${path}`)}: ${join(seedRoot, seed, path)} changed while bl opened it\n`;
  /** Swap the seed `swap`'s directory `p` for a symlink to `outside`, or swap it back. */
  const p = join(seedRoot, 'swap', 'p');
  const swap = () => {
    renameSync(p, `${p}.real`);
    symlinkSync(outside, p);
  };
  const back = () => {
    unlinkSync(p);
    renameSync(`${p}.real`, p);
  };
  /** Each case: its seed, and what happens before or after `init` opens the file `on`. */
  const cases = [
    {
      name: 'a parent directory swapped to a symlink outside before the open',
      argv: at('swap'),
      on: join(p, 'a'),
      before: swap,
      stderr: changed('swap', 'p/a'),
    },
    {
      name: 'a parent directory swapped before the open and back after it',
      argv: at('swap'),
      on: join(p, 'a'),
      before: swap,
      after: back,
      stderr: changed('swap', 'p/a'),
    },
    {
      name: "a base seed's parent directory swapped before the open",
      argv: at('swap-base'),
      on: join(p, 'a'),
      before: swap,
      stderr: changed('swap', 'p/a'),
    },
    {
      name: 'a listed file that goes before the open',
      argv: at('swap'),
      on: join(seedRoot, 'swap', 'm'),
      before: () => unlinkSync(join(seedRoot, 'swap', 'm')),
      stderr: `bl-init: cannot read ${at('swap/m')}: ENOENT: no such file or directory, open '${join(seedRoot, 'swap', 'm')}'\n`,
    },
    {
      name: 'a seed directory symlink that changes after seed.yaml is read',
      argv: at('moving'),
      on: join(seedRoot, 'one', 'seed.yaml'),
      after: () => {
        unlinkSync(join(seedRoot, 'moving'));
        symlinkSync(join(seedRoot, 'two'), join(seedRoot, 'moving'));
      },
      stderr: `bl-init: ${at('moving/m')} resolves to ${join(seedRoot, 'two', 'm')}, outside its seed ${join(seedRoot, 'one')}\n`,
    },
  ];
  for (const [index, { name, argv, on, before, after, stderr }] of cases.entries()) {
    for (const seed of ['swap', 'swap-base', 'one', 'two', 'moving'])
      rmSync(join(seedRoot, seed), { recursive: true, force: true });
    writeSeed(join(seedRoot, 'swap'), { m: 'm\n', 'p/a': 'inside\n' });
    writeSeed(join(seedRoot, 'swap-base'), { n: 'n\n' }, { base: '../swap/' });
    writeSeed(join(seedRoot, 'one'), { m: 'one\n' });
    writeSeed(join(seedRoot, 'two'), { m: 'two\n' });
    symlinkSync(join(seedRoot, 'one'), join(seedRoot, 'moving'));
    const dir = join(base, `backlog-${index}`);
    mkdirSync(dir);
    const done = new Set();
    const result = await onOpen(
      (path, when) => {
        if (path !== on || done.has(when)) return;
        done.add(when);
        (when === 'before' ? before : after)?.();
      },
      () => run([argv, dir], registry),
    );
    assert.equal(result.code, 1, `${name}: ${result.stderr}`);
    assert.equal(result.stderr, stderr, name);
    assert.deepEqual(readdirSync(dir), [], name);
  }
});

test('rejectDestinationParentSymlinkBeforeCopy', async () => {
  const { base, seedRoot, registry } = setup();
  const escape = join(base, 'escape');
  const cwd = process.cwd();
  const leads = (/** @type {string} */ dir, /** @type {string} */ path) =>
    `bl-init: ${join(dir, path)} leads to ${escape}, which is not a directory inside ${dir}\n`;
  /** Each case: what it puts in the destination `dir` before the run, or just before a write. */
  const cases = [
    {
      name: 'a parent symlink to a directory outside',
      before: (dir) => symlinkSync(escape, join(dir, 'config')),
      at: 'config',
    },
    {
      name: 'a deeper parent symlink to a directory outside',
      before: (dir) => {
        mkdirSync(join(dir, 'config'));
        symlinkSync(escape, join(dir, 'config', 'a'));
      },
      at: 'config/a',
    },
    { name: 'a .bl symlink to a directory outside', before: (dir) => symlinkSync(escape, join(dir, '.bl')), at: '.bl' },
    {
      // The swap comes after `config/.hidden`'s directory is checked and before its write, which
      // lands in the moved directory, inside `dir`; the next file in `config` is an error.
      name: 'a parent swapped to a symlink outside just before a write',
      race: (dir) => {
        renameSync(join(dir, 'config'), join(dir, 'config.moved'));
        symlinkSync(escape, join(dir, 'config'));
      },
      at: 'config',
      moved: ['.hidden'],
    },
  ];
  for (const [index, { name, before, race, at, moved }] of cases.entries()) {
    rmSync(escape, { recursive: true, force: true });
    mkdirSync(escape);
    const dir = join(base, `backlog-${index}`);
    mkdirSync(dir);
    before?.(dir);
    if (race) _hooks.beforeRename = (tmp) => tmp.includes('.hidden') && race(dir);
    let result;
    try {
      result = await run(['small', dir], registry);
    } finally {
      _hooks.beforeRename = null;
    }
    assert.equal(result.code, 1, `${name}: ${result.stderr}`);
    assert.equal(result.stderr, leads(dir, at), name);
    assert.deepEqual(readdirSync(escape), [], name);
    if (moved) assert.deepEqual(readdirSync(join(dir, 'config.moved')), moved, name);
    assert.equal(process.cwd(), cwd, name);
  }
  // A parent symlink to a directory inside `dir` is an error too: no file goes through it.
  const dir = join(base, 'inner');
  mkdirSync(join(dir, 'real'), { recursive: true });
  symlinkSync(join(dir, 'real'), join(dir, 'config'));
  const result = await run(['small', dir], registry);
  assert.equal(result.code, 1, result.stderr);
  assert.equal(
    result.stderr,
    `bl-init: ${join(dir, 'config')} leads to ${join(dir, 'real')}, which is not a directory inside ${dir}\n`,
  );
  assert.deepEqual(readdirSync(join(dir, 'real')), []);
});

test('rejectConflictingSeedPathsBeforeWrite', async (t) => {
  const { base, seedRoot, registry } = setup();
  const server = await serve(t, seedRoot);
  writeSeed(join(seedRoot, 'one'), { m: 'm\n' }, { seed: { files: ['m', 'a', 'a/b'] } });
  writeSeed(join(seedRoot, 'reversed'), { m: 'm\n' }, { seed: { files: ['a/b/c', 'm', 'a'] } });
  writeSeed(join(seedRoot, 'file-base'), { a: 'a\n' });
  writeSeed(join(seedRoot, 'dir-child'), { 'a/b': 'b\n' }, { base: '../file-base/' });
  writeSeed(join(seedRoot, 'dir-base'), { 'a/b': 'b\n' });
  writeSeed(join(seedRoot, 'file-child'), { a: 'a\n' }, { base: '../dir-base/' });
  writeSeed(join(seedRoot, 'prefix'), { a: 'a\n', 'ab/c': 'c\n', 'a.d/e': 'e\n' });
  // The seed's gitignore becomes the backlog's .gitignore (F-226, Decision 10).
  writeSeed(join(seedRoot, 'ignore'), { gitignore: 'x\n', '.gitignore/x': 'x\n' });
  writeSeed(join(seedRoot, 'ignore-base'), { gitignore: 'x\n' });
  writeSeed(join(seedRoot, 'ignore-child'), { '.gitignore/x': 'x\n' }, { base: '../ignore-base/' });
  const at = (/** @type {string} */ name) => pathToFileURL(join(seedRoot, name)).href;
  const conflict = (/** @type {string} */ path) =>
    `bl-init: the seed lists a both as a file and as a directory of ${path}\n`;
  const cases = [
    { argv: at('one'), stderr: conflict('a/b') },
    { argv: at('reversed'), stderr: conflict('a/b/c') },
    { argv: at('dir-child'), stderr: conflict('a/b') },
    { argv: at('file-child'), stderr: conflict('a/b') },
    { argv: new URL('dir-child/', server).href, stderr: conflict('a/b') },
    { argv: new URL('file-child/', server).href, stderr: conflict('a/b') },
    { argv: at('prefix'), code: 0 },
    {
      argv: at('ignore'),
      stderr: 'bl-init: the backlog gets .gitignore both as a file and as a directory of .gitignore/x\n',
    },
    {
      argv: at('ignore-child'),
      stderr: 'bl-init: the backlog gets .gitignore both as a file and as a directory of .gitignore/x\n',
    },
  ];
  for (const [index, { argv, stderr, code = 1 }] of cases.entries()) {
    const dir = join(base, `backlog-${index}`);
    mkdirSync(dir);
    const result = await run([argv, dir], registry);
    assert.equal(result.code, code, `${argv}: ${result.stderr}`);
    if (code === 1) {
      assert.equal(result.stderr, stderr, argv);
      assert.deepEqual(readdirSync(dir), [], argv);
    }
  }
});

test('next/bin/bl-init with no seed or an unknown name exits 2 and names roost on stderr', async () => {
  for (const argv of [[], ['nope']]) {
    const { status, stdout, stderr } = await spawnToFiles(process.execPath, [BL_INIT, ...argv], {
      cwd: mkTempDir('bl-init-'),
    }).closed;
    assert.equal(status, 2, JSON.stringify(argv));
    assert.equal(stdout, '');
    assert.match(stderr, /^usage: bl-init <seed> \[<dir>\]\npatterns: .*\broost\b/);
  }
});
