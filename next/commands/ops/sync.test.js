/**
 * The sync op: `bl sync` pulls and pushes the backlog, and `bl sync --commit` formats,
 * checks, commits with trailers and pushes the named items and paths. Alice's backlog has a bare
 * origin, and Bob pushes to it from clones of his own (`withOrigin`).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, cpSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { checkValue } from '../../config/check.js';
import { attachEdge } from '../../store/graphs.js';
import { itemDir, listItems } from '../../store/items.js';
import { pushBacklog } from '../../store/sync.js';
import { storeWrite } from '../../store/write.js';
import { copyBacklog, createItems, withItemDefinition } from '../../test/helpers/engine-backlog.js';
import { withEnv } from '../../test/helpers/env.js';
import { commitFile, git, gitBefore, holdPushes, pushedToOrigin, withOrigin } from '../../test/helpers/git.js';
import { stderrOfAsync } from '../../test/helpers/streams.js';
import { mkTempDir } from '../../test/helpers/tempdir.js';
import { blNextOn, utopBacklog } from '../../test/helpers/utop-backlog.js';
import { dispatch } from '../dispatch.js';
import { OPS } from './index.js';

const KERNEL_LOCK = fileURLToPath(new URL('../../lib/kernel-lock.js', import.meta.url));

/**
 * Alice's committed backlog with the `sync` line, the stage `backlog.format` (a YAML value),
 * `docs/a.md`, `docs/b.md` and `roadmap.md`, the stories of `states`, and a bare origin.
 * @param {{ format?: string, states?: Array<Record<string, unknown>> }} options
 */
async function backlog({ format = 'none', states = [{ status: 'draft', run: 'idle' }] } = {}) {
  const ctx = utopBacklog({
    commands: 'sync: { op: sync, help: sync the backlog }\n',
    backlogYaml: `plugin_registry: { stages: { backlog.format: ${format}, backlog.lint: none } }\n`,
    files: { 'docs/a.md': '# a\n', 'docs/b.md': '# b\n', 'roadmap.md': '# roadmap\n' },
  });
  const ids = await createItems(
    ctx,
    states.map((state) => ({ type: 'story', state })),
  );
  return { ctx, ids, ...withOrigin(ctx.backlogDir) };
}

/** Run `bl-next <argv>` through `dispatch`. */
const run = async (/** @type {any} */ ctx, /** @type {string[]} */ ...argv) =>
  /** @type {any} */ (await dispatch(argv, { ...ctx, ops: OPS }));

const head = (/** @type {string} */ dir, ref = 'HEAD') => git(dir, 'rev-parse', ref);

/** Append `text` to the backlog file `path`. */
const edit = (/** @type {any} */ ctx, /** @type {string} */ path, text = 'more\n') =>
  appendFileSync(join(ctx.backlogDir, path), text);

/** The backlog-relative path of the item `id`'s document. */
const documentOf = (/** @type {any} */ ctx, /** @type {string} */ id) => `${itemDir(ctx, id).path}/index.md`;

/**
 * A pre-push hook in Alice's clone that appends `held` or `free` to a log, by whether a process
 * holds the backlog lock while git pushes, and the log's lines.
 * @param {string} dir
 */
function pushProbe(dir) {
  const probe = mkTempDir('sync-push-probe-');
  const script = join(probe, 'probe.mjs');
  const log = join(probe, 'LOG');
  writeFileSync(log, '');
  writeFileSync(
    script,
    [
      `import { appendFileSync } from 'fs';`,
      `import { holderOf } from ${JSON.stringify(KERNEL_LOCK)};`,
      "appendFileSync(process.argv[2], `${holderOf('.bl/lock/backlog.lock') === null ? 'free' : 'held'}\\n`);",
      '',
    ].join('\n'),
  );
  const hook = join(dir, '.git', 'hooks', 'pre-push');
  writeFileSync(
    hook,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} ${JSON.stringify(log)}\n`,
  );
  chmodSync(hook, 0o755);
  return () => readFileSync(log, 'utf8').split('\n').slice(0, -1);
}

test('bl-next sync in a clone behind origin/main rebases onto it and pushes the main that is ahead', async () => {
  const { ctx, bobPushes } = await backlog();
  bobPushes('docs/bob.md', '# bob\n', 'bob: a doc');
  commitFile(ctx.backlogDir, 'docs/alice.md', '# alice\n', 'alice: a doc');
  const { result } = await run(ctx, 'sync');
  assert.deepEqual(result, { pull: 'pulled', commit: null, paths: [] });
  assert.deepEqual(checkValue(OPS.sync.schema, result), []);
  assert.equal(readFileSync(join(ctx.backlogDir, 'docs/bob.md'), 'utf8'), '# bob\n', "Bob's commit is pulled");
  assert.equal(head(ctx.backlogDir, 'origin/main'), head(ctx.backlogDir), "Alice's commit is pushed");
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%s'), 'alice: a doc');
});

test('bl-next sync with no --commit waits for its push, and prints the warning of a push that origin refuses', async () => {
  const { ctx, origin } = await backlog();
  writeFileSync(join(origin, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const before = head(origin, 'main');
  commitFile(ctx.backlogDir, 'docs/alice.md', '# alice\n', 'alice: a doc');
  const out = await blNextOn(ctx, ['sync']);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stderr, /^warning: backlog commit not pushed \(.*\[remote rejected\].*\); .*push it now: git -C /m);
  assert.equal(head(origin, 'main'), before);
});

test('bl-next sync --commit formats the changed Markdown, commits only the named paths with -m paragraphs, and bl-push pushes with the lock released', async () => {
  const { ctx, ids } = await backlog({ format: `'printf "formatted\\n" >> {{path}}'` });
  const [id] = ids;
  const pushes = pushProbe(ctx.backlogDir);
  edit(ctx, documentOf(ctx, id));
  edit(ctx, 'docs/a.md');
  edit(ctx, 'roadmap.md');
  const before = head(ctx.backlogDir);
  const { result } = await run(ctx, 'sync', '--commit', '-m', 'a', '--message', 'b', '--item', id, '--path', 'docs');
  const item = itemDir(ctx, id).path;
  assert.deepEqual(result, { pull: null, commit: head(ctx.backlogDir), paths: [item, 'docs'] });
  assert.deepEqual(checkValue(OPS.sync.schema, result), []);
  assert.notEqual(result.commit, before);
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%B'), `a\n\nb\n\nBl-Item: ${id}`);
  assert.deepEqual(git(ctx.backlogDir, 'diff', '--name-only', 'HEAD~1', 'HEAD').split('\n'), [
    'docs/a.md',
    documentOf(ctx, id),
  ]);
  assert.equal(git(ctx.backlogDir, 'show', 'HEAD:docs/a.md'), '# a\nmore\nformatted', 'the changed file is formatted');
  assert.equal(git(ctx.backlogDir, 'show', 'HEAD:docs/b.md'), '# b', 'an unchanged file is not formatted');
  assert.equal(git(ctx.backlogDir, 'status', '--porcelain'), 'M roadmap.md', 'a path not named stays uncommitted');
  assert.equal(await pushedToOrigin(ctx.backlogDir), result.commit);
  assert.deepEqual(pushes(), ['free'], 'one push, with the backlog lock free');
});

test('bl-next sync --commit returns before its push ends, and bl-push then pushes the commit', async () => {
  const { ctx, ids, origin } = await backlog();
  const before = head(origin, 'main');
  const hold = holdPushes(origin);
  edit(ctx, documentOf(ctx, ids[0]));
  const { result } = await run(ctx, 'sync', '--commit', '-m', 'm', '--item', ids[0]);
  assert.equal(hold.timedOut(), false, 'sync --commit did not wait for its push');
  assert.equal(result.commit, head(ctx.backlogDir));
  assert.equal(head(origin, 'main'), before, 'the push has not ended');
  hold.release();
  assert.equal(await pushedToOrigin(ctx.backlogDir), result.commit);
});

test('the commit carries Bl-Flow and Bl-Step for each item whose run state is active or waiting at a box', async () => {
  const { ctx, ids } = await backlog({
    states: [
      { status: 'draft', run: 'idle' },
      { status: 'draft', run: 'waiting: review' },
      { status: 'draft', run: 'active: implement', host: 'elsewhere' },
      { status: 'draft', run: 'waiting: review' },
    ],
  });
  for (const id of ids) edit(ctx, documentOf(ctx, id));
  const { result } = await run(
    ctx,
    'sync',
    '--commit',
    '-m',
    'edit',
    ...[...ids].reverse().flatMap((id) => ['--item', id]),
  );
  assert.equal(result.commit, head(ctx.backlogDir));
  assert.deepEqual(git(ctx.backlogDir, 'log', '-1', '--format=%(trailers:only,unfold)').split('\n'), [
    ...ids.map((id) => `Bl-Item: ${id}`),
    'Bl-Flow: story',
    'Bl-Step: review',
    'Bl-Step: implement',
  ]);
});

test('a backlog.format failure, a non-zero exit or a command that is not found, prints a warning and the commit goes on', async () => {
  for (const [format, line] of [
    [
      `'echo it broke >&2; exit 3'`,
      /^warning: backlog\.format failed on docs\/a\.md \(exit 3\): it broke; committing it as it is$/m,
    ],
    [
      `'no-such-formatter-xyz {{path}}'`,
      /^warning: backlog\.format failed on docs\/a\.md \(exit 127\): .*not found.*; committing it as it is$/m,
    ],
  ]) {
    const { ctx, ids } = await backlog({ format });
    edit(ctx, 'docs/a.md');
    const before = head(ctx.backlogDir);
    const out = await blNextOn(ctx, ['sync', '--commit', '-m', 'docs', '--item', ids[0], '--path', 'docs/a.md']);
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stderr, line);
    assert.notEqual(head(ctx.backlogDir), before, 'the commit is made');
    assert.equal(git(ctx.backlogDir, 'show', 'HEAD:docs/a.md'), '# a\nmore');
  }
});

test('an item that fails its checks stops sync --commit with exit 1, one line per finding, and no commit', async () => {
  const { ctx, ids } = await backlog();
  const [id] = ids;
  writeFileSync(join(ctx.backlogDir, itemDir(ctx, id).path, 'state.json'), '{ "status": "draft" }\n');
  writeFileSync(join(ctx.backlogDir, documentOf(ctx, id)), 'no title\n');
  const before = head(ctx.backlogDir);
  const out = await blNextOn(ctx, ['sync', '--commit', '-m', 'broken', '--item', id]);
  assert.equal(out.status, 1);
  const lines = out.stderr.split('\n').slice(0, -1);
  assert.equal(lines[0], 'bl-next: the items break these rules, so nothing was committed:');
  assert.ok(lines.length >= 3, out.stderr);
  for (const l of lines.slice(1)) assert.match(l, new RegExp(`^  ${id} (index\\.md|state\\.json)`));
  assert.equal(head(ctx.backlogDir), before);
  assert.equal(head(ctx.backlogDir, 'origin/main'), before, 'nothing is pushed');
});

test('a hand-edited state.json whose status the item definition does not give stops sync --commit with a status finding', async () => {
  const { ctx, ids } = await backlog();
  const [id] = ids;
  writeFileSync(join(ctx.backlogDir, itemDir(ctx, id).path, 'state.json'), '{ "status": "finished", "run": "idle" }\n');
  const before = head(ctx.backlogDir);
  const out = await blNextOn(ctx, ['sync', '--commit', '-m', 'broken', '--item', id]);
  assert.equal(out.status, 1, out.stderr);
  assert.match(
    out.stderr,
    new RegExp(
      `\\n {2}${id} state\\.json: status at /status: 'finished' is not a status of the item type 'story'$`,
      'm',
    ),
  );
  assert.equal(head(ctx.backlogDir), before, 'nothing is committed');
});

test('sync --commit checks the items of only the log lines its commit adds: an old dangling line passes', async () => {
  const { ctx, ids } = await backlog();
  const [id] = ids;
  const log = `${itemDir(ctx, id).path}/log.jsonl`;
  const entry = (/** @type {string} */ found) =>
    `${JSON.stringify({ at: '2026-12-07T10:00:00Z', event: 'created', by: 'operator', items: { found_by: found } })}\n`;
  // HEAD holds a line that names an item no longer in the backlog.
  commitFile(ctx.backlogDir, log, readFileSync(join(ctx.backlogDir, log), 'utf8') + entry('S-9001'), 'old line');
  edit(ctx, documentOf(ctx, id));
  const { result } = await run(ctx, 'sync', '--commit', '-m', 'old', '--item', id);
  assert.equal(result.commit, head(ctx.backlogDir), 'the old line does not stop the commit');

  edit(ctx, log, entry('S-9002'));
  const before = head(ctx.backlogDir);
  const out = await blNextOn(ctx, ['sync', '--commit', '-m', 'new', '--item', id]);
  assert.equal(out.status, 1, out.stderr);
  assert.match(
    out.stderr,
    new RegExp(`\\n {2}${id} log\\.jsonl line \\d+: no-item at /items/found_by: no item S-9002`),
  );
  assert.doesNotMatch(out.stderr, /S-9001/);
  assert.equal(head(ctx.backlogDir), before, 'nothing is committed');
});

test('sync --commit of a renamed item accepts the old log lines that name a deleted item', async () => {
  for (const [how, move] of [
    [
      'mv',
      (/** @type {string} */ r, /** @type {string} */ from, /** @type {string} */ to) =>
        renameSync(join(r, from), join(r, to)),
    ],
    [
      'git mv',
      (/** @type {string} */ r, /** @type {string} */ from, /** @type {string} */ to) => git(r, 'mv', from, to),
    ],
  ]) {
    const { ctx, ids } = await backlog();
    const [id] = ids;
    const from = itemDir(ctx, id).path;
    const entry = (/** @type {string} */ found) =>
      `${JSON.stringify({ at: '2026-12-07T10:00:00Z', event: 'created', by: 'operator', items: { found_by: found } })}\n`;
    // HEAD holds a line that names an item no longer in the backlog.
    const log = `${from}/log.jsonl`;
    commitFile(ctx.backlogDir, log, readFileSync(join(ctx.backlogDir, log), 'utf8') + entry('S-9001'), 'old line');
    const to = from.replace(/-[^/]*$/, '-renamed');
    move(ctx.backlogDir, from, to);
    const { result } = await run(ctx, 'sync', '--commit', '-m', 'rename', '--item', id);
    assert.equal(result.commit, head(ctx.backlogDir), `${how}: the old line does not stop the commit`);
    // A line that the commit adds is still checked.
    move(ctx.backlogDir, to, from);
    edit(ctx, log, entry('S-9002'));
    await assert.rejects(run(ctx, 'sync', '--commit', '-m', 'back', '--item', id), /no item S-9002/, how);
  }
});

test('-m, --item or --path without --commit, --commit without a message or an item, and a --path inside an item are usage errors', async () => {
  const { ctx, ids } = await backlog();
  const [id] = ids;
  edit(ctx, documentOf(ctx, id));
  const before = head(ctx.backlogDir);
  const error = (/** @type {string} */ text) => ({ status: 2, stdout: '', stderr: `bl-next sync: error: ${text}\n` });
  const withoutCommit = error('-m, --item and --path need --commit');
  assert.deepEqual(await run(ctx, 'sync', '-m', 'x'), withoutCommit);
  assert.deepEqual(await run(ctx, 'sync', '--item', id), withoutCommit);
  assert.deepEqual(await run(ctx, 'sync', '--path', 'docs'), withoutCommit);
  assert.deepEqual(await run(ctx, 'sync', '--commit', '--item', id), error('--commit needs a message: -m <message>'));
  assert.deepEqual(await run(ctx, 'sync', '--commit', '-m', 'x'), error('--commit needs at least one --item'));
  assert.deepEqual(
    await run(ctx, 'sync', '--commit', '-m', 'x', '--item', id, '--path', documentOf(ctx, id)),
    error(`--path '${documentOf(ctx, id)}' is inside the directory of ${id}: name it with --item ${id}`),
  );
  assert.equal(head(ctx.backlogDir), before, 'nothing is committed');
});

test('sync --commit with an item and a path named twice commits each once, with one Bl-Item trailer', async () => {
  const { ctx, ids } = await backlog({ states: [{ status: 'draft', run: 'waiting: review' }] });
  const [id] = ids;
  edit(ctx, documentOf(ctx, id));
  edit(ctx, 'docs/a.md');
  const argv = ['--item', id, '--path', 'docs/a.md', '--item', id, '--path', 'docs/a.md'];
  const { result } = await run(ctx, 'sync', '--commit', '-m', 'twice', ...argv);
  assert.deepEqual(result, { pull: null, commit: head(ctx.backlogDir), paths: [itemDir(ctx, id).path, 'docs/a.md'] });
  assert.deepEqual(git(ctx.backlogDir, 'log', '-1', '--format=%(trailers:only,unfold)').split('\n'), [
    `Bl-Item: ${id}`,
    'Bl-Flow: story',
    'Bl-Step: review',
  ]);
  assert.deepEqual(git(ctx.backlogDir, 'diff', '--name-only', 'HEAD~1', 'HEAD').split('\n'), [
    'docs/a.md',
    documentOf(ctx, id),
  ]);
});

test('sync_path_only_commit_matches_history_trailer_rule', async () => {
  const { ctx, ids } = await backlog({
    states: [
      { status: 'draft', run: 'idle' },
      { status: 'draft', run: 'waiting: review' },
    ],
  });
  edit(ctx, 'docs/a.md');
  const before = head(ctx.backlogDir);
  // A commit of paths alone would name no item: it is a usage error.
  assert.deepEqual(await run(ctx, 'sync', '--commit', '-m', 'docs', '--path', 'docs/a.md'), {
    status: 2,
    stdout: '',
    stderr: 'bl-next sync: error: --commit needs at least one --item\n',
  });
  assert.equal(head(ctx.backlogDir), before);
  // With an item, the commit names it; an item at a box adds its flow and step.
  for (const [id, trailers] of [
    [ids[0], [`Bl-Item: ${ids[0]}`]],
    [ids[1], [`Bl-Item: ${ids[1]}`, 'Bl-Flow: story', 'Bl-Step: review']],
  ]) {
    edit(ctx, 'docs/a.md');
    const { result } = await run(ctx, 'sync', '--commit', '-m', 'docs', '--item', id, '--path', 'docs/a.md');
    assert.equal(result.commit, head(ctx.backlogDir), id);
    assert.deepEqual(git(ctx.backlogDir, 'log', '-1', '--format=%(trailers:only,unfold)').split('\n'), trailers, id);
  }
});

test('sync_commit_ignored_only_path_is_no_change', async () => {
  const { ctx, ids } = await backlog();
  const [id] = ids;
  commitFile(ctx.backlogDir, '.gitignore', '.bl/\nnotes/\n*.local.md\n', 'ignore');
  for (const [path, text] of [
    ['.bl/ignored.md', 'x\n'],
    ['notes/a.md', 'x\n'],
    ['docs/mine.local.md', 'x\n'],
  ]) {
    mkdirSync(dirname(join(ctx.backlogDir, path)), { recursive: true });
    writeFileSync(join(ctx.backlogDir, path), text);
  }
  const ignored = ['.bl', 'notes', 'docs/mine.local.md'];
  for (const path of ignored) {
    const before = head(ctx.backlogDir);
    const { result } = await run(ctx, 'sync', '--commit', '-m', 'ignored', '--item', id, '--path', path);
    assert.deepEqual(result, { pull: null, commit: null, paths: [itemDir(ctx, id).path, path] }, path);
    assert.equal(head(ctx.backlogDir), before, path);
  }
  // Beside a changed item, the ignored paths add nothing to its commit.
  edit(ctx, documentOf(ctx, id));
  const { result } = await run(
    ctx,
    'sync',
    '--commit',
    '-m',
    'item',
    '--item',
    id,
    ...ignored.flatMap((p) => ['--path', p]),
  );
  assert.equal(result.commit, head(ctx.backlogDir));
  assert.deepEqual(git(ctx.backlogDir, 'diff', '--name-only', 'HEAD~1', 'HEAD').split('\n'), [documentOf(ctx, id)]);
});

test('sync_commit_untracked_ignored_file', async () => {
  // HEAD holds the file, `git rm --cached` staged its deletion, git ignores it, and it is still
  // on disk: git commit would read it from the disk again.
  /** [name, the file, its text on disk, the --path values] */
  const CASES = [
    ['a --path directory that holds it', 'docs/secret.md', 'NEW SECRET\n', ['docs']],
    ['the changed file named by --path', 'docs/secret.md', 'NEW SECRET\n', ['docs/secret.md']],
    ['the unchanged file named by --path', 'docs/secret.md', 'old\n', ['docs/secret.md']],
    ['an item directory that holds it', 'usage.jsonl', '', []],
  ];
  for (const [name, file, text, paths] of CASES) {
    const { ctx, ids } = await backlog();
    const [id] = ids;
    const path = file === 'usage.jsonl' ? `${itemDir(ctx, id).path}/${file}` : file;
    commitFile(ctx.backlogDir, path, 'old\n', 'add it');
    git(ctx.backlogDir, 'push', '-q', 'origin', 'HEAD:main');
    git(ctx.backlogDir, 'rm', '-q', '--cached', path);
    appendFileSync(join(ctx.backlogDir, '.git', 'info', 'exclude'), `${path.split('/').at(-1)}\n`);
    writeFileSync(join(ctx.backlogDir, path), text);
    edit(ctx, 'docs/a.md');
    const before = { head: head(ctx.backlogDir), index: git(ctx.backlogDir, 'ls-files', '-s') };
    await assert.rejects(
      run(ctx, 'sync', '--commit', '-m', name, '--item', id, ...paths.flatMap((p) => ['--path', p])),
      {
        message: `backlog commit failed: git ignores ${path} and its deletion is staged, but the commit would take the file on disk again`,
      },
      name,
    );
    assert.deepEqual({ head: head(ctx.backlogDir), index: git(ctx.backlogDir, 'ls-files', '-s') }, before, name);
    assert.equal(head(ctx.backlogDir, 'origin/main'), before.head, name);
  }
});

test('sync_commit_item_with_every_file_ignored_fails', async () => {
  const { ctx, ids } = await backlog();
  const [id] = ids;
  const dir = itemDir(ctx, id).path;
  // Drop the item's commit, here and in origin, and its index entries; then ignore its directory.
  git(ctx.backlogDir, 'reset', '-q', '--soft', 'HEAD~1');
  git(ctx.backlogDir, 'push', '-q', '-f', 'origin', 'HEAD:main');
  git(ctx.backlogDir, 'rm', '-r', '-q', '--cached', dir);
  appendFileSync(join(ctx.backlogDir, '.git', 'info', 'exclude'), `${dir}/\n`);
  const before = head(ctx.backlogDir);
  await assert.rejects(run(ctx, 'sync', '--commit', '-m', 'ignored', '--item', id), {
    message: `git ignores every file of ${id}, so bl cannot commit it`,
  });
  assert.equal(head(ctx.backlogDir), before);
  assert.equal(head(ctx.backlogDir, 'origin/main'), before);
});

test('sync_commit_takes_staged_deletion_and_git_mv', async () => {
  /** [name, the change, the --path values, the files under docs and notes in the commit] */
  const CASES = [
    ['git rm', (/** @type {string} */ r) => git(r, 'rm', '-q', 'docs/a.md'), ['docs/a.md'], ['docs/b.md']],
    [
      'git mv',
      (/** @type {string} */ r) => git(r, 'mv', 'docs/a.md', 'docs/c.md'),
      ['docs/a.md', 'docs/c.md'],
      ['docs/b.md', 'docs/c.md'],
    ],
    ['git rm -r of a directory', (/** @type {string} */ r) => git(r, 'rm', '-q', '-r', 'docs'), ['docs'], []],
    [
      'an ignored directory with a tracked file',
      (/** @type {string} */ r) => {
        commitFile(r, '.gitignore', '.bl/\nnotes/\n', 'ignore notes');
        mkdirSync(join(r, 'notes'));
        writeFileSync(join(r, 'notes/n.md'), 'n\n');
        git(r, 'add', '-f', 'notes/n.md');
        git(r, 'commit', '-q', '-m', 'notes');
        writeFileSync(join(r, 'notes/n.md'), 'n2\n');
      },
      ['notes'],
      ['docs/a.md', 'docs/b.md', 'notes/n.md'],
    ],
  ];
  for (const [name, change, paths, files] of CASES) {
    const { ctx, ids } = await backlog();
    const [id] = ids;
    change(ctx.backlogDir);
    const argv = ['--item', id, ...paths.flatMap((p) => ['--path', p])];
    const { result } = await run(ctx, 'sync', '--commit', '-m', name, ...argv);
    assert.equal(result.commit, head(ctx.backlogDir), name);
    assert.deepEqual(
      git(ctx.backlogDir, 'ls-tree', '-r', '--name-only', 'HEAD', '--', 'docs', 'notes').split('\n').filter(Boolean),
      files,
      name,
    );
    assert.equal(git(ctx.backlogDir, 'status', '--porcelain', '--', 'docs', 'notes'), '', `${name}: nothing is left`);
  }
});

test('sync_commit_renamed_item_leaves_one_directory', async () => {
  for (const [how, move] of [
    [
      'mv',
      (/** @type {string} */ r, /** @type {string} */ from, /** @type {string} */ to) =>
        renameSync(join(r, from), join(r, to)),
    ],
    [
      'git mv',
      (/** @type {string} */ r, /** @type {string} */ from, /** @type {string} */ to) => git(r, 'mv', from, to),
    ],
  ]) {
    const { ctx, ids, origin } = await backlog();
    const [id] = ids;
    const from = itemDir(ctx, id).path;
    const to = from.replace(/-[^/]*$/, '-renamed');
    move(ctx.backlogDir, from, to);
    const { result } = await run(ctx, 'sync', '--commit', '-m', 'rename', '--item', id);
    assert.deepEqual(result, { pull: null, commit: head(ctx.backlogDir), paths: [to, from] }, how);
    await pushedToOrigin(ctx.backlogDir);
    const stories = git(origin, 'ls-tree', '--name-only', 'main', 'stories/').split('\n');
    assert.deepEqual(stories, [to], `${how}: origin holds one directory for ${id}`);
    const clone = join(mkTempDir('sync-clone-'), 'c');
    git(ctx.backlogDir, 'clone', '-q', origin, clone);
    assert.deepEqual(
      listItems({ ...ctx, backlogDir: clone }).map((item) => [item.id, item.path]),
      [[id, to]],
      `${how}: a fresh clone lists the item once`,
    );
  }
  // A file of the old directory that comes back as git add starts would give HEAD two directories.
  const { ctx, ids } = await backlog();
  const from = itemDir(ctx, ids[0]).path;
  renameSync(join(ctx.backlogDir, from), join(ctx.backlogDir, from.replace(/-[^/]*$/, '-renamed')));
  const before = head(ctx.backlogDir);
  const old = join(ctx.backlogDir, from);
  const bin = gitBefore(
    'add',
    `mkdir -p ${JSON.stringify(old)} && printf 'back\\n' > ${JSON.stringify(join(old, 'index.md'))}`,
  );
  await assert.rejects(
    withEnv({ PATH: `${bin}:${process.env.PATH}` }, () =>
      run(ctx, 'sync', '--commit', '-m', 'rename', '--item', ids[0]),
    ),
    { message: new RegExp(`${from}/index.md changed after bl checked it$`), code: 'ECHANGED' },
  );
  assert.equal(head(ctx.backlogDir), before, 'nothing is committed');
});

test('sync_commit_renamed_item_staged_but_uncommitted', async () => {
  // A path that only the index holds, and whose files are gone from the disk, has nothing
  // that git commit can match after the add.
  for (const how of ['an item directory staged, never committed, then moved', 'a --path file staged, then deleted']) {
    const { ctx, ids } = await backlog();
    const [id] = ids;
    const from = itemDir(ctx, id).path;
    const to = from.replace(/-[^/]*$/, '-renamed');
    let paths = [];
    if (how.startsWith('an item')) {
      // Drop the item's commit, here and in origin, and keep its index entries; then move its directory.
      git(ctx.backlogDir, 'reset', '-q', '--soft', 'HEAD~1');
      git(ctx.backlogDir, 'push', '-q', '-f', 'origin', 'HEAD:main');
      renameSync(join(ctx.backlogDir, from), join(ctx.backlogDir, to));
    } else {
      edit(ctx, documentOf(ctx, id));
      writeFileSync(join(ctx.backlogDir, 'docs/new.md'), '# new\n');
      git(ctx.backlogDir, 'add', 'docs/new.md');
      rmSync(join(ctx.backlogDir, 'docs/new.md'));
      paths = ['--path', 'docs/new.md'];
    }
    const { result } = await run(ctx, 'sync', '--commit', '-m', how, '--item', id, ...paths);
    assert.equal(result.commit, head(ctx.backlogDir), how);
    const dir = how.startsWith('an item') ? to : from;
    assert.deepEqual(
      git(ctx.backlogDir, 'ls-tree', '-r', '--name-only', 'HEAD', '--', 'stories', 'docs')
        .split('\n')
        .filter((f) => !f.startsWith(`${dir}/`)),
      ['docs/a.md', 'docs/b.md'],
      `${how}: HEAD holds the item's one directory and no other new file`,
    );
    assert.equal(git(ctx.backlogDir, 'status', '--porcelain', '--', 'stories', 'docs'), '', `${how}: nothing is left`);
  }
});

test('sync_commit_refuses_item_changed_after_check', async () => {
  for (const file of ['state.json', 'index.md', 'attributes.json']) {
    const { ctx, ids } = await backlog();
    const [id] = ids;
    const dir = itemDir(ctx, id).path;
    edit(ctx, documentOf(ctx, id));
    const before = head(ctx.backlogDir);
    // Another writer breaks the file after the check, as git add starts.
    const bin = gitBefore('add', `printf 'broken\\n' > ${JSON.stringify(join(ctx.backlogDir, dir, file))}`);
    await assert.rejects(
      withEnv({ PATH: `${bin}:${process.env.PATH}` }, () => run(ctx, 'sync', '--commit', '-m', 'race', '--item', id)),
      { message: new RegExp(`${dir}/${file} changed after bl checked it$`), code: 'ECHANGED' },
      file,
    );
    assert.equal(head(ctx.backlogDir), before, `${file}: nothing is committed`);
    assert.equal(head(ctx.backlogDir, 'origin/main'), before, `${file}: nothing is pushed`);
  }
});

test('sync_commit_rejects_blank_message_as_usage', async () => {
  const { ctx, ids } = await backlog();
  const [id] = ids;
  edit(ctx, documentOf(ctx, id));
  const before = head(ctx.backlogDir);
  const usage = { status: 2, stdout: '', stderr: 'bl-next sync: error: --commit needs a message: -m <message>\n' };
  for (const messages of [[], ['-m', ''], ['-m', '  '], ['-m', '', '-m', '  '], ['-m', '\n', '--message', ' ']]) {
    assert.deepEqual(await run(ctx, 'sync', '--commit', ...messages, '--item', id), usage, messages.join(' '));
  }
  assert.equal(head(ctx.backlogDir), before, 'nothing is committed');
  // One paragraph that is not blank is a message.
  const { result } = await run(ctx, 'sync', '--commit', '-m', ' ', '--message', 'edit', '--item', id);
  assert.equal(result.commit, head(ctx.backlogDir));
});

test('sync --commit on a detached HEAD commits nothing, keeps the edit and names git status', async () => {
  const { ctx, ids } = await backlog();
  git(ctx.backlogDir, 'checkout', '-q', '--detach');
  const file = join(ctx.backlogDir, documentOf(ctx, ids[0]));
  edit(ctx, documentOf(ctx, ids[0]));
  const text = readFileSync(file, 'utf8');
  const before = head(ctx.backlogDir);
  await assert.rejects(run(ctx, 'sync', '--commit', '-m', 'detached', '--item', ids[0]), (error) => {
    assert.ok(error.message.includes(ctx.backlogDir), error.message);
    assert.match(error.message, /no branch.*git -C \S+ status/);
    return true;
  });
  assert.equal(head(ctx.backlogDir), before);
  assert.equal(readFileSync(file, 'utf8'), text);
});

test('sync_commit_off_main_does_not_claim_a_push', async () => {
  const { ctx, ids } = await backlog();
  git(ctx.backlogDir, 'checkout', '-q', '-b', 'topic');
  edit(ctx, documentOf(ctx, ids[0]));
  const before = head(ctx.backlogDir, 'origin/main');
  const out = await blNextOn(ctx, ['sync', '--commit', '-m', 'off main', '--item', ids[0]]);
  assert.equal(out.status, 0, out.stderr);
  assert.notEqual(head(ctx.backlogDir), before, 'the commit is made');
  // The command does not wait for its push, so its warning is lost; a push names it.
  const pushed = await stderrOfAsync(() => pushBacklog(ctx.backlogDir));
  assert.equal(pushed.value.pushed, false);
  assert.equal(git(ctx.backlogDir, 'ls-remote', 'origin', 'refs/heads/main').split('\t')[0], before);
  const warning = 'warning: backlog commit not pushed: the backlog is on topic, not main';
  assert.ok(
    pushed.chunks
      .join('')
      .split('\n')
      .some((line) => line.startsWith(warning)),
    pushed.chunks.join(''),
  );
});

/** @type {any} */
let unitBacklog;

/**
 * A copy of one committed backlog with the sync line, the feature F-1 and the story S-1 in its unit, both
 * open (`copyBacklog`).
 */
async function withUnit() {
  if (unitBacklog === undefined) {
    unitBacklog = utopBacklog({ commands: 'sync: { op: sync, help: sync the backlog }\n' });
    const open = { status: 'draft', run: 'idle' };
    await createItems(unitBacklog, [
      { type: 'feature', state: open },
      { type: 'story', state: open },
    ]);
    await storeWrite(unitBacklog, { message: 'chore: unit' }, (w) => attachEdge(unitBacklog, w, 'S-1', 'F-1'));
  }
  return copyBacklog(unitBacklog);
}

/** The rule and the item of each finding of a `StoreCheckError`, or of no error. */
const rulesOf = async (/** @type {Promise<unknown>} */ commit) => {
  const error = await commit.then(
    () => null,
    (/** @type {any} */ e) => e,
  );
  return (error?.findings ?? []).map((/** @type {any} */ f) => [f.item, f.rule]);
};

test('sync --commit of a hand edit that closes F-1 while its child S-1 is open commits nothing: closed-parent', async () => {
  const ctx = await withUnit();
  writeFileSync(join(ctx.backlogDir, itemDir(ctx, 'F-1').path, 'state.json'), '{ "status": "done", "run": "idle" }\n');
  const before = head(ctx.backlogDir);
  const rules = await rulesOf(run(ctx, 'sync', '--commit', '-m', 'close', '--item', 'F-1'));
  assert.ok(
    rules.some(([item, rule]) => item === 'F-1' && rule === 'closed-parent'),
    JSON.stringify(rules),
  );
  assert.equal(head(ctx.backlogDir), before, 'nothing is committed');
});

test('sync --commit checks a graph file that it does not name as HEAD holds it, not as the disk holds it', async () => {
  const ctx = await withUnit();
  writeFileSync(join(ctx.backlogDir, 'graphs/containment.json'), '{}\n');
  writeFileSync(join(ctx.backlogDir, itemDir(ctx, 'F-1').path, 'state.json'), '{ "status": "done", "run": "idle" }\n');
  const before = head(ctx.backlogDir);
  const rules = await rulesOf(run(ctx, 'sync', '--commit', '-m', 'close', '--item', 'F-1'));
  assert.ok(
    rules.some(([item, rule]) => item === 'F-1' && rule === 'closed-parent'),
    JSON.stringify(rules),
  );
  assert.equal(head(ctx.backlogDir), before, 'nothing is committed');
});

test('sync --commit reads the status of an item that it does not name as HEAD holds it, also when its directory is gone from the disk', async () => {
  const ctx = await withUnit();
  rmSync(join(ctx.backlogDir, itemDir(ctx, 'S-1').path), { recursive: true });
  writeFileSync(join(ctx.backlogDir, itemDir(ctx, 'F-1').path, 'state.json'), '{ "status": "done", "run": "idle" }\n');
  const before = head(ctx.backlogDir);
  const rules = await rulesOf(run(ctx, 'sync', '--commit', '-m', 'close', '--item', 'F-1'));
  assert.ok(
    rules.some(([item, rule]) => item === 'F-1' && rule === 'closed-parent'),
    JSON.stringify(rules),
  );
  assert.equal(head(ctx.backlogDir), before, 'nothing is committed');
});

test('sync --commit stops, and commits nothing, when git fails to list the item directories that HEAD holds', async () => {
  const ctx = await withUnit();
  edit(ctx, documentOf(ctx, 'S-1'));
  const before = head(ctx.backlogDir);
  const failing = gitBefore('ls-tree', 'if [ "$3" = -d ]; then echo "fatal: injected" >&2; exit 128; fi');
  await withEnv({ PATH: `${failing}:${process.env.PATH}` }, () =>
    assert.rejects(run(ctx, 'sync', '--commit', '-m', 'edit', '--item', 'S-1'), /injected/),
  );
  assert.equal(head(ctx.backlogDir), before, 'nothing is committed');
});

test('sync --commit of a graph entry that names an item only the disk holds, not the commit, commits nothing', async () => {
  const ctx = await withUnit();
  const f1 = itemDir(ctx, 'F-1').path;
  cpSync(join(ctx.backlogDir, f1), join(ctx.backlogDir, dirname(f1), 'F9-copy'), { recursive: true });
  writeFileSync(join(ctx.backlogDir, 'graphs/containment.json'), '{ "S-1": { "unit": "F-9" } }\n');
  const before = head(ctx.backlogDir);
  const commit = run(ctx, 'sync', '--commit', '-m', 'move', '--item', 'S-1', '--path', 'graphs/containment.json');
  assert.deepEqual(await rulesOf(commit), [['S-1', 'no-item']]);
  assert.equal(head(ctx.backlogDir), before, 'nothing is committed');
});

test('sync --commit of a graph file removed by hand checks the empty graph, and refuses a fault that the removal adds', async () => {
  // S-1 must have a parent: a removal of the graph leaves it with none.
  const ctx = withItemDefinition(await withUnit(), 'story', (story) => ({
    ...story,
    parents: story.parents.map((/** @type {any} */ slot) => ({ ...slot, min: 1 })),
  }));
  rmSync(join(ctx.backlogDir, 'graphs/containment.json'));
  const before = head(ctx.backlogDir);
  const commit = run(ctx, 'sync', '--commit', '-m', 'rm', '--item', 'S-1', '--path', 'graphs/containment.json');
  assert.deepEqual(await rulesOf(commit), [['S-1', 'slot-count']]);
  assert.equal(head(ctx.backlogDir), before, 'nothing is committed');
});

test('sync --commit with a --path of a graph file whose hand edit names no item commits nothing: no-item', async () => {
  const ctx = await withUnit();
  writeFileSync(join(ctx.backlogDir, 'graphs/containment.json'), '{ "S-1": { "unit": "F-9" } }\n');
  const before = head(ctx.backlogDir);
  const commit = run(ctx, 'sync', '--commit', '-m', 'move', '--item', 'S-1', '--path', 'graphs/containment.json');
  assert.deepEqual(await rulesOf(commit), [['S-1', 'no-item']]);
  assert.equal(head(ctx.backlogDir), before, 'nothing is committed');
});

test('sync --commit of a hand edit to a graph file that breaks no rule commits it, beside a fault that it does not add', async () => {
  const ctx = await withUnit();
  // A fault that HEAD already holds: S-2 names no item.
  const graph = join(ctx.backlogDir, 'graphs/containment.json');
  writeFileSync(graph, '{ "S-1": { "unit": "F-1" }, "S-2": { "unit": "F-9" } }\n');
  git(ctx.backlogDir, 'commit', '-q', '-am', 'a fault');
  writeFileSync(graph, '{ "S-2": { "unit": "F-9" } }\n');
  const { result } = await run(
    ctx,
    'sync',
    '--commit',
    '-m',
    'detach',
    '--item',
    'S-1',
    '--path',
    'graphs/containment.json',
  );
  assert.equal(result.commit, head(ctx.backlogDir));
  assert.equal(git(ctx.backlogDir, 'show', 'HEAD:graphs/containment.json'), '{ "S-2": { "unit": "F-9" } }');
});

test('sync --commit with nothing changed under the named paths makes no commit and pushes nothing', async () => {
  const { ctx, ids } = await backlog();
  const pushes = pushProbe(ctx.backlogDir);
  const before = head(ctx.backlogDir);
  const { result } = await run(ctx, 'sync', '--commit', '-m', 'x', '--item', ids[0], '--path', 'docs');
  assert.deepEqual(result, { pull: null, commit: null, paths: [itemDir(ctx, ids[0]).path, 'docs'] });
  assert.equal(head(ctx.backlogDir), before);
  assert.deepEqual(pushes(), []);
});
