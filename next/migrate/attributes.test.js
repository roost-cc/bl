import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { parse } from 'yaml';
import { attributesOf } from './attributes.js';

/** The seed's item definition of `type`. */
const definition = (type) =>
  parse(readFileSync(new URL(`../seed/roost/config/items/${type}.yaml`, import.meta.url), 'utf8'));

const item = (type, frontmatter) => ({
  type,
  id: 'X',
  path: `${type}/X/index.md`,
  frontmatter,
  body: '',
  status: null,
});

test("a story's points, effort, category and its component's repo", () => {
  const story = definition('story');
  assert.deepEqual(attributesOf(item('story', { points: '3', effort: 'high', type: 'fix' }), 'bl', story), {
    points: 3,
    effort: 'high',
    category: 'bug',
    repos: ['bl'],
  });
  // An empty effort is absent; no type is a feature; no repo, no repos; no points is 0.
  assert.deepEqual(attributesOf(item('story', { points: '1', effort: '' }), null, story), {
    points: 1,
    category: 'feature',
  });
  assert.deepEqual(attributesOf(item('story', { type: 'chore' }), null, story), { points: 0, category: 'chore' });
  for (const [type, category] of Object.entries({ bug: 'bug', refactor: 'chore', docs: 'chore', feature: 'feature' })) {
    assert.equal(attributesOf(item('story', { points: '1', type }), null, story).category, category);
  }
  assert.throws(
    () => attributesOf(item('story', { points: '1', type: 'spike' }), null, story),
    /type 'spike' has no category/,
  );
  assert.throws(
    () => attributesOf(item('story', { points: '1', effort: 'huge' }), null, story),
    /attributes\.json: \/effort/,
  );
});

test("a task's owner; a type with no attributes gets none", () => {
  assert.deepEqual(attributesOf(item('task', { owner: 'operator' }), null, definition('task')), { owner: 'operator' });
  assert.deepEqual(attributesOf(item('feature', { review_rounds_max: '2' }), null, definition('feature')), {});
  assert.deepEqual(attributesOf(item('theme', {}), null, definition('theme')), {});
});
