/**
 * The start check of the statuses of each item definition:
 * `itemStatusFaults` gives one fault per case, at the JSON pointer of the
 * value, and none for a definition that is well formed.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { itemStatusFaults } from './item-statuses.js';
import { fixture, itemStatusLines, load } from '../test/helpers/config-fixture.js';
import { assertFaults, faultFacts, shownFaults } from '../test/helpers/faults.js';

const BACKLOG = 'color_scheme: mocha\nlanguage: en\nrepos: {}\nid_prefixes:\n  S: story\n';

/**
 * The faults of `itemStatusFaults` for a backlog whose story type is `story`, as the report shows them.
 * @param {string} story  the text of `config/items/story.yaml`
 */
function faultsOf(story) {
  const dirs = fixture({ 'backlog/backlog.yaml': BACKLOG, 'backlog/config/items/story.yaml': story });
  return shownFaults(itemStatusFaults(load(dirs)), dirs.backlogDir);
}

test('a well-formed item definition, the uTop story, has no fault', () => {
  assert.deepEqual(faultsOf(`dir: stories\n${itemStatusLines('story')}`), []);
});

test('a status in both lists is one fault at its place in the closed list', () => {
  assertFaults(faultsOf('dir: stories\ninitial: draft\nstatuses: { open: [draft, done], closed: [gone, done] }\n'), [
    ['config/items/story.yaml: /statuses/closed/1: status', "'done'"],
  ]);
});

test('an initial that is not an open status is one fault at /initial, closed or unknown', () => {
  for (const initial of ['done', 'gone']) {
    const faults = faultsOf(`dir: stories\ninitial: ${initial}\nstatuses: { open: [draft], closed: [done] }\n`);
    assertFaults(faults, [['config/items/story.yaml: /initial: initial', `'${initial}'`]], initial);
  }
});

test('a property that compares status with a literal that is not a status is one fault per literal, at the property', () => {
  const story = `dir: stories
initial: draft
statuses: { open: [draft, refined], closed: [done] }
properties:
  ready: 'status in ["refined", "approved"] || status == "approved"'
  in_scope: 'status != "done"'
  started: '"working" == status'
`;
  assertFaults(faultsOf(story), [
    ['config/items/story.yaml: /properties/ready: property', "'approved'"],
    ['config/items/story.yaml: /properties/started: property', "'working'"],
  ]);
});

test('an attribute schema that the value checker does not compile is one fault at its schema, at load', () => {
  const story = `dir: stories
${itemStatusLines('story')}attributes:
  - { name: owner, schema: { type: string } }
  - { name: when, schema: { type: string, format: no-such-format } }
  - { name: size, schema: { type: integer, minimum: two } }
`;
  assert.deepEqual(faultFacts(faultsOf(story)), [
    'config/items/story.yaml: /attributes/1/schema: schema',
    'config/items/story.yaml: /attributes/2/schema: schema',
  ]);
});
