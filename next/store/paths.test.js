/**
 * The named backlog paths and their Markdown files of `next/store/paths.js`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { itemStatusLines } from '../test/helpers/config-fixture.js';
import { createItems, engineBacklog } from '../test/helpers/engine-backlog.js';
import { git } from '../test/helpers/git.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { existingItem } from './items.js';
import { committablePaths, markdownFiles, namedPaths, oldItemDirs, parsePorcelainZ } from './paths.js';

/**
 * A committed backlog with a feature and a story, and `docs/` with two
 * committed Markdown files and one other file.
 */
async function backlog() {
  const ctx = engineBacklog();
  const [feature, story] = await createItems(ctx, [
    { type: 'feature', state: { status: 'draft', run: 'idle' } },
    { type: 'story', state: { status: 'draft', run: 'idle' } },
  ]);
  mkdirSync(join(ctx.backlogDir, 'docs/sub'), { recursive: true });
  for (const [path, text] of [
    ['docs/a.md', '# A\n'],
    ['docs/sub/b.md', '# B\n'],
    ['docs/c.txt', 'c\n'],
    ['roadmap.md', '# Road map\n'],
  ])
    writeFileSync(join(ctx.backlogDir, path), text);
  git(ctx.backlogDir, 'add', '.');
  git(ctx.backlogDir, 'commit', '-q', '-m', 'docs');
  return { ctx, feature, story };
}

/** The backlog-relative directory of the item `id`. */
const dirOf = (ctx, id) => namedPaths(ctx, { items: [id] })[0];

test("namedPaths gives each item's directory and each --path, each once", async () => {
  const { ctx, feature, story } = await backlog();
  const featureDir = dirOf(ctx, feature);
  assert.match(featureDir, /^features\/F1-/);
  assert.deepEqual(namedPaths(ctx, { items: [feature, story, feature], paths: ['docs', 'roadmap.md', 'docs'] }), [
    featureDir,
    dirOf(ctx, story),
    'docs',
    'roadmap.md',
  ]);
  assert.deepEqual(namedPaths(ctx, {}), []);
});

test('namedPaths refuses each --path that is not one backlog file or directory outside item data', async () => {
  const { ctx, feature } = await backlog();
  const featureDir = dirOf(ctx, feature);
  git(ctx.backlogDir, 'rm', '-q', 'docs/c.txt');
  const cases = [
    ['', 'is empty'],
    [':(glob)docs', 'is a git pathspec, not a path'],
    ['docs/*.md', 'holds glob characters'],
    ['docs/a?.md', 'holds glob characters'],
    ['docs/[a].md', 'holds glob characters'],
    ['docs\\a.md', 'holds glob characters'],
    [join(ctx.backlogDir, 'docs'), 'is absolute, not relative to the backlog'],
    ['docs/', 'is not a normalized relative path'],
    ['./docs', 'is not a normalized relative path'],
    ['docs//a.md', 'is not a normalized relative path'],
    ['docs/../roadmap.md', 'is not a normalized relative path'],
    ['.git', 'is inside .git/'],
    ['.git/config', 'is inside .git/'],
    ['stories', 'names the item directory stories, or more'],
    ['features', 'names the item directory features, or more'],
    [featureDir, `is inside the directory of ${feature}: name it with --item ${feature}`],
    [`${featureDir}/index.md`, `is inside the directory of ${feature}: name it with --item ${feature}`],
    ['docs/gone.md', 'is neither on disk nor tracked by git'],
  ];
  for (const [p, why] of cases) {
    assert.throws(() => namedPaths(ctx, { paths: [p] }), { message: `--path '${p}' ${why}` }, p);
  }
  // A path that git still tracks in HEAD, though it is gone from the disk and the index, is named.
  assert.deepEqual(namedPaths(ctx, { paths: ['docs/c.txt'] }), ['docs/c.txt']);
  // An --item that names no item is an error.
  assert.throws(() => namedPaths(ctx, { items: ['F-99'] }), { message: /no item F-99/ });
});

test('namedPaths_refuses_deleted_tracked_item_directory', async () => {
  const { ctx, feature, story } = await backlog();
  const featureDir = dirOf(ctx, feature);
  const storyDir = dirOf(ctx, story);
  // The feature's directory is gone from the disk; the story's is renamed. git tracks both old paths.
  rmSync(join(ctx.backlogDir, featureDir), { recursive: true });
  const renamed = storyDir.replace(/-[^/]*$/, '-renamed');
  renameSync(join(ctx.backlogDir, storyDir), join(ctx.backlogDir, renamed));
  for (const [p, id] of [
    [featureDir, feature],
    [`${featureDir}/index.md`, feature],
    [`${featureDir}/state.json`, feature],
    [storyDir, story],
    [`${storyDir}/index.md`, story],
  ]) {
    assert.throws(
      () => namedPaths(ctx, { paths: [p] }),
      { message: `--path '${p}' is inside the directory of ${id}: name it with --item ${id}` },
      p,
    );
  }
  // The renamed directory is the story's live directory.
  assert.throws(() => namedPaths(ctx, { paths: [renamed] }), {
    message: `--path '${renamed}' is inside the directory of ${story}: name it with --item ${story}`,
  });
});

test('namedPaths_accepts_non_item_paths_under_type_dir', async () => {
  const { ctx, feature, story } = await backlog();
  const featureDir = dirOf(ctx, feature);
  const storyDir = dirOf(ctx, story);
  // A directory named for an item of another type is not an item of this one.
  const otherType = `stories/${featureDir.split('/')[1]}`;
  for (const path of [
    'stories/README.md',
    'stories/notes.md',
    'stories/reference/guide.md',
    'stories/Sx-notes/a.md',
    `${otherType}/x.md`,
  ]) {
    mkdirSync(join(ctx.backlogDir, path, '..'), { recursive: true });
    writeFileSync(join(ctx.backlogDir, path), 'x\n');
  }
  // Files and directories of a type's directory whose names do not read as an item are not item data.
  for (const p of [
    'stories/README.md',
    'stories/notes.md',
    'stories/reference',
    'stories/reference/guide.md',
    'stories/Sx-notes/a.md',
    otherType,
  ]) {
    assert.deepEqual(namedPaths(ctx, { paths: [p] }), [p], p);
  }
  // A live, a deleted and a renamed item directory stay refused.
  rmSync(join(ctx.backlogDir, featureDir), { recursive: true });
  const renamed = storyDir.replace(/-[^/]*$/, '-renamed');
  renameSync(join(ctx.backlogDir, storyDir), join(ctx.backlogDir, renamed));
  for (const [p, id] of [
    [renamed, story],
    [`${featureDir}/index.md`, feature],
    [`${storyDir}/index.md`, story],
  ]) {
    assert.throws(
      () => namedPaths(ctx, { paths: [p] }),
      { message: `--path '${p}' is inside the directory of ${id}: name it with --item ${id}` },
      p,
    );
  }
});

test('namedPaths_accepts_item_named_file_under_type_dir', async () => {
  const { ctx, feature, story } = await backlog();
  const featureDir = dirOf(ctx, feature);
  const storyDir = dirOf(ctx, story);
  // Plain files whose names read as an item: untracked, committed, committed and then deleted.
  for (const path of ['stories/S99-notes.md', 'stories/S1-notes.md', 'stories/S98-gone.md']) {
    writeFileSync(join(ctx.backlogDir, path), 'x\n');
  }
  git(ctx.backlogDir, 'add', 'stories/S1-notes.md', 'stories/S98-gone.md');
  git(ctx.backlogDir, 'commit', '-q', '-m', 'notes');
  rmSync(join(ctx.backlogDir, 'stories/S98-gone.md'));
  for (const p of ['stories/S99-notes.md', 'stories/S1-notes.md', 'stories/S98-gone.md']) {
    assert.deepEqual(namedPaths(ctx, { paths: [p] }), [p], p);
  }
  // A live, a deleted and a renamed item directory stay refused.
  rmSync(join(ctx.backlogDir, featureDir), { recursive: true });
  const renamed = storyDir.replace(/-[^/]*$/, '-renamed');
  renameSync(join(ctx.backlogDir, storyDir), join(ctx.backlogDir, renamed));
  for (const [p, id] of [
    [renamed, story],
    [featureDir, feature],
    [storyDir, story],
  ]) {
    assert.throws(
      () => namedPaths(ctx, { paths: [p] }),
      { message: `--path '${p}' is inside the directory of ${id}: name it with --item ${id}` },
      p,
    );
  }
});

test('committablePaths keeps each path that holds a tracked, deleted or untracked file, and drops ignored-only paths', async () => {
  const { ctx } = await backlog();
  writeFileSync(join(ctx.backlogDir, '.gitignore'), '.bl/\nnotes/\n*.local.md\n');
  mkdirSync(join(ctx.backlogDir, '.bl'), { recursive: true });
  mkdirSync(join(ctx.backlogDir, 'notes'), { recursive: true });
  mkdirSync(join(ctx.backlogDir, 'drafts'), { recursive: true });
  for (const path of ['.bl/x.md', 'notes/a.md', 'docs/mine.local.md', 'drafts/new.md'])
    writeFileSync(join(ctx.backlogDir, path), 'x\n');
  git(ctx.backlogDir, 'rm', '-q', 'docs/c.txt');
  rmSync(join(ctx.backlogDir, 'roadmap.md'));
  const cases = [
    ['docs', true], // tracked files, and an ignored one beside them
    ['docs/a.md', true], // a tracked file
    ['docs/c.txt', true], // a deletion staged in the index, tracked in HEAD
    ['roadmap.md', true], // a tracked file deleted from the disk
    ['drafts', true], // an untracked directory
    ['drafts/new.md', true], // an untracked file
    ['.bl', false], // an ignored directory
    ['notes', false], // another ignored directory
    ['docs/mine.local.md', false], // an ignored file
  ];
  for (const [path, kept] of cases) {
    assert.deepEqual(committablePaths(ctx, [path]), kept ? [path] : [], path);
  }
  assert.deepEqual(
    committablePaths(
      ctx,
      cases.map(([path]) => path),
    ),
    cases.filter(([, kept]) => kept).map(([path]) => path),
  );
  assert.deepEqual(committablePaths(ctx, []), []);
});

test('committablePaths and markdownFiles read a listed name literally', async () => {
  // A name read from a listing may hold glob characters: `docs/k[1].md` read as a glob also
  // matches `docs/k1.md`, a tracked file with a change.
  const { ctx } = await backlog();
  writeFileSync(join(ctx.backlogDir, 'docs/k1.md'), '# K\n');
  git(ctx.backlogDir, 'add', 'docs');
  git(ctx.backlogDir, 'commit', '-q', '-m', 'k1');
  writeFileSync(join(ctx.backlogDir, 'docs/k1.md'), '# K, changed\n');
  for (const [name, files] of [
    ['docs/k[1].md is absent', []],
    ['docs/k[1].md is on disk', ['docs/k[1].md']],
  ]) {
    if (files.length > 0) writeFileSync(join(ctx.backlogDir, 'docs/k[1].md'), '# Own\n');
    assert.deepEqual(committablePaths(ctx, ['docs/k[1].md']), files, name);
    for (const changed of [false, true]) {
      assert.deepEqual(markdownFiles(ctx, ['docs/k[1].md'], { changed }), files, `${name}, changed: ${changed}`);
    }
  }
});

test('oldItemDirs reads the directory of a type literally', async () => {
  // A type's `dir` may hold glob characters: `t*` read as a glob also matches the files of `t1`,
  // and `t1/<id>-other/a.md` then reads as an old directory `t*/<id>-other` of the item.
  const ctx = engineBacklog(undefined, undefined, undefined, {
    'config/items/task.yaml': `dir: t*\n${itemStatusLines('task')}`,
  });
  const [task] = await createItems(ctx, [{ type: 'task', state: { status: 'draft', run: 'idle' } }]);
  const item = existingItem(ctx, task);
  const decoy = `t1/${item.path.split('/')[1].replace(/-.*/, '-other')}/a.md`;
  mkdirSync(join(ctx.backlogDir, decoy, '..'), { recursive: true });
  writeFileSync(join(ctx.backlogDir, decoy), 'x\n');
  git(ctx.backlogDir, 'add', '.');
  git(ctx.backlogDir, 'commit', '-q', '-m', 'decoy');
  assert.deepEqual([...oldItemDirs(ctx, item).keys()], []);
});

test('markdownFiles_refuses_symlink_outside_backlog', async () => {
  const { ctx } = await backlog();
  const outside = mkTempDir('paths-outside-');
  writeFileSync(join(outside, 'external.md'), '# External\n');
  mkdirSync(join(outside, 'dir'));
  writeFileSync(join(outside, 'dir/x.md'), '# X\n');
  // Links out of the backlog: to a file, from inside a named directory, a dangling link, and a
  // directory link. A link to a file inside the backlog stays.
  symlinkSync(join(outside, 'external.md'), join(ctx.backlogDir, 'docs/link.md'));
  symlinkSync(join(outside, 'external.md'), join(ctx.backlogDir, 'docs/sub/deep.md'));
  symlinkSync(join(outside, 'gone.md'), join(ctx.backlogDir, 'docs/dangling.md'));
  symlinkSync(join(outside, 'dir'), join(ctx.backlogDir, 'docs/out.md'));
  symlinkSync('a.md', join(ctx.backlogDir, 'docs/same.md'));
  const paths = [['docs'], ['docs/link.md'], ['docs/sub'], ['docs/sub/deep.md'], ['docs/out.md']];
  for (const changed of [false, true]) {
    for (const named of paths) {
      const files = markdownFiles(ctx, named, { changed });
      for (const out of ['docs/link.md', 'docs/sub/deep.md', 'docs/dangling.md', 'docs/out.md']) {
        assert.ok(!files.includes(out), `${out} in ${named} (changed: ${changed})`);
      }
    }
    assert.ok(markdownFiles(ctx, ['docs'], { changed }).includes('docs/same.md'), `changed: ${changed}`);
  }
});

test('markdownFiles gives every tracked or untracked, not ignored .md file under the paths, sorted', async () => {
  const { ctx, feature } = await backlog();
  const featureDir = dirOf(ctx, feature);
  writeFileSync(join(ctx.backlogDir, 'docs/new.md'), '# New\n');
  mkdirSync(join(ctx.backlogDir, '.bl'), { recursive: true });
  writeFileSync(join(ctx.backlogDir, '.bl/ignored.md'), '# Ignored\n');
  writeFileSync(join(ctx.backlogDir, `${featureDir}/notes.md`), '# Notes\n');
  rmSync(join(ctx.backlogDir, 'docs/sub/b.md'));
  assert.deepEqual(markdownFiles(ctx, ['roadmap.md', 'docs', featureDir, '.bl'], { changed: false }), [
    'docs/a.md',
    'docs/new.md',
    `${featureDir}/index.md`,
    `${featureDir}/notes.md`,
    'roadmap.md',
  ]);
  assert.deepEqual(markdownFiles(ctx, [], { changed: false }), []);
});

test('markdownFiles with changed: true gives only the .md files that git status lists and that are on disk', async () => {
  const { ctx, feature } = await backlog();
  const featureDir = dirOf(ctx, feature);
  writeFileSync(join(ctx.backlogDir, 'docs/a.md'), '# A, changed\n');
  writeFileSync(join(ctx.backlogDir, 'docs/sub/new.md'), '# New\n');
  writeFileSync(join(ctx.backlogDir, 'docs/c.txt'), 'c, changed\n');
  writeFileSync(join(ctx.backlogDir, `${featureDir}/index.md`), '# Changed\n');
  rmSync(join(ctx.backlogDir, 'roadmap.md'));
  git(ctx.backlogDir, 'mv', 'docs/sub/b.md', 'docs/sub/moved.md');
  assert.deepEqual(markdownFiles(ctx, ['docs', 'roadmap.md'], { changed: true }), [
    'docs/a.md',
    'docs/sub/moved.md',
    'docs/sub/new.md',
  ]);
  assert.deepEqual(markdownFiles(ctx, [featureDir], { changed: true }), [`${featureDir}/index.md`]);
  assert.deepEqual(markdownFiles(ctx, ['docs/c.txt'], { changed: true }), []);
});

test('parse_porcelain_z_reads_both_status_columns', async () => {
  // A rename or a copy in either column takes its source from the next field.
  for (const code of ['R ', ' R', 'C ', ' C', 'RM', 'CD']) {
    assert.deepEqual(parsePorcelainZ(`${code} new.md\0old.md\0?? x.md\0`), ['new.md', 'old.md', 'x.md'], code);
  }
  for (const code of [' M', 'M ', 'A ', ' D', 'AM', '??', 'UU']) {
    assert.deepEqual(parsePorcelainZ(`${code} a.md\0?? x.md\0`), ['a.md', 'x.md'], code);
  }
  // git gives a rename in the work-tree column for a moved file whose new path is intent-to-add.
  const { ctx } = await backlog();
  const root = ctx.backlogDir;
  git(root, 'mv', 'docs/a.md', 'docs/new.md');
  git(root, 'reset', '-q', '--', 'docs/a.md', 'docs/new.md');
  git(root, 'add', '-N', 'docs/new.md');
  assert.match(git(root, 'status', '--porcelain=v2'), /^2 \.R .* docs\/new\.md\tdocs\/a\.md$/m);
  assert.deepEqual(markdownFiles(ctx, ['docs'], { changed: true }), ['docs/new.md']);
});
