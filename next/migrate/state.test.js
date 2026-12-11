import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stateOf } from './state.js';

const STORY = {
  initial: 'draft',
  open: ['draft', 'refined', 'in_progress', 'changes_requested'],
  all: ['draft', 'refined', 'in_progress', 'changes_requested', 'done', 'superseded'],
};
const EPIC = { initial: 'open', open: ['open'], all: ['open', 'closed'] };

/** A story with these transitions' `to` and this frontmatter. */
const story = (tos, frontmatter = {}) => ({
  type: 'story',
  id: 'S-1',
  path: 'stories/S1-a/index.md',
  frontmatter: { transitions: tos.map((to) => ({ at: '2026-12-10T00:00:00Z', to, by: 'x' })), ...frontmatter },
  body: '',
  status: tos.at(-1) ?? null,
});

test('an item in in_refinement takes the newest earlier status its type defines', () => {
  assert.deepEqual(stateOf(story(['draft', 'refined', 'in_refinement']), STORY), { status: 'refined', run: 'idle' });
  assert.deepEqual(stateOf(story(['draft', 'in_refinement']), STORY), { status: 'draft', run: 'idle' });
});

test('fixing is changes_requested; a status no transition names is the initial', () => {
  assert.equal(stateOf(story(['draft', 'fixing']), STORY).status, 'changes_requested');
  const epic = { type: 'epic', id: 'E50', path: 'epics/E50-a/index.md', frontmatter: {}, body: '', status: null };
  assert.deepEqual(stateOf(epic, EPIC), { status: 'open', run: 'idle' });
});

test('an item with only status: keeps it', () => {
  const legacy = { ...story([]), frontmatter: { status: 'done' }, status: 'done' };
  assert.equal(stateOf(legacy, STORY).status, 'done');
});

test('review_rounds_max is the peer_rounds threshold of an open item, and a closed item has no counter', () => {
  assert.deepEqual(stateOf(story(['draft', 'refined'], { review_rounds_max: '4' }), STORY), {
    status: 'refined',
    run: 'idle',
    counters: { peer_rounds: { threshold: 4 } },
  });
  assert.deepEqual(stateOf(story(['draft', 'done'], { review_rounds_max: '2' }), STORY), {
    status: 'done',
    run: 'idle',
  });
  assert.throws(() => stateOf(story(['draft'], { review_rounds_max: 'two' }), STORY), /review_rounds_max is 'two'/);
});
