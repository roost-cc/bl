/**
 * definition-changes.test.js — what `bl` does with the items that exist after a change to their
 * type's definition. Each case changes `config/items/story.yaml` of a `roost` backlog in one way,
 * then runs the real programs on the stories that were written before the change.
 *
 * The rules: a read never fails because an item differs from its type's definition, open or
 * closed. A read gives what the item's files hold.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { seedBacklog } from './helpers/seed-backlog.js';

/** The file of the story definition, in the backlog. */
const STORY = 'config/items/story.yaml';

/**
 * The ids of the old stories: an open story in the component C-1, a closed story, and an open story
 * in the feature F-1. Each was written with the category `bug`.
 */
const OPEN = 'S-1';
const CLOSED = 'S-2';
const IN_FEATURE = 'S-3';

/**
 * A `roost` backlog with a component C-1, a feature F-1 and three old stories (`OPEN`, `CLOSED`,
 * `IN_FEATURE`), after `change` edited the story definition. `change` takes the parsed
 * `story.yaml` and changes it in place; the definition is then written back. It gives the
 * backlog, with `run(prog, argv)` from `seedBacklog` and `bl(...argv)`, which runs `bl-next`.
 * @param {(definition: Record<string, any>) => void} change
 */
async function changed(change) {
  const seeded = await seedBacklog('roost');
  const bl = (/** @type {string[]} */ ...argv) => seeded.run('bl-next', argv);
  const ok = async (/** @type {string[]} */ ...argv) => {
    const r = await bl(...argv);
    assert.equal(r.status, 0, `bl ${argv.join(' ')}: ${r.stderr}`);
    return r;
  };
  await ok('new', 'component', '--title', 'A component');
  await ok('new', 'feature', '--title', 'A feature');
  const story = ['new', 'story', '--points', '1', '--category', 'bug'];
  await ok(...story, '--title', 'Open', '--parent', 'C-1');
  await ok(...story, '--title', 'Closed');
  await ok('force', CLOSED, '/status', 'done');
  await ok(...story, '--title', 'In the feature', '--parent', 'F-1');
  const path = join(seeded.backlogDir, STORY);
  const definition = parseYaml(readFileSync(path, 'utf8'));
  change(definition);
  writeFileSync(path, stringifyYaml(definition));
  return { ...seeded, bl };
}

/** The attribute `name` of a parsed item definition. */
const attribute = (/** @type {Record<string, any>} */ definition, /** @type {string} */ name) =>
  definition.attributes.find((/** @type {{ name: string }} */ a) => a.name === name);

/** The changes to the story's attributes, each with the fault that an old story then has. */
const ATTRIBUTE_CHANGES = [
  {
    what: 'a new required attribute',
    fault: 'required at /risk',
    change: (/** @type {Record<string, any>} */ d) => {
      d.attributes.push({ name: 'risk', schema: { enum: ['low', 'high'] }, required: true });
    },
  },
  {
    what: 'a removed attribute',
    fault: 'additionalProperties at /category',
    change: (/** @type {Record<string, any>} */ d) => {
      d.attributes = d.attributes.filter((/** @type {{ name: string }} */ a) => a.name !== 'category');
    },
  },
  {
    what: 'a narrowed attribute schema',
    fault: 'enum at /category',
    change: (/** @type {Record<string, any>} */ d) => {
      attribute(d, 'category').schema = { enum: ['feature', 'chore'] };
    },
  },
];

for (const { what, fault, change } of ATTRIBUTE_CHANGES) {
  test(`after ${what}, bl list --all and bl view read the open and the closed old stories (not "${fault}")`, async () => {
    const { bl } = await changed(change);
    const list = await bl('list', '--all', '--json');
    assert.equal(list.status, 0, list.stderr);
    const listed = list.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).item_id);
    for (const id of [OPEN, CLOSED, IN_FEATURE]) assert.ok(listed.includes(id), `${id} in ${listed}`);
    for (const id of [OPEN, CLOSED]) {
      const view = await bl('view', id, '--json');
      assert.equal(view.status, 0, `${id}: ${view.stderr}`);
      const record = JSON.parse(view.stdout);
      // The record holds what attributes.json holds; attribute_list only what the type declares.
      assert.deepEqual(record.attributes, { points: 1, category: 'bug' }, id);
      const declared = what === 'a removed attribute' ? [] : [{ name: 'category', value: 'bug' }];
      assert.deepEqual(record.attribute_list, [{ name: 'points', value: 1 }, ...declared], id);
    }
  });
}

test('after a renamed section, bl item get gives the old section of an old story; a write to it, or a get of a section that neither has, is an unknown section', async () => {
  const { bl } = await changed((d) => {
    d.sections.find((/** @type {{ name: string }} */ s) => s.name === 'Notes').name = 'Remarks';
  });
  for (const id of [OPEN, CLOSED]) {
    const get = await bl('item', 'get', id, 'Notes', '--json');
    assert.equal(get.status, 0, `${id}: ${get.stderr}`);
    assert.deepEqual(JSON.parse(get.stdout), { item_id: id, section: 'Notes', text: 'None.' }, id);
  }
  const neither = await bl('item', 'get', OPEN, 'Plan');
  assert.notEqual(neither.status, 0);
  assert.match(neither.stderr, /unknown section "Plan"/);
  const set = await bl('item', 'set', OPEN, 'Notes', 'x');
  assert.notEqual(set.status, 0);
  assert.match(set.stderr, /unknown section "Notes"/);
});
