import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { parse } from 'yaml';
import { git } from '../test/helpers/git.js';
import { FORK_SKIP, forkDir } from '../test/helpers/backlog-fork.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { attributesOf } from './attributes.js';
import { OLD_TYPES, oldItems, wholeNumber } from './old-items.js';
import { stateOf } from './state.js';
import { usageOf } from './usage.js';

/** A directory with `files` (path → text) written in it. */
function tree(files) {
  const root = mkTempDir('bl-old-items-');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const STORY = [
  '---',
  'story_id: S-12',
  'title: "A: story"',
  'points: 3',
  'transitions:',
  '  - at: 2026-12-10T22:25:38Z',
  '    to: draft',
  '    by: new',
  '  - at: 2026-12-11T05:55:59Z',
  '    to: refined',
  '    by: refine',
  '---',
  '',
  '# S-12 · A: story',
  '',
  '## Summary',
  '',
  'Text.',
  '',
].join('\n');

test('oldItems gives each item of each type its type, id, path, frontmatter, body and status', () => {
  const root = tree({
    'stories/S12-a-story/index.md': STORY,
    'features/F3-a-feature/index.md': '---\nfeature_id: F-3\ntitle: F\nstatus: approved\n---\nbody\n',
    'batches/B1-a-batch/index.md': '---\nbatch_id: B-1\ntitle: B\ntransitions:\n  - at: x\n    to: done\n---\n',
    'epics/E50-an-epic/index.md': '---\nepic_id: E50\ntitle: E\ntheme: backlog\n---\n',
    'components/C00-a-component/index.md': '---\ncomponent_id: C00\ntitle: C\nhome: true\n---\n',
    'themes/backlog/index.md': '---\ntheme_id: backlog\ntitle: Backlog\nrepos: [bl, replay]\n---\n',
    'tasks/T7-a-task.md': '---\ntask_id: T-7\ntitle: T\nstatus: draft\n---\n',
  });
  const items = oldItems(root);
  assert.deepEqual(
    items.map(({ type, id, path, status }) => ({ type, id, path, status })),
    [
      { type: 'story', id: 'S-12', path: 'stories/S12-a-story/index.md', status: 'refined' },
      { type: 'feature', id: 'F-3', path: 'features/F3-a-feature/index.md', status: 'approved' },
      { type: 'batch', id: 'B-1', path: 'batches/B1-a-batch/index.md', status: 'done' },
      { type: 'epic', id: 'E50', path: 'epics/E50-an-epic/index.md', status: null },
      { type: 'component', id: 'C00', path: 'components/C00-a-component/index.md', status: null },
      { type: 'theme', id: 'backlog', path: 'themes/backlog/index.md', status: null },
      { type: 'task', id: 'T-7', path: 'tasks/T7-a-task.md', status: 'draft' },
    ],
  );
  const story = items[0];
  // The failsafe schema: every scalar is a string, so the parse changes no value.
  assert.equal(story.frontmatter.points, '3');
  assert.equal(story.frontmatter.title, 'A: story');
  assert.equal(story.frontmatter.transitions[0].at, '2026-12-10T22:25:38Z');
  assert.equal(items[4].frontmatter.home, 'true');
  assert.deepEqual(items[5].frontmatter.repos, ['bl', 'replay']);
  assert.equal(story.body, STORY.slice(STORY.indexOf('---\n', 4) + 4));
});

test('oldItems skips entries that are not items, and a type directory that is missing', () => {
  const root = tree({
    'stories/S1-a/index.md': '---\nstory_id: S-1\ntitle: a\n---\n',
    'stories/S2-no-index/notes.md': 'x\n',
    'stories/README.md': 'x\n',
    'themes/Not-A-Theme/index.md': '---\ntheme_id: x\n---\n',
    'tasks/notes.md': 'x\n',
  });
  assert.deepEqual(
    oldItems(root).map((i) => i.id),
    ['S-1'],
  );
});

test('oldItems throws, naming the file, on an item with no frontmatter, a frontmatter that is not YAML, or no id', () => {
  const rows = [
    { text: '# S-1\n', want: /stories\/S1-a\/index\.md: no frontmatter/ },
    { text: '---\nstory_id: [S-1\n---\n', want: /stories\/S1-a\/index\.md: frontmatter is not YAML/ },
    { text: '---\n- a\n---\n', want: /stories\/S1-a\/index\.md: frontmatter is not a mapping/ },
    { text: '---\ntitle: a\n---\n', want: /stories\/S1-a\/index\.md: no story_id/ },
  ];
  for (const { text, want } of rows) {
    assert.throws(() => oldItems(tree({ 'stories/S1-a/index.md': text })), want);
  }
});

test('oldItems reads every item file of the fork', { skip: FORK_SKIP }, () => {
  const fork = /** @type {string} */ (forkDir());
  const items = oldItems(fork);
  const patterns = {
    story: 'stories/S*/index.md',
    feature: 'features/F*/index.md',
    batch: 'batches/B*/index.md',
    epic: 'epics/E*/index.md',
    component: 'components/C*/index.md',
    theme: 'themes/*/index.md',
    task: 'tasks/T*.md',
  };
  for (const { type } of OLD_TYPES) {
    const files = git(fork, 'ls-files', '--', `:(glob)${patterns[type]}`).split('\n').filter(Boolean);
    assert.ok(files.length > 0, `the fork has ${type} files`);
    assert.deepEqual(
      items.filter((i) => i.type === type).map((i) => i.path),
      files.sort(),
      type,
    );
  }
});

test('wholeNumberRejectsUnsafeInteger: every whole number the migration reads keeps its value or stops it', () => {
  const max = String(Number.MAX_SAFE_INTEGER);
  const above = '9007199254740993';
  assert.equal(wholeNumber(max, 'n'), Number.MAX_SAFE_INTEGER);
  assert.throws(() => wholeNumber(above, 'n'), /^Error: n is 9007199254740993, above 9007199254740991$/);
  const story = (frontmatter) => ({
    type: 'story',
    id: 'S-1',
    path: 'stories/S1-a/index.md',
    frontmatter,
    body: '',
    status: null,
  });
  const statuses = { initial: 'draft', open: ['draft'], all: ['draft'] };
  const definition = parse(readFileSync(new URL('../seed/roost/config/items/story.yaml', import.meta.url), 'utf8'));
  const dated = { tokens_updated: '2026-10-25' };
  // Each reader of a frontmatter number, with the field it names.
  for (const [field, read] of [
    ['tokens_input', (n) => usageOf(story({ ...dated, tokens_input: n }))],
    ['tokens_headless_output', (n) => usageOf(story({ ...dated, tokens_headless_output: n }))],
    [
      'tokens_by_step.implement.cache_read',
      (n) => usageOf(story({ ...dated, tokens_by_step: { implement: { cache_read: n } } })),
    ],
    ['points', (n) => attributesOf(story({ points: n }), null, definition)],
    ['review_rounds_max', (n) => stateOf(story({ review_rounds_max: n }), statuses)],
  ]) {
    assert.doesNotThrow(() => read(max), field);
    assert.throws(() => read(above), new RegExp(`${field.replace(/\./g, '\\.')} is ${above}, above`), field);
  }
});
