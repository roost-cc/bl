import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STARTED, startedItems } from './started.js';

/** An item of `oldItems` with `status`. */
const item = (id, status) => ({ type: 'story', id, path: `stories/${id}/index.md`, frontmatter: {}, body: '', status });

test('startedItems names each item whose status is started, with its status and file', () => {
  assert.deepEqual(startedItems([item('S-1', 'in_progress'), item('S-2', 'draft')]), [
    'S-1 is in_progress (stories/S-1/index.md)',
  ]);
  for (const status of STARTED) {
    assert.equal(startedItems([item('S-1', status)]).length, 1, status);
  }
});

test('startedItems passes every other status, and an item with none', () => {
  const others = ['draft', 'in_refinement', 'refined', 'approved', 'done', 'superseded', null];
  assert.deepEqual(startedItems(others.map((status, i) => item(`S-${i}`, status))), []);
});
