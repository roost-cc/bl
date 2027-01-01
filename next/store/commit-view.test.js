// The commit view: every read of the backlog from the commit that `HEAD` names when the view
// is made, with the backlog lock held only while `git rev-parse` reads it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { itemStatusLines } from '../test/helpers/config-fixture.js';
import { gitChildren, reportChildren, typeDirReads } from '../test/helpers/dir-reads.js';
import { copies, createItems, engineBacklog, setGraph } from '../test/helpers/engine-backlog.js';
import { git } from '../test/helpers/git.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { commitView } from './commit-view.js';
import { graph, listingView, readGraph } from './graphs.js';
import { itemHistory } from './history.js';
import { backlogText, existingItem, itemDir, listItems } from './items.js';
import { recordReader } from './record.js';
import { storeWrite } from './write.js';

const DRAFT = { status: 'draft', run: 'idle' };

/**
 * A copy of its own of a backlog with the stories S-1 and S-2 and the feature F-1, S-1 under F-1,
 * all committed, which the file builds once.
 */
const backlog = copies(async () => {
  const ctx = engineBacklog();
  await createItems(ctx, [
    { type: 'story', state: DRAFT },
    { type: 'story', state: DRAFT },
    { type: 'feature', state: DRAFT },
  ]);
  await setGraph(ctx, 'containment', { 'S-1': { unit: 'F-1' } });
  return ctx;
});

test('a commit view gives the items, the records and the graphs of the commit, whatever the disk holds', async () => {
  const ctx = await backlog();
  const containment = graph(ctx, 'containment');
  const committedGraph = readGraph(ctx, 'containment');
  // None of these changes is committed.
  writeFileSync(
    join(ctx.backlogDir, existingItem(ctx, 'S-1').path, 'state.json'),
    '{ "status": "done", "run": "idle" }\n',
  );
  rmSync(join(ctx.backlogDir, existingItem(ctx, 'S-2').path), { recursive: true });
  mkdirSync(join(ctx.backlogDir, 'stories', 'S9-on-disk'));
  writeFileSync(join(ctx.backlogDir, 'stories', 'S9-on-disk', 'index.md'), '# on disk\n');
  rmSync(join(ctx.backlogDir, containment.path));
  const view = await commitView(ctx);
  assert.equal(view.commit, git(ctx.backlogDir, 'rev-parse', 'HEAD'));
  assert.deepEqual(
    listItems(view)
      .map(({ id }) => id)
      .sort(),
    ['F-1', 'S-1', 'S-2'],
  );
  assert.equal(itemDir(view, 'S-9'), null);
  const s1 = recordReader(view)('S-1');
  assert.equal(s1.status, 'draft');
  assert.equal(s1.unit, 'F-1');
  assert.deepEqual(readGraph(view, 'containment'), committedGraph);
  assert.equal(backlogText(view, 'stories/S9-on-disk/index.md'), null);
  assert.equal(await commitView(view), view);
  assert.equal(await listingView(view), view);
  await assert.rejects(
    storeWrite(view, { message: 'chore: refused' }, (w) => w.state('S-1', DRAFT)),
    { message: 'a store write cannot run on a listing view' },
  );
});

test('a commit view holds the backlog lock only for git rev-parse, reads no dir of a type on disk, and reads the texts of the commit at the first read of a text', async (t) => {
  const ctx = await backlog();
  const children = gitChildren(t, ctx);
  const dirReads = typeDirReads(t, ctx);
  const view = await commitView(ctx);
  assert.equal(listItems(view).length, 3);
  const opened = reportChildren(children());
  assert.deepEqual(opened.locked, [['rev-parse', true]]);
  assert.equal(opened.count['cat-file'] ?? 0, 0, 'no text is read yet');
  const read = recordReader(view);
  for (const id of ['S-1', 'S-2', 'F-1']) read(id);
  const texts = reportChildren(children());
  assert.deepEqual(texts.locked, [], 'no read of a text holds the lock');
  assert.equal(texts.count['cat-file'], 1, 'one batch for the three records');
  assert.deepEqual(dirReads(), []);
});

test('a type directory that is a link out of the backlog on disk, not committed, leaves a commit view and its history as they were, with the commit cache empty and filled', async () => {
  for (const id of ['S-1', 'F-1']) {
    const ctx = await backlog();
    const dir = existingItem(ctx, id).path.split('/')[0];
    renameSync(join(ctx.backlogDir, dir), join(mkTempDir('bl-commit-view-aside-'), dir));
    symlinkSync(mkTempDir('bl-commit-view-outside-'), join(ctx.backlogDir, dir));
    for (const cache of ['empty', 'filled']) {
      const view = await commitView(ctx);
      assert.deepEqual(
        listItems(view)
          .map((item) => item.id)
          .sort(),
        ['F-1', 'S-1', 'S-2'],
        `${dir}, ${cache}`,
      );
      assert.equal(recordReader(view)('S-1').unit, 'F-1', `${dir}, ${cache}`);
      for (let read = 0; read < 2; read += 1) {
        assert.deepEqual(
          itemHistory(view, [existingItem(view, 'S-1')])
            .get('S-1')
            ?.commits.map(({ status }) => status),
          ['draft'],
          `${dir}, ${cache}`,
        );
      }
    }
  }
});

test('a commit view fails as a read on disk does for a committed file where a directory is read, and a committed directory where a file is read', async () => {
  // Each case commits its layout, so the disk and the commit hold the same files.
  const cases = [
    { name: 'a file at the dir of a type', file: 'tasks', read: listItems },
    { name: 'a file above the dir of a type', config: 'sub/tasks', file: 'sub', read: listItems },
    { name: 'a directory at a graph file', path: 'graphs/containment.json' },
    { name: 'a directory at findings.json', path: 'stories/S1-story-1/findings.json' },
    { name: 'a directory at usage.jsonl', path: 'stories/S1-story-1/usage.jsonl' },
  ];
  /** A backlog whose tasks are in `dir`, with one draft story. */
  const layout = async (/** @type {string} */ dir) => {
    const ctx = engineBacklog({}, undefined, undefined, {
      'config/items/task.yaml': `dir: ${dir}\n${itemStatusLines('task')}`,
    });
    await createItems(ctx, [{ type: 'story', state: DRAFT }]);
    return ctx;
  };
  // The cases with no `config` share one build of the tasks in `tasks`, and each takes a copy.
  const tasks = copies(() => layout('tasks'));
  for (const { name, config, file, path, read = (/** @type {any} */ c) => recordReader(c)('S-1') } of cases) {
    const ctx = config === undefined ? await tasks() : await layout(config);
    const at = file ?? `${path}/x`;
    if (path !== undefined) rmSync(join(ctx.backlogDir, path), { force: true });
    mkdirSync(join(ctx.backlogDir, at, '..'), { recursive: true });
    writeFileSync(join(ctx.backlogDir, at), 'x\n');
    git(ctx.backlogDir, 'add', '-A');
    git(ctx.backlogDir, 'commit', '-q', '-m', 'docs: a layout, by hand');
    assert.throws(() => read(ctx), name);
    const message = file === undefined ? `${path} is a directory in commit` : 'is not a directory';
    const view = await commitView(ctx);
    assert.throws(() => read(view), { message: new RegExp(RegExp.escape(message)) }, name);
  }
});

test('a commit view of a listing view reads the graph files of its commit, not the texts that the listing view read', async () => {
  const ctx = await backlog();
  const listing = await listingView(ctx);
  // An item with no unit is its own unit.
  assert.equal(recordReader(listing)('S-2').unit, 'S-2');
  await setGraph(ctx, 'containment', { 'S-1': { unit: 'F-1' }, 'S-2': { unit: 'F-1' } });
  for (const from of [listing, ctx]) {
    const view = await commitView(from);
    assert.equal(view.commit, git(ctx.backlogDir, 'rev-parse', 'HEAD'));
    assert.equal(recordReader(view)('S-2').unit, 'F-1', from === ctx ? 'the context' : 'the listing view');
  }
});

test('itemHistory on a commit view gives the log and the commits of its commit, not of a later one', async () => {
  const ctx = await backlog();
  const view = await commitView(ctx);
  await storeWrite(ctx, { message: 'chore: force' }, (w) => {
    w.state('S-1', { status: 'done', run: 'idle' });
    w.log('S-1', {
      at: '2026-03-01T00:00:00Z',
      event: 'force',
      path: '/status',
      to: 'done',
      status: 'done',
      by: 'operator',
      note: 'n',
    });
  });
  const of = (/** @type {any} */ context) => {
    const { log, commits } = /** @type {{ log: any[], commits: any[] }} */ (
      itemHistory(context, [existingItem(context, 'S-1')]).get('S-1')
    );
    return { events: log.map(({ event }) => event), statuses: commits.map(({ status }) => status) };
  };
  assert.deepEqual(of(view), { events: ['created'], statuses: ['draft'] });
  assert.deepEqual(of(ctx), { events: ['created', 'force'], statuses: ['draft', 'done'] });
});
