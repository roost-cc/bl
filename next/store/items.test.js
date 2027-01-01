import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fixture, itemStatusLines, OPEN_CLOSED_LINES, storeContext } from '../test/helpers/config-fixture.js';
import { listingView } from './graphs.js';
import {
  backlogText,
  branchOf,
  changedReads,
  itemDir,
  listItems,
  nextNumber,
  prefixFaults,
  readView,
  statusesOf,
} from './items.js';
import { digest } from './signatures.js';

const BACKLOG =
  'color_scheme: mocha\nlanguage: en\nrepos: {}\nid_prefixes:\n  S: story\n  F: feature\n  T: task\n  TH: theme\n';

/**
 * A backlog with the types story, feature, task and theme, and `files`
 * written under it.
 * @param {Record<string, string>} files  path under the backlog → text
 */
function backlog(files) {
  const dirs = fixture({
    'backlog/backlog.yaml': BACKLOG,
    'backlog/config/items/story.yaml': `dir: stories\n${itemStatusLines('story')}`,
    'backlog/config/items/feature.yaml': `dir: features\n${itemStatusLines('feature')}`,
    'backlog/config/items/task.yaml': `dir: work\n${itemStatusLines('task')}`,
    'backlog/config/items/theme.yaml': `dir: work\n${OPEN_CLOSED_LINES}`,
    ...Object.fromEntries(Object.entries(files).map(([path, text]) => [`backlog/${path}`, text])),
  });
  return storeContext(dirs);
}

const TWO_TYPES = {
  'stories/S2-second/index.md': '# Second\n',
  'stories/S10-tenth/index.md': '# Tenth\n',
  'stories/S3-not-a-directory': '',
  'stories/README.md': '',
  'stories/F4-wrong-type/index.md': '',
  'stories/S-5-dash-form/index.md': '',
  'stories/notes/index.md': '',
  'features/F1-first/index.md': '# First\n',
  'work/T1-a-task/index.md': '',
  'work/TH1-a-theme/index.md': '',
};

test('statusesOf gives initial, open, closed and all, open then closed, from the item definition', () => {
  const ctx = backlog({});
  assert.deepEqual(statusesOf(ctx, 'story'), {
    initial: 'draft',
    open: [
      'draft',
      'refined',
      'in_progress',
      'implemented',
      'ready_for_review',
      'in_review',
      'changes_requested',
      'ready_for_merge',
      'merged',
    ],
    closed: ['done', 'superseded'],
    all: [
      'draft',
      'refined',
      'in_progress',
      'implemented',
      'ready_for_review',
      'in_review',
      'changes_requested',
      'ready_for_merge',
      'merged',
      'done',
      'superseded',
    ],
  });
  // A type with no flow has its statuses too.
  assert.deepEqual(statusesOf(ctx, 'theme'), {
    initial: 'open',
    open: ['open'],
    closed: ['closed'],
    all: ['open', 'closed'],
  });
});

test('prefixFaults names both id_prefixes keys that are equal when case is ignored, once per later key', () => {
  assert.deepEqual(prefixFaults(backlog({}).config), []);
  const ctx = backlog({ 'backlog.yaml': `${BACKLOG}  s: story\n  Th: theme\n` });
  const faults = prefixFaults(ctx.config);
  assert.deepEqual(
    faults.map(({ path, rule, message }) => ({ path, rule, message })),
    [
      {
        path: '/id_prefixes/s',
        rule: 'id_prefixes',
        message: "the prefixes 'S' and 's' are equal when case is ignored",
      },
      {
        path: '/id_prefixes/Th',
        rule: 'id_prefixes',
        message: "the prefixes 'TH' and 'Th' are equal when case is ignored",
      },
    ],
  );
  assert.equal(faults[0].file, join(ctx.backlogDir, 'backlog.yaml'));
});

test('prefixFaults names the first id_prefixes key of each type that has no item definition', () => {
  const ctx = backlog({ 'backlog.yaml': `${BACKLOG}  Z: zebra\n  ZZ: zebra\n` });
  assert.deepEqual(
    prefixFaults(ctx.config).map(({ path, rule, message }) => ({ path, rule, message })),
    [
      {
        path: '/id_prefixes/Z',
        rule: 'id_prefixes',
        message: 'the type zebra has no item definition: config/items/zebra.yaml',
      },
    ],
  );
});

test("itemDir finds an item's directory under its type's dir, in any id form", () => {
  const ctx = backlog(TWO_TYPES);
  for (const text of ['S-10', 's10']) {
    assert.deepEqual(itemDir(ctx, text), {
      id: 'S-10',
      prefix: 'S',
      number: 10,
      type: 'story',
      path: 'stories/S10-tenth',
    });
  }
  assert.equal(itemDir(ctx, 'TH-1')?.path, 'work/TH1-a-theme');
  assert.equal(itemDir(ctx, 'T-1')?.path, 'work/T1-a-task');
  assert.equal(itemDir(ctx, 'S-3'), null);
  assert.equal(itemDir(ctx, 'F-4'), null);
});

test('listItems lists every item of every type, the types in id_prefixes order', () => {
  const ctx = backlog(TWO_TYPES);
  assert.deepEqual(
    listItems(ctx).map((item) => item.path),
    ['stories/S2-second', 'stories/S10-tenth', 'features/F1-first', 'work/T1-a-task', 'work/TH1-a-theme'],
  );
});

test("branchOf is the item's directory name, lowercased", () => {
  const ctx = backlog({ ...TWO_TYPES, 'features/F7-Mixed-Case_Name/index.md': '# Mixed\n' });
  assert.equal(branchOf(/** @type {any} */ (itemDir(ctx, 'S-10'))), 's10-tenth');
  assert.equal(branchOf(/** @type {any} */ (itemDir(ctx, 'TH-1'))), 'th1-a-theme');
  assert.equal(branchOf(/** @type {any} */ (itemDir(ctx, 'F-7'))), 'f7-mixed-case_name');
});

test('nextNumber is one more than the highest number in the dir', () => {
  const ctx = backlog(TWO_TYPES);
  assert.equal(nextNumber(ctx, 'story'), 11);
  assert.equal(nextNumber(ctx, 'feature'), 2);
  assert.equal(nextNumber(ctx, 'theme'), 2);
});

test("a listing view reads each type's dir once, when it is made: a lookup does not see a directory made after it", async () => {
  const ctx = backlog(TWO_TYPES);
  const view = await listingView(ctx);
  assert.equal(await listingView(view), view, 'a listing view of a listing view is that view');
  assert.equal(itemDir(view, 'S-10')?.path, 'stories/S10-tenth');
  // A first lookup on the context that the view was made from: it keeps no read of the directory.
  assert.equal(itemDir(ctx, 'S-11'), null);
  assert.equal(nextNumber(ctx, 'story'), 11);
  mkdirSync(join(ctx.backlogDir, 'stories/S11-eleventh'));
  mkdirSync(join(ctx.backlogDir, 'features/F2-second'));
  // The view read `stories` and `features` before S-11 and F-2 were made.
  assert.equal(itemDir(view, 'S-11'), null);
  assert.equal(nextNumber(view, 'story'), 11);
  assert.deepEqual(
    listItems(view).map((item) => item.id),
    ['S-2', 'S-10', 'F-1', 'T-1', 'TH-1'],
  );
  // The context it was made from still reads the directory at each lookup, and a new view does too.
  assert.equal(itemDir(ctx, 'S-11')?.path, 'stories/S11-eleventh');
  assert.equal(nextNumber(ctx, 'story'), 12);
  assert.equal(itemDir(await listingView(ctx), 'S-11')?.path, 'stories/S11-eleventh');
});

test('an empty or missing dir holds no item, and its next number is 1', () => {
  const ctx = backlog({ 'stories/.keep': '' });
  assert.deepEqual(listItems(ctx), []);
  assert.equal(itemDir(ctx, 'S-1'), null);
  assert.equal(nextNumber(ctx, 'story'), 1);
  assert.equal(nextNumber(ctx, 'feature'), 1);
});

test("a type's dir that is a file is an error that names the type", () => {
  const ctx = backlog({ stories: 'a file\n' });
  const message = 'the dir of type story, stories, is not a directory';
  assert.throws(() => itemDir(ctx, 'S-1'), { message });
  assert.throws(() => listItems(ctx), { message });
  assert.throws(() => nextNumber(ctx, 'story'), { message });
});

test('two directories for one id are an error that names both', () => {
  const ctx = backlog({ 'stories/S7-one/index.md': '', 'stories/S7-two/index.md': '' });
  const both = /two directories for S-7: stories\/S7-(one|two) and stories\/S7-(one|two)/;
  assert.throws(() => itemDir(ctx, 'S-7'), { message: both });
  assert.throws(() => listItems(ctx), { message: both });
  assert.throws(() => nextNumber(ctx, 'story'), { message: both });
});

test('item_directory_stays_inside_the_backlog: a dir or an item file that leaves it through a link is an error', () => {
  const outside = mkdtempSync(join(tmpdir(), 'bl-outside-'));
  mkdirSync(join(outside, 'S3-outside'));
  writeFileSync(join(outside, 'secret.md'), 'secret\n');
  const cases = [
    ['linked', (root) => symlinkSync(outside, join(root, 'linked')), /linked is not inside the backlog/],
    [
      'nested/stories',
      (root) => symlinkSync(outside, join(root, 'nested')),
      /nested\/stories is not inside the backlog/,
    ],
    ['self', (root) => symlinkSync('.', join(root, 'self')), /self is not inside the backlog/],
    ['gone', (root) => symlinkSync(join(outside, 'missing'), join(root, 'gone')), /gone is a link to a missing file/],
  ];
  for (const [dir, link, message] of cases) {
    const dirs = fixture({
      'backlog/backlog.yaml': BACKLOG,
      'backlog/config/items/story.yaml': `dir: ${dir}\n${itemStatusLines('story')}`,
    });
    link(dirs.backlogDir);
    const ctx = storeContext(dirs);
    assert.throws(() => listItems(ctx), { message }, dir);
    assert.throws(() => itemDir(ctx, 'S-3'), { message }, dir);
    assert.throws(() => nextNumber(ctx, 'story'), { message }, dir);
  }
  const ctx = backlog({ 'stories/S1-one/index.md': '# One\n' });
  symlinkSync(join(outside, 'secret.md'), join(ctx.backlogDir, 'stories/S1-one/state.json'));
  symlinkSync(join(outside, 'missing.md'), join(ctx.backlogDir, 'stories/S1-one/log.jsonl'));
  symlinkSync('index.md', join(ctx.backlogDir, 'stories/S1-one/inner.md'));
  assert.throws(() => backlogText(ctx, 'stories/S1-one/state.json'), { message: /state\.json is not inside/ });
  assert.throws(() => backlogText(ctx, 'stories/S1-one/log.jsonl'), { message: /log\.jsonl is a link to a missing/ });
  assert.equal(backlogText(ctx, 'stories/S1-one/inner.md'), '# One\n');
  assert.equal(backlogText(ctx, 'stories/S1-one/attributes.json'), null);
});

test('directories whose numbers are above the safe range are no items, so two of them do not collide', () => {
  const ctx = backlog({
    'stories/S9007199254740992-a/index.md': '',
    'stories/S9007199254740993-b/index.md': '',
    'stories/S5-five/index.md': '',
  });
  assert.deepEqual(
    listItems(ctx).map((item) => item.id),
    ['S-5'],
  );
  assert.equal(nextNumber(ctx, 'story'), 6);
  assert.throws(() => itemDir(ctx, 'S-9007199254740993'), { message: /has a number above/ });
});

test('an id with no known prefix is an error that names it', () => {
  assert.throws(() => itemDir(backlog({}), 'X-1'), { message: /"X-1"/ });
});

test('a read view notes the first read of each file: its size and hash, or null when absent; a commit view notes nothing', () => {
  const ctx = backlog({ 'notes.md': 'é\n' });
  const view = readView(ctx);
  assert.equal(backlogText(view, 'notes.md'), 'é\n');
  assert.equal(backlogText(view, 'gone.md'), null);
  const noted = new Map(view.reads);
  // A second read of a file that changed keeps the first note.
  writeFileSync(join(ctx.backlogDir, 'notes.md'), 'other\n');
  assert.equal(backlogText(view, 'notes.md'), 'other\n');
  assert.deepEqual(view.reads, noted);
  assert.deepEqual(noted.get('notes.md'), { size: 3, hash: digest('é\n') });
  assert.equal(noted.get('gone.md'), null);
  const committed = readView({ ...ctx, committed: () => 'committed\n' });
  assert.equal(backlogText(committed, 'notes.md'), 'committed\n');
  assert.equal(committed.reads?.size, 0);
});

test('changedReads gives each noted file that appeared, went away, or has another size or hash', () => {
  const ctx = backlog({ 'same.md': 'same\n', 'gone.md': 'x\n', 'size.md': 'x\n', 'hash.md': 'x\n' });
  const view = readView(ctx);
  for (const path of ['same.md', 'gone.md', 'size.md', 'hash.md', 'new.md']) backlogText(view, path);
  rmSync(join(ctx.backlogDir, 'gone.md'));
  writeFileSync(join(ctx.backlogDir, 'new.md'), 'new\n');
  writeFileSync(join(ctx.backlogDir, 'hash.md'), 'y\n');
  // A file of another size is changed with no read of it, so an unreadable one is changed too.
  writeFileSync(join(ctx.backlogDir, 'size.md'), 'longer\n');
  chmodSync(join(ctx.backlogDir, 'size.md'), 0);
  assert.deepEqual(changedReads(view).sort(), ['gone.md', 'hash.md', 'new.md', 'size.md']);
  assert.deepEqual(changedReads(ctx), []);
});
