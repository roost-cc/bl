import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newIds } from './ids.js';

const PREFIXES = { S: 'story', F: 'feature', B: 'batch', T: 'task', E: 'epic', TH: 'theme', C: 'component' };

/** One of today's items, as `old-items.js` gives it. */
const old = (type, id, path, frontmatter = {}) => ({
  type,
  id,
  path,
  frontmatter: { title: 'A title', ...frontmatter },
  body: '',
  status: null,
});

test('a padded id loses its zeros, a theme is numbered by sorted slug, a flat task gets a directory', () => {
  const items = [
    old('story', 'S-01', 'stories/S01-login/index.md'),
    old('component', 'C00', 'components/C00-infrastructure/index.md'),
    old('epic', 'E50', 'epics/E50-sign-up/index.md'),
    old('task', 'T-7', 'tasks/T7-run-the-step.md'),
    old('task', 'T-8', 'tasks/T8.md', { title: 'No slug: yet' }),
    old('theme', 'residence', 'themes/residence/index.md'),
    old('theme', 'accounts', 'themes/accounts/index.md'),
  ];
  const ids = newIds(items, PREFIXES);
  assert.deepEqual(
    items.map((item) => ids.item(item)),
    [
      { id: 'S-1', type: 'story', path: 'stories/S1-login' },
      { id: 'C-0', type: 'component', path: 'components/C0-infrastructure' },
      { id: 'E-50', type: 'epic', path: 'epics/E50-sign-up' },
      { id: 'T-7', type: 'task', path: 'tasks/T7-run-the-step' },
      { id: 'T-8', type: 'task', path: 'tasks/T8-no-slug-yet' },
      { id: 'TH-2', type: 'theme', path: 'themes/TH2-residence' },
      { id: 'TH-1', type: 'theme', path: 'themes/TH1-accounts' },
    ],
  );
  // A reference in any form parseId reads, or a theme's slug.
  assert.equal(ids.of('C00'), 'C-0');
  assert.equal(ids.of('C-0'), 'C-0');
  assert.equal(ids.of('S01'), 'S-1');
  assert.equal(ids.of('E50'), 'E-50');
  assert.equal(ids.of('accounts'), 'TH-1');
  assert.equal(ids.find('S-1, S-2'), null);
  assert.equal(ids.find('S-99'), null);
  assert.throws(() => ids.of('S-99'), /^Error: 'S-99' names no item of the backlog$/);
});

test('two items that get one id, and an id of another type, are errors', () => {
  assert.throws(
    () =>
      newIds([old('story', 'S-01', 'stories/S01-a/index.md'), old('story', 'S-1', 'stories/S1-b/index.md')], PREFIXES),
    /stories\/S01-a\/index\.md and stories\/S1-b\/index\.md both get the id S-1/,
  );
  assert.throws(
    () => newIds([old('story', 'F-1', 'stories/F1-a/index.md')], PREFIXES),
    /stories\/F1-a\/index\.md: F-1 is not an id of a story/,
  );
});
