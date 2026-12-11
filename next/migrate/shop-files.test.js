import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { parse } from 'yaml';
import { addOperatorEntries } from '../config/operator-file.js';
import { fileOps } from '../test/helpers/migration-ops.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { DELETED, SHOP_FILES, permissionsText, roadmapText } from './shop-files.js';

/** Point the operator directory at a new temporary directory for the test; gives it. */
function operatorHome(t) {
  const xdg = mkTempDir('bl-migrate-xdg-');
  const before = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = xdg;
  t.after(() => {
    if (before === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = before;
  });
  return join(xdg, 'bl');
}

/** A backlog of today's `bl` with the files the step reads, each with its own text. */
function backlog(files = {}) {
  const root = mkTempDir('bl-migrate-shop-files-');
  const all = {
    'backlog.yaml': 'migrated: true\n',
    'TENETS.md': '# Our tenets\n',
    'coding-dictionary.yaml': 'terms: []\n',
    'backlog.json': '{}\n',
    'flow.json': '{}\n',
    'allowed-tools.json': '{}\n',
    'docs/roost-dictionary.yaml': 'terms: []\n',
    'docs/other.md': 'kept\n',
    ...files,
  };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

/**
 * Run the step on `root` with `ctx`, and give the paths it named, what it
 * printed, and `committed`, which runs its after-commit actions and gives what
 * they printed.
 */
function runStep(t, root, ctx = {}) {
  const { ops, paths, after } = fileOps(root);
  const printing = async (/** @type {() => void | Promise<void>} */ run) => {
    const log = t.mock.method(console, 'log', () => {});
    try {
      await run();
    } finally {
      log.mock.restore();
    }
    return log.mock.calls.map((c) => c.arguments.join(' '));
  };
  const log = t.mock.method(console, 'log', () => {});
  try {
    SHOP_FILES.run({ root, backlog: root, dryRun: false, items: [], ops, ...ctx });
  } finally {
    log.mock.restore();
  }
  return {
    paths,
    printed: log.mock.calls.map((c) => c.arguments.join(' ')),
    committed: () =>
      printing(async () => {
        for (const action of after) await action();
      }),
  };
}

test('the step renames the dictionary, adds the seed and deletes the old files; others keep their text', (t) => {
  operatorHome(t);
  const root = backlog();
  const { paths } = runStep(t, root);
  assert.equal(readFileSync(join(root, 'dictionary.yaml'), 'utf8'), 'terms: []\n');
  assert.equal(existsSync(join(root, 'coding-dictionary.yaml')), false);
  assert.equal(readFileSync(join(root, 'backlog.yaml'), 'utf8'), 'migrated: true\n');
  assert.equal(readFileSync(join(root, 'TENETS.md'), 'utf8'), '# Our tenets\n');
  assert.equal(readFileSync(join(root, 'docs/other.md'), 'utf8'), 'kept\n');
  assert.ok(existsSync(join(root, 'config/items/story.yaml')));
  for (const path of DELETED) assert.equal(existsSync(join(root, path)), false, path);
  // The commit takes each path: the rename, every file bl-init copied, the deletions.
  for (const path of [
    'coding-dictionary.yaml',
    'dictionary.yaml',
    'config/items/story.yaml',
    '.gitignore',
    ...DELETED,
  ]) {
    assert.ok(paths.has(path), path);
  }
  for (const path of ['backlog.yaml', 'TENETS.md', 'docs/other.md']) assert.equal(paths.has(path), false, path);
});

test('the road map loses its frontmatter, and each status starts its section', () => {
  const text =
    '---\nentries:\n  - title: Alpha\n    added: 2026-01-01\n    status: planned\n' +
    '  - title: "Beta: two"\n    added: 2026-01-02\n    status: done\n---\n\n# Road map\n\nIntro.\n\n' +
    '## Alpha\n\n_Added 2026-01-01._\n\nAlpha text.\n\n## Beta: two\n\nBeta text.\n';
  assert.equal(
    roadmapText(text),
    '\n# Road map\n\nIntro.\n\n## Alpha\n\nStatus: planned\n\n_Added 2026-01-01._\n\nAlpha text.\n\n' +
      '## Beta: two\n\nStatus: done\n\nBeta text.\n',
  );
  assert.equal(roadmapText('# Road map\n'), '# Road map\n');
  assert.throws(() => roadmapText('---\nentries:\n  - title: Gone\n    status: planned\n---\n# R\n'), /'Gone' has 0/);
});

test('the step writes the road map only when it has frontmatter', (t) => {
  operatorHome(t);
  const root = backlog({ 'roadmap.md': '---\nentries:\n  - title: A\n    status: ready\n---\n## A\n\nx\n' });
  const { paths } = runStep(t, root);
  assert.equal(readFileSync(join(root, 'roadmap.md'), 'utf8'), '## A\n\nStatus: ready\n\nx\n');
  assert.ok(paths.has('roadmap.md'));
  const plain = backlog({ 'roadmap.md': '## A\n\nStatus: ready\n' });
  assert.equal(runStep(t, plain).paths.has('roadmap.md'), false);
});

const LOCAL = JSON.stringify({ extra: ['adb:*', 'WebFetch', 'AskUserQuestion(*)', 'export X=:*'] });

test("the local patterns go into the operator's permissions.yaml after the commit, and a second run refuses", async (t) => {
  const operator = operatorHome(t);
  const root = backlog({ 'allowed-tools.local.json': LOCAL });
  const file = join(operator, 'permissions.yaml');
  const { printed, committed } = runStep(t, root);
  assert.deepEqual(printed, []);
  assert.equal(existsSync(file), false, 'the step itself writes nothing outside the backlog');
  assert.deepEqual(await committed(), [`allowed-tools.local.json: wrote its patterns to ${file}`]);
  assert.deepEqual(parse(readFileSync(file, 'utf8')), {
    allow: { 'adb:*': true, WebFetch: true, 'AskUserQuestion(*)': true, 'export X=:*': true },
  });
  for (const local of [LOCAL, JSON.stringify({ extra: ['tmux:*'] })]) {
    const other = backlog({ 'allowed-tools.local.json': local });
    assert.throws(() => runStep(t, other), new RegExp(`^Error: ${file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} exists`));
    assert.equal(existsSync(join(other, 'dictionary.yaml')), false, 'the refusal comes before any change');
  }
});

test('failedMigrationRestoresOperatorPermissions: a bl allow during the migration keeps its pattern and gets ours', async (t) => {
  const operator = operatorHome(t);
  const { committed } = runStep(t, backlog({ 'allowed-tools.local.json': LOCAL }));
  await addOperatorEntries(operator, 'permissions', 'allow', ['Bash(ls:*)']);
  await committed();
  assert.deepEqual(Object.keys(parse(readFileSync(join(operator, 'permissions.yaml'), 'utf8')).allow).sort(), [
    'AskUserQuestion(*)',
    'Bash(ls:*)',
    'WebFetch',
    'adb:*',
    'export X=:*',
  ]);
});

test('a dry run writes no permissions.yaml, and reads the local file from the backlog, not the clone', (t) => {
  const operator = operatorHome(t);
  const real = backlog({ 'allowed-tools.local.json': LOCAL });
  const clone = backlog();
  const { printed } = runStep(t, clone, { backlog: real, dryRun: true });
  assert.equal(existsSync(join(operator, 'permissions.yaml')), false);
  assert.deepEqual(printed, [
    `allowed-tools.local.json: would write its patterns to ${join(operator, 'permissions.yaml')}`,
  ]);
});

test('a pattern that the permissions schema refuses stops the step before any change', (t) => {
  operatorHome(t);
  const root = backlog({ 'allowed-tools.local.json': JSON.stringify({ extra: [''] }) });
  assert.throws(() => runStep(t, root), /permissions\.yaml/);
  assert.equal(existsSync(join(root, 'dictionary.yaml')), false);
  assert.match(permissionsText([]), /^allow: \{\}\n$/m);
});

test('malformed_local_tool_patterns_are_refused: an extra that is not an array of strings stops the step before any change', (t) => {
  const operator = operatorHome(t);
  for (const text of [
    '{}',
    '{"extra":null}',
    '{"extra":{"0":"WebFetch"}}',
    '{"extra":"WebFetch"}',
    '{"extra":["WebFetch",3]}',
    '{"extra":[null]}',
    '[]',
    'null',
  ]) {
    const root = backlog({ 'allowed-tools.local.json': text });
    assert.throws(
      () => runStep(t, root),
      /^Error: allowed-tools\.local\.json: extra is .*, not an array of patterns/,
      text,
    );
    assert.equal(existsSync(join(root, 'dictionary.yaml')), false, text);
    assert.equal(existsSync(join(operator, 'permissions.yaml')), false, text);
  }
  // A valid array of strings, the empty one included, is read; an absent local file is no patterns.
  assert.deepEqual(parse(permissionsText(['WebFetch', 'adb:*'])), { allow: { WebFetch: true, 'adb:*': true } });
  assert.deepEqual(parse(permissionsText([])), { allow: {} });
  assert.throws(() => permissionsText({ 0: 'WebFetch' }), /extra is \{"0":"WebFetch"\}, not an array/);
  runStep(t, backlog());
  assert.equal(existsSync(join(operator, 'permissions.yaml')), false);
});
