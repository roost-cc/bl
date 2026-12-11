import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { parseDocument } from 'yaml';
import { spawnSyncFiles } from '../lib/child-stdio.js';
import { FORK_SKIP, forkCopy } from '../test/helpers/backlog-fork.js';
import { git, initRepo, withOrigin } from '../test/helpers/git.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { MESSAGE, USAGE, migrate } from './main.js';
import { oldItems } from './old-items.js';
import { startedItems } from './started.js';

const BIN = fileURLToPath(new URL('../bin/bl-migrate', import.meta.url));

/** Run `bin/bl-migrate …args`. */
const blMigrate = (/** @type {string[]} */ ...args) =>
  spawnSyncFiles(process.execPath, [BIN, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** A clean backlog in a temp git repo with a bare `origin`. */
function backlog() {
  const root = mkTempDir('bl-migrate-main-');
  initRepo(root);
  writeFileSync(join(root, '.gitignore'), '.bl/\n');
  writeFileSync(join(root, 'backlog.json'), '{}\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'start');
  withOrigin(root);
  return root;
}

/** `migrate(argv, opts)` with what it printed on stdout and stderr. */
async function run(t, argv, opts) {
  const out = t.mock.method(console, 'log', () => {});
  const err = t.mock.method(console, 'error', () => {});
  const code = await migrate(argv, opts);
  const text = (m) => m.mock.calls.map((c) => `${c.arguments.join(' ')}\n`).join('');
  return { code, stdout: text(out), stderr: text(err) };
}

const WRITE_A = [{ name: 'a', run: ({ root, ops }) => ops.write(join(root, 'a.md'), 'a\n') }];

test('bl-migrate commits the steps and prints the commit', async (t) => {
  const root = backlog();
  const { code, stdout, stderr } = await run(t, ['--backlog', root], { steps: WRITE_A });
  assert.equal(stderr, '');
  assert.equal(code, 0);
  assert.equal(stdout, `committed ${git(root, 'rev-parse', '--short=7', 'HEAD')}: ${MESSAGE}\n`);
  assert.equal(git(root, 'log', '-1', '--format=%s'), MESSAGE);
});

test('bl-migrate --dry-run prints the changes and changes nothing', async (t) => {
  const root = backlog();
  const head = git(root, 'rev-parse', 'HEAD');
  const { code, stdout } = await run(t, ['--dry-run', '--backlog', root], { steps: WRITE_A });
  assert.equal(code, 0);
  assert.equal(stdout, 'A  a.md\n');
  assert.equal(git(root, 'rev-parse', 'HEAD'), head);
  assert.equal(git(root, 'status', '--porcelain', '--untracked-files=all'), '');
});

test('bl-migrate prints that there is nothing to migrate when the steps change nothing', async (t) => {
  const root = backlog();
  for (const argv of [
    ['--backlog', root],
    ['--dry-run', '--backlog', root],
  ]) {
    const { code, stdout } = await run(t, argv, { steps: [] });
    assert.equal(code, 0);
    assert.equal(stdout, 'nothing to migrate\n');
  }
});

test('bl-migrate exits 1 with the refusal, and 2 with the usage on a bad argument', async (t) => {
  const root = backlog();
  writeFileSync(join(root, 'stray.md'), 'x\n');
  const refused = await run(t, ['--backlog', root], { steps: WRITE_A });
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /^migration refused: the backlog's work tree is not clean/);
  const bad = await run(t, ['--nope'], { steps: WRITE_A });
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, new RegExp(`'--nope'.*\\n${USAGE.replace(/[[\]]/g, '\\$&')}\\n$`));
  const help = await run(t, ['-h'], { steps: WRITE_A });
  assert.deepEqual(help, { code: 0, stdout: `${USAGE}\n`, stderr: '' });
});

/**
 * Finish each started item of the backlog at `root` (a transition to `done`,
 * or `status: done`), commit and push: what the operator does before the real
 * run (Decision A3).
 */
function finishStarted(root) {
  const started = oldItems(root).filter((item) => startedItems([item]).length > 0);
  for (const { path } of started) {
    const text = readFileSync(join(root, path), 'utf8');
    const end = text.indexOf('\n---\n', 4);
    const doc = parseDocument(text.slice(4, end));
    if (doc.has('transitions')) doc.addIn(['transitions'], { at: '2026-12-11T00:00:00Z', to: 'done', by: 'test' });
    else doc.set('status', 'done');
    writeFileSync(join(root, path), `---\n${doc.toString()}${text.slice(end + 1)}`);
  }
  if (started.length === 0) return;
  git(root, 'commit', '-q', '-a', '-m', 'finish the started items');
  git(root, 'push', '-q', 'origin', 'main');
}

test('bl-migrate on a copy of the fork refuses, naming each started item', { skip: FORK_SKIP }, () => {
  const { root } = forkCopy();
  const started = startedItems(oldItems(root));
  const r = blMigrate('--dry-run', '--backlog', root);
  if (started.length === 0) return assert.equal(r.status, 0, r.stderr);
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /^migration refused: work is live:\n/);
  for (const line of started) assert.ok(r.stderr.includes(`\n  ${line}\n`), line);
});

test(
  'bl-migrate --dry-run on a copy of the fork with no started item exits 0 and changes nothing',
  { skip: FORK_SKIP },
  () => {
    const { root } = forkCopy();
    finishStarted(root);
    const head = git(root, 'rev-parse', 'HEAD');
    const r = blMigrate('--dry-run', '--backlog', root);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(git(root, 'rev-parse', 'HEAD'), head);
    assert.equal(git(root, 'status', '--short'), '');
    // The backlog.yaml step (S-2092) names each dropped key of backlog.json with its source.
    const lines = r.stdout.split('\n');
    assert.ok(lines.includes('A  backlog.yaml'), r.stdout);
    assert.ok(
      lines.some((line) => /^backlog\.json forge: dropped, .*\(D-83, D-84\)$/.test(line)),
      r.stdout,
    );
  },
);

test(
  'after a real bl-migrate on a copy of the fork, bl-validate reports no configuration fault',
  { skip: FORK_SKIP },
  () => {
    const { root } = forkCopy();
    finishStarted(root);
    const env = { ...process.env, HOME: mkTempDir('bl-migrate-home-'), XDG_CONFIG_HOME: '' };
    const run = (/** @type {string} */ bin, /** @type {string[]} */ args) =>
      spawnSyncFiles(process.execPath, [fileURLToPath(new URL(`../bin/${bin}`, import.meta.url)), ...args], {
        cwd: root,
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    const r = run('bl-migrate', ['--backlog', root]);
    assert.equal(r.status, 0, r.stderr);
    // The shop-files step (S-2093): the seed is in, and of the top-level files outside config/,
    // only backlog.yaml, the dictionary's rename, roadmap.md and the deleted files changed.
    assert.ok(existsSync(join(root, 'config/items/story.yaml')));
    const changed = git(root, 'diff', '--name-status', '-M', 'HEAD~1', 'HEAD')
      .split('\n')
      .filter((line) => !/\t(config|graphs)\//.test(line) && !line.split('\t').at(-1).includes('/'));
    assert.deepEqual(changed.sort(), [
      'A\tbacklog.yaml',
      'D\tallowed-tools.json',
      'D\tbacklog.json',
      'D\tflow.json',
      'M\troadmap.md',
      'R100\tcoding-dictionary.yaml\tdictionary.yaml',
    ]);
    assert.ok(git(root, 'diff', '--name-status', 'HEAD~1', 'HEAD').includes('D\tdocs/roost-dictionary.yaml'));
    assert.doesNotMatch(readFileSync(join(root, 'roadmap.md'), 'utf8'), /^---\n/);
    // With a configuration fault, bl-validate gives only those, each naming its file; else the
    // item's own findings, each naming the item (the later steps of F-146 move the items).
    const id = oldItems(root).find((item) => item.type === 'story').id;
    const validate = run('bl-validate', [id]);
    assert.equal(validate.stderr, '');
    const records = validate.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      records.filter((record) => !/^S-\d+$/.test(record.where)),
      [],
    );
  },
);
