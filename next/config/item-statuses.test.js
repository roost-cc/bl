/**
 * The start check of the statuses of each item definition (F-191 D1):
 * `itemStatusFaults` gives one fault per case, at the JSON pointer of the
 * value, and none for a definition that is well formed.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigurationFaults } from './check.js';
import { itemStatusFaults } from './item-statuses.js';
import { fixture, itemStatusLines, load } from '../test/helpers/config-fixture.js';

const BACKLOG = 'color_scheme: mocha\nlanguage: en\nrepos: {}\nid_prefixes:\n  S: story\n';

/**
 * The fault lines of `itemStatusFaults` for a backlog whose story type is `story`.
 * @param {string} story  the text of `config/items/story.yaml`
 */
function lines(story) {
  const dirs = fixture({ 'backlog/backlog.yaml': BACKLOG, 'backlog/config/items/story.yaml': story });
  const faults = itemStatusFaults(load(dirs));
  return faults.length === 0 ? [] : new ConfigurationFaults(faults, dirs.backlogDir).message.split('\n');
}

test('a well-formed item definition, the uTop story, has no fault', () => {
  assert.deepEqual(lines(`dir: stories\n${itemStatusLines('story')}`), []);
});

test('a status in both lists is one fault at its place in the closed list', () => {
  assert.deepEqual(lines('dir: stories\ninitial: draft\nstatuses: { open: [draft, done], closed: [gone, done] }\n'), [
    "config/items/story.yaml: /statuses/closed/1: status: 'done' is in both the open and the closed list",
  ]);
});

test('an initial that is not an open status is one fault at /initial, closed or unknown', () => {
  for (const initial of ['done', 'gone']) {
    assert.deepEqual(lines(`dir: stories\ninitial: ${initial}\nstatuses: { open: [draft], closed: [done] }\n`), [
      `config/items/story.yaml: /initial: initial: initial '${initial}' is not an open status of the item type 'story'`,
    ]);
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
  assert.deepEqual(lines(story), [
    "config/items/story.yaml: /properties/ready: property: compares status with 'approved' is not a status of the item type 'story'",
    "config/items/story.yaml: /properties/started: property: compares status with 'working' is not a status of the item type 'story'",
  ]);
});

test('an attribute schema that the value checker does not compile is one fault at its schema, at load (F-145 S-1902)', () => {
  const story = `dir: stories
${itemStatusLines('story')}attributes:
  - { name: owner, schema: { type: string } }
  - { name: when, schema: { type: string, format: no-such-format } }
  - { name: size, schema: { type: integer, minimum: two } }
`;
  const found = lines(story);
  assert.equal(found.length, 2, found.join('\n'));
  assert.match(found[0], /^config\/items\/story\.yaml: \/attributes\/1\/schema: schema: .*no-such-format/);
  assert.match(found[1], /^config\/items\/story\.yaml: \/attributes\/2\/schema: schema: .*minimum/);
});
