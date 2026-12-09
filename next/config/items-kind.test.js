/**
 * The `items` configuration kind and `id_prefixes` (F-137 D9 item 1): the
 * item definitions and the prefix-to-type map through the frozen
 * configuration, and the faults of their schemas, with the statuses of
 * F-191 D1.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'fs';
import { join } from 'path';
import { parse } from 'yaml';
import { SEED_SCHEMA } from '../commands/init.js';
import { checkValue } from './check.js';
import { faultLines, fixture, itemStatusLines, load } from '../test/helpers/config-fixture.js';
import { utopDir, utopText } from '../test/helpers/utop-pattern.js';

const BACKLOG = 'color_scheme: mocha\nlanguage: en\nrepos: {}\nid_prefixes:\n  S: story\n  F: feature\n';

const STORY_STATUSES = itemStatusLines('story');

const STORY = `type: story
dir: stories
${STORY_STATUSES}sections:
  - name: Summary
    purpose: |
      One paragraph: what this story delivers.
    required: true
  - name: Notes
    initial: 'None.'
attributes:
  - name: category
    schema: { enum: [feature, bug, chore] }
    required: true
`;

const FEATURE = `dir: features\n${itemStatusLines('feature')}sections:\n  - name: Goal\n    required: true\n`;

test('the item definitions come through file(items, <name>.yaml), id_prefixes through scope(null)', () => {
  const config = load(
    fixture({
      'backlog/backlog.yaml': BACKLOG,
      'backlog/config/items/story.yaml': STORY,
      'backlog/config/items/feature.yaml': FEATURE,
    }),
  );
  assert.deepEqual(config.file('items', 'story.yaml'), {
    type: 'story',
    dir: 'stories',
    ...parse(STORY_STATUSES),
    sections: [
      { name: 'Summary', purpose: 'One paragraph: what this story delivers.\n', required: true },
      { name: 'Notes', initial: 'None.' },
    ],
    attributes: [{ name: 'category', schema: { enum: ['feature', 'bug', 'chore'] }, required: true }],
  });
  assert.deepEqual(config.file('items', 'feature.yaml'), {
    dir: 'features',
    ...parse(itemStatusLines('feature')),
    sections: [{ name: 'Goal', required: true }],
  });
  assert.equal(config.file('items', 'task.yaml'), undefined);
  assert.deepEqual(config.scope(null).id_prefixes, { S: 'story', F: 'feature' });
});

test('an item definition with no dir is a fault that names its file, /dir and required', () => {
  const dirs = fixture({
    'backlog/backlog.yaml': BACKLOG,
    'backlog/config/items/story.yaml': `type: story\n${STORY_STATUSES}`,
  });
  assert.deepEqual(faultLines(dirs), ["config/items/story.yaml: /dir: required: must have required property 'dir'"]);
});

test('each item definition of the pattern utop loads as it is (F-191 D1)', () => {
  const names = readdirSync(join(utopDir(), 'config', 'items'));
  const text = (/** @type {string} */ name) => utopText(`config/items/${name}`);
  const config = load(
    fixture({
      'backlog/backlog.yaml': BACKLOG,
      ...Object.fromEntries(names.map((name) => [`backlog/config/items/${name}`, text(name)])),
    }),
  );
  for (const name of names) assert.deepEqual(config.file('items', name), parse(text(name)), name);
});

test('an item definition with no initial or no statuses, or statuses without open or closed, is a required fault', () => {
  const cases = [
    ['dir: stories\nstatuses: { open: [draft], closed: [done] }\n', ['/initial']],
    ['dir: stories\ninitial: draft\n', ['/statuses']],
    ['dir: stories\ninitial: draft\nstatuses: { open: [draft] }\n', ['/statuses/closed']],
    ['dir: stories\ninitial: draft\nstatuses: { closed: [done] }\n', ['/statuses/open']],
  ];
  for (const [text, paths] of cases) {
    const dirs = fixture({ 'backlog/backlog.yaml': BACKLOG, 'backlog/config/items/story.yaml': text });
    assert.deepEqual(
      faultLines(dirs).map((line) => line.split(': must')[0]),
      paths.map((path) => `config/items/story.yaml: ${path}: required`),
      text,
    );
  }
});

test('a status list with a repeated name or a reserved name, or a third list, is a fault', () => {
  const dirs = fixture({
    'backlog/backlog.yaml': BACKLOG,
    'backlog/config/items/story.yaml':
      'dir: stories\ninitial: draft\nstatuses: { open: [draft, draft], closed: [_done], held: [x] }\n',
  });
  assert.deepEqual(
    faultLines(dirs).map((line) => line.split(': must')[0]),
    [
      'config/items/story.yaml: /statuses/closed/0: pattern',
      'config/items/story.yaml: /statuses/held: additionalProperties',
      'config/items/story.yaml: /statuses/open: uniqueItems',
    ],
  );
});

test('a closed property, or a property that does not compile to a condition, is a fault', () => {
  const dirs = fixture({
    'backlog/backlog.yaml': BACKLOG,
    'backlog/config/items/story.yaml': `dir: stories
initial: draft
statuses: { open: [draft], closed: [done] }
properties:
  closed: 'status == "done"'
`,
  });
  assert.deepEqual(faultLines(dirs), [
    'config/items/story.yaml: /properties/closed: additionalProperties: must NOT have additional properties',
  ]);
  const notBool = fixture({
    'backlog/backlog.yaml': BACKLOG,
    'backlog/config/items/story.yaml': `dir: stories
initial: draft
statuses: { open: [draft], closed: [done] }
properties:
  ready: 'status'
`,
  });
  const lines = faultLines(notBool);
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.ok(lines[0].startsWith('config/items/story.yaml: /properties/ready: '), lines[0]);
});

test('item_definition_rejects_invalid_dir_paths', () => {
  const bad = [
    '',
    '.',
    '..',
    '../outside',
    'stories/../../outside',
    'stories/..',
    './stories',
    'a/./b',
    '/tmp/outside',
  ];
  const more = ['stories/', 'a//b', 'a\\\\b'];
  for (const dir of [...bad, ...more]) {
    const dirs = fixture({
      'backlog/backlog.yaml': BACKLOG,
      'backlog/config/items/story.yaml': `dir: ${JSON.stringify(dir)}\n${STORY_STATUSES}`,
    });
    assert.deepEqual(
      faultLines(dirs).map((line) => line.split(': must match')[0]),
      ['config/items/story.yaml: /dir: pattern'],
      dir,
    );
  }
  for (const dir of ['stories', 'work/items', '.items', 'a..b']) {
    const dirs = fixture({
      'backlog/backlog.yaml': BACKLOG,
      'backlog/config/items/story.yaml': `dir: ${JSON.stringify(dir)}\n${STORY_STATUSES}`,
    });
    assert.equal(load(dirs).file('items', 'story.yaml').dir, dir);
  }
});

test('seed and item directory paths share one relative path rule', () => {
  const rejected = ['', '.', '..', '../b', 'a/../b', 'a/..', './a', 'a/./b', '/a', 'a/', 'a//b', 'a\\b', '\\a'];
  const accepted = ['a', 'a/b', '.a', 'a..b', 'a/.b/c'];
  for (const [path, ok] of [...rejected.map((p) => [p, false]), ...accepted.map((p) => [p, true])]) {
    const dirs = fixture({
      'backlog/backlog.yaml': BACKLOG,
      'backlog/config/items/story.yaml': `dir: ${JSON.stringify(path)}\n${STORY_STATUSES}`,
    });
    if (ok) assert.equal(load(dirs).file('items', 'story.yaml').dir, path);
    else assert.match(faultLines(dirs).join('\n'), /^config\/items\/story\.yaml: \/dir: pattern: /, `dir ${path}`);
    assert.equal(checkValue(SEED_SCHEMA, { files: [path] }).length === 0, ok, `seed file ${JSON.stringify(path)}`);
  }
});

test('an unknown key in an item, a section or an attribute definition is an additionalProperties fault', () => {
  const dirs = fixture({
    'backlog/backlog.yaml': BACKLOG,
    'backlog/config/items/story.yaml': `dir: stories
${STORY_STATUSES}children: [task]
sections:
  - name: Summary
    purpose: x
    shape: checklist
attributes:
  - name: category
    schema: {}
    default: chore
`,
  });
  const extra = (path) => `config/items/story.yaml: ${path}: additionalProperties: must NOT have additional properties`;
  assert.deepEqual(faultLines(dirs), [extra('/attributes/0/default'), extra('/children'), extra('/sections/0/shape')]);
});

test('parents and child_limits (F-148 D1) load; a slot without min is a fault that names /parents/<n>/min', () => {
  const story = `dir: stories
${STORY_STATUSES}parents:
  - name: component
    types: [component]
    min: 0
    max: 1
  - name: unit
    types: [feature, batch]
    min: 1
    max: 1
`;
  const feature = `dir: features\n${itemStatusLines('feature')}child_limits:\n  - types: [story]\n    max: 12\n`;
  const config = load(
    fixture({
      'backlog/backlog.yaml': BACKLOG,
      'backlog/config/items/story.yaml': story,
      'backlog/config/items/feature.yaml': feature,
    }),
  );
  assert.deepEqual(config.file('items', 'story.yaml').parents, [
    { name: 'component', types: ['component'], min: 0, max: 1 },
    { name: 'unit', types: ['feature', 'batch'], min: 1, max: 1 },
  ]);
  assert.deepEqual(config.file('items', 'feature.yaml').child_limits, [{ types: ['story'], max: 12 }]);
  const dirs = fixture({
    'backlog/backlog.yaml': BACKLOG,
    'backlog/config/items/story.yaml': `dir: stories\n${STORY_STATUSES}parents:\n  - name: unit\n    types: [feature]\n    max: 1\n`,
  });
  assert.deepEqual(faultLines(dirs), [
    "config/items/story.yaml: /parents/0/min: required: must have required property 'min'",
  ]);
});

test('a slot or child limit with a negative count, or a child limit without max, is a fault', () => {
  const dirs = fixture({
    'backlog/backlog.yaml': BACKLOG,
    'backlog/config/items/story.yaml': `dir: stories\n${STORY_STATUSES}parents:\n  - { name: unit, types: [feature], min: -1, max: 1.5 }\n`,
    'backlog/config/items/feature.yaml': `dir: features\n${itemStatusLines('feature')}child_limits:\n  - { types: [story] }\n`,
  });
  assert.deepEqual(
    faultLines(dirs).map((line) => line.split(': must')[0]),
    [
      'config/items/feature.yaml: /child_limits/0/max: required',
      'config/items/story.yaml: /parents/0/max: type',
      'config/items/story.yaml: /parents/0/min: minimum',
    ],
  );
});

test('a section definition with only a name is accepted', () => {
  const dirs = fixture({
    'backlog/backlog.yaml': BACKLOG,
    'backlog/config/items/batch.yaml': `dir: batches\n${itemStatusLines('batch')}sections:\n  - name: Notes\n`,
  });
  assert.deepEqual(load(dirs).file('items', 'batch.yaml').sections, [{ name: 'Notes' }]);
});

test('an id_prefixes value that is not a string is a fault that names backlog.yaml', () => {
  const dirs = fixture({
    'backlog/backlog.yaml': 'color_scheme: mocha\nlanguage: en\nrepos: {}\nid_prefixes:\n  S: story\n  F: [feature]\n',
  });
  assert.deepEqual(faultLines(dirs), ['backlog.yaml: /id_prefixes/F: type: must be string']);
});
