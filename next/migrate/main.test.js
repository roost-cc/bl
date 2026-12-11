import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { spawnSyncFiles } from '../lib/child-stdio.js';
import { checkGraphText, gitattributes, graphs } from '../store/graphs.js';
import { idPrefixes } from '../store/items.js';
import { FORK_SKIP, finishStarted, forkCopy, missingWords } from '../test/helpers/backlog-fork.js';
import { withEnv } from '../test/helpers/env.js';
import { git, initRepo, withOrigin } from '../test/helpers/git.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { newIds } from './ids.js';
import { storeContext } from './items.js';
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

test('postCommitPermissionFailureCanRecover: bl-migrate exits 1 and names --finish; --finish runs each afterCommit again', async (t) => {
  const root = backlog();
  let fails = true;
  const steps = [
    ...WRITE_A,
    {
      name: 'outside',
      run: () => {},
      afterCommit: async () => {
        if (fails) throw new Error('operator file write failed');
        console.log('outside: written');
      },
    },
  ];
  const first = await run(t, ['--backlog', root], { steps });
  assert.equal(first.code, 1);
  assert.equal(first.stdout, `committed ${git(root, 'rev-parse', '--short=7', 'HEAD')}: ${MESSAGE}\n`);
  assert.equal(
    first.stderr,
    `not finished: step outside: operator file write failed\nfix the cause, then run bl-migrate --finish --backlog "${root}"\n`,
  );
  fails = false;
  const head = git(root, 'rev-parse', 'HEAD');
  assert.deepEqual(await run(t, ['--finish', '--backlog', root], { steps }), {
    code: 0,
    stdout: 'outside: written\n',
    stderr: '',
  });
  assert.equal(git(root, 'rev-parse', 'HEAD'), head, '--finish makes no commit');
  const both = await run(t, ['--dry-run', '--finish', '--backlog', root], { steps });
  assert.equal(both.code, 2);
  assert.match(both.stderr, /^--dry-run and --finish do not go together\n/);
});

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
    // The graphs step (S-2096) names the old files it deletes and the graph files it writes.
    for (const line of ['D  blockers.json', 'D  priority.yaml', 'A  graphs/dependency.json', 'A  graphs/rank.json']) {
      assert.ok(lines.includes(line), `${line}\n${r.stdout}`);
    }
    assert.ok(
      lines.some((line) => /^backlog\.json forge: dropped, .*\(D-83, D-84\)$/.test(line)),
      r.stdout,
    );
  },
);

test(
  'after a real bl-migrate on a copy of the fork, every word of each item is kept and bl-validate reports nothing',
  { skip: FORK_SKIP },
  () => {
    const { root } = forkCopy();
    finishStarted(root);
    const items = oldItems(root);
    const env = { ...process.env, HOME: mkTempDir('bl-migrate-home-'), XDG_CONFIG_HOME: '' };
    const run = (/** @type {string} */ bin, /** @type {string[]} */ args) =>
      spawnSyncFiles(process.execPath, [fileURLToPath(new URL(`../bin/${bin}`, import.meta.url)), ...args], {
        cwd: root,
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    const head = git(root, 'rev-parse', 'HEAD');
    const r = run('bl-migrate', ['--backlog', root]);
    assert.equal(r.status, 0, r.stderr);
    // One commit holds the whole migration.
    assert.equal(git(root, 'rev-parse', 'HEAD~1'), head);
    // The shop-files step (S-2093): the seed is in, and of the top-level files outside config/,
    // only backlog.yaml, the dictionary's rename, roadmap.md, .gitattributes (the graphs step,
    // S-2096) and the deleted files changed.
    assert.ok(existsSync(join(root, 'config/items/story.yaml')));
    const changed = git(root, 'diff', '--name-status', '-M', 'HEAD~1', 'HEAD')
      .split('\n')
      .filter((line) => !/\t(config|graphs)\//.test(line) && !line.split('\t').at(-1).includes('/'));
    assert.deepEqual(changed.sort(), [
      'A\tbacklog.yaml',
      'D\tallowed-tools.json',
      'D\tbacklog.json',
      'D\tblockers.json',
      'D\tflow.json',
      'D\tpriority.yaml',
      'M\t.gitattributes',
      'M\troadmap.md',
      'R100\tcoding-dictionary.yaml\tdictionary.yaml',
    ]);
    // The graphs step (S-2096): each graph file passes its schema, and .gitattributes names the
    // merge driver of each graph and not today's bl-blockers.
    const ctx = withEnv(env, () => storeContext(root));
    for (const g of graphs(ctx)) {
      assert.deepEqual(checkGraphText(g, readFileSync(join(root, g.path), 'utf8')), [], g.path);
    }
    assert.equal(readFileSync(join(root, '.gitattributes'), 'utf8'), gitattributes(ctx).text);
    assert.doesNotMatch(readFileSync(join(root, '.gitattributes'), 'utf8'), /bl-blockers/);
    assert.ok(git(root, 'diff', '--name-status', 'HEAD~1', 'HEAD').includes('D\tdocs/roost-dictionary.yaml'));
    assert.doesNotMatch(readFileSync(join(root, 'roadmap.md'), 'utf8'), /^---\n/);
    // The items step (S-2094): every file of an item directory that the step does not write is
    // still there with the same content, wherever its directory moved.
    const written = ['index.md', 'state.json', 'attributes.json', 'log.jsonl', 'usage.jsonl'];
    const otherBlobs = (/** @type {string} */ rev) =>
      git(root, 'ls-tree', '-r', rev, '--', 'stories', 'features', 'batches', 'epics', 'components', 'themes', 'tasks')
        .split('\n')
        .map((line) => line.split('\t'))
        .filter(([, path]) => !written.includes(path.split('/').at(-1)) && !/^tasks\/[^/]+\.md$/.test(path))
        .map(([meta]) => meta.split(' ')[2])
        .sort();
    const before = otherBlobs('HEAD~1');
    assert.ok(before.length > 0);
    assert.deepEqual(otherBlobs('HEAD'), before);
    // The sections step (S-2095): every word of each item's old body is in its new index.md, and the
    // check finds a word removed from one item.
    const ids = newIds(items, idPrefixes(ctx));
    const read = (/** @type {string} */ path) => readFileSync(join(root, path), 'utf8');
    const missing = items.flatMap((item) => {
      const words = missingWords(item.body, read(join(ids.item(item).path, 'index.md')));
      return words.length === 0 ? [] : [`${item.id}: ${words.slice(0, 5).join(' ')}`];
    });
    assert.deepEqual(missing, []);
    const [one] = items;
    const doc = read(join(ids.item(one).path, 'index.md'));
    const count = (/** @type {string} */ text, /** @type {string} */ word) =>
      text.split(/\s+/).filter((w) => w === word).length;
    // A word that the new index.md holds as often as the old body: removing one is a missing word.
    const word = /** @type {string} */ (
      one.body.split(/\s+/).find((w) => /\w/.test(w) && count(doc, w) === count(one.body, w))
    );
    const parts = doc.split(/(\s+)/);
    parts.splice(parts.indexOf(word), 1);
    assert.deepEqual(missingWords(one.body, parts.join('')), [word]);
    // bl-validate on the whole backlog reports no fault.
    const validate = run('bl-validate', []);
    assert.equal(validate.stderr, '');
    assert.equal(validate.stdout, '');
  },
);
