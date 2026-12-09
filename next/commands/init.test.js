/**
 * `bl-init <pattern> [<dir>]` (F-193, Design, "`bl-init`") on a small fixture pattern in a temp
 * seed root, and `next/bin/bl-init` itself as a process.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { checkValue } from '../config/check.js';
import { _hooks } from '../lib/atomic-write.js';
import { initRepo } from '../test/helpers/git.js';
import { spawnToFiles } from '../test/helpers/spawn-files.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { INIT_RECORD_SCHEMA, init } from './init.js';

/** The program itself, with the real seed root. */
const BL_INIT = fileURLToPath(new URL('../bin/bl-init', import.meta.url));

/** The fixture pattern `small`: path → text. */
const SMALL = {
  '.gitignore': '.bl/\n',
  'backlog.yaml': 'language: en\n',
  'config/b.yaml': 'b: 1\n',
  'config/a/z.md': 'z\n',
  'config/.hidden': 'h\n',
};

/** `SMALL`'s paths in sorted order. */
const SORTED = ['.gitignore', 'backlog.yaml', 'config/.hidden', 'config/a/z.md', 'config/b.yaml'];

/**
 * A temp directory that git's search for a repository does not leave, with a seed root that
 * holds the patterns `small` and `other`.
 */
function setup() {
  const base = mkTempDir('bl-init-');
  process.env.GIT_CEILING_DIRECTORIES = base;
  const seedRoot = join(base, 'seed');
  for (const [path, text] of Object.entries(SMALL)) {
    mkdirSync(dirname(join(seedRoot, 'small', path)), { recursive: true });
    writeFileSync(join(seedRoot, 'small', path), text);
  }
  mkdirSync(join(seedRoot, 'other'));
  writeFileSync(join(seedRoot, 'other', 'x'), 'x\n');
  return { base, seedRoot };
}

/**
 * Run `init(argv)` in this process and give its exit code, its stderr and stdout's records, each
 * line checked against `INIT_RECORD_SCHEMA`.
 */
function run(argv, seedRoot) {
  const out = [];
  const err = [];
  const { write: stdout } = process.stdout;
  const { write: stderr } = process.stderr;
  process.stdout.write = (chunk) => out.push(String(chunk)) > 0;
  process.stderr.write = (chunk) => err.push(String(chunk)) > 0;
  let code;
  try {
    code = init(argv, { seedRoot });
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
  const records = out
    .join('')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  for (const record of records) assert.deepEqual(checkValue(INIT_RECORD_SCHEMA, record), [], JSON.stringify(record));
  return { code, stderr: err.join(''), records };
}

const WARNING = (dir) =>
  `bl-init: ${dir} is not in a git repository; bl commits every backlog change, so run git init there\n`;

test('bl-init copies every regular file of the pattern, dot files included, and prints one record per file in sorted order', () => {
  const { base, seedRoot } = setup();
  const dir = join(base, 'backlog');
  mkdirSync(dir);
  const { code, records } = run(['small', dir], seedRoot);
  assert.equal(code, 0);
  assert.deepEqual(
    records,
    SORTED.map((path) => ({ path })),
  );
  for (const [path, text] of Object.entries(SMALL)) assert.equal(readFileSync(join(dir, path), 'utf8'), text, path);
});

test('a file that exists keeps its text and is not printed, and a second run prints nothing', () => {
  const { base, seedRoot } = setup();
  const dir = join(base, 'backlog');
  mkdirSync(join(dir, 'config'), { recursive: true });
  writeFileSync(join(dir, 'config', 'b.yaml'), 'mine\n');
  const first = run(['small', dir], seedRoot);
  assert.equal(first.code, 0);
  assert.deepEqual(
    first.records,
    SORTED.filter((path) => path !== 'config/b.yaml').map((path) => ({ path })),
  );
  assert.equal(readFileSync(join(dir, 'config', 'b.yaml'), 'utf8'), 'mine\n');
  const second = run(['small', dir], seedRoot);
  assert.equal(second.code, 0);
  assert.deepEqual(second.records, []);
  assert.equal(readFileSync(join(dir, 'config', 'b.yaml'), 'utf8'), 'mine\n');
});

test('bl-init rejects a directory at a seed path', () => {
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
    const { base, seedRoot } = setup();
    const dir = join(base, 'backlog');
    const target = join(dir, at);
    mkdirSync(dirname(target), { recursive: true });
    before?.(target);
    if (race) _hooks.beforeRename = (tmp) => tmp.includes('b.yaml') && race(target);
    let result;
    try {
      result = run(['small', dir], seedRoot);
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

test('bl-init creates a directory that does not exist', () => {
  const { base, seedRoot } = setup();
  const dir = join(base, 'a', 'b');
  const { code, records } = run(['small', dir], seedRoot);
  assert.equal(code, 0);
  assert.equal(records.length, SORTED.length);
  assert.equal(readFileSync(join(dir, 'backlog.yaml'), 'utf8'), SMALL['backlog.yaml']);
});

test('without a directory, bl-init copies into the current directory', () => {
  const { base, seedRoot } = setup();
  const dir = join(base, 'here');
  mkdirSync(dir);
  const cwd = process.cwd();
  process.chdir(dir);
  let result;
  try {
    result = run(['small'], seedRoot);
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

test('outside a git work tree bl-init warns on stderr and exits 0, also when it copies nothing', () => {
  const { base, seedRoot } = setup();
  const dir = join(base, 'backlog');
  const first = run(['small', dir], seedRoot);
  assert.equal(first.code, 0);
  assert.equal(first.stderr, WARNING(dir));
  const second = run(['small', dir], seedRoot);
  assert.equal(second.code, 0);
  assert.deepEqual(second.records, []);
  assert.equal(second.stderr, WARNING(dir));
});

test('inside a git work tree bl-init prints no warning', () => {
  const { base, seedRoot } = setup();
  const repo = join(base, 'repo');
  mkdirSync(repo);
  initRepo(repo);
  const { code, stderr, records } = run(['small', join(repo, 'backlog')], seedRoot);
  assert.equal(code, 0);
  assert.equal(stderr, '');
  assert.equal(records.length, SORTED.length);
});

test('a missing or unknown pattern, or a wrong number of arguments, prints the usage and the patterns, exits 2 and writes nothing', () => {
  const { base, seedRoot } = setup();
  const dir = join(base, 'backlog');
  for (const argv of [[], ['nope', dir], ['small', dir, 'extra']]) {
    const { code, stderr, records } = run(argv, seedRoot);
    assert.equal(code, 2, JSON.stringify(argv));
    assert.equal(stderr, 'usage: bl-init <pattern> [<dir>]\npatterns: other small\n', JSON.stringify(argv));
    assert.deepEqual(records, []);
    assert.equal(existsSync(dir), false, JSON.stringify(argv));
  }
  assert.deepEqual(readdirSync(base).sort(), ['seed']);
});

test('next/bin/bl-init with no pattern or an unknown pattern exits 2 and names roost on stderr', async () => {
  for (const argv of [[], ['nope']]) {
    const { status, stdout, stderr } = await spawnToFiles(process.execPath, [BL_INIT, ...argv], {
      cwd: mkTempDir('bl-init-'),
    }).closed;
    assert.equal(status, 2, JSON.stringify(argv));
    assert.equal(stdout, '');
    assert.match(stderr, /^usage: bl-init <pattern> \[<dir>\]\npatterns: .*\broost\b/);
  }
});
