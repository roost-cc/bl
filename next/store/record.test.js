// The record builder: the record of each item of a fixture backlog, checked against
// record.schema.json with checkValue.
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { join } from 'path';
import { test } from 'node:test';
import { checkValue } from '../config/check.js';
import RECORD_SCHEMA from '../config/schemas/record.schema.json' with { type: 'json' };
import { fixture, itemStatusLines, OPEN_CLOSED_LINES, storeContext } from '../test/helpers/config-fixture.js';
import { signatureEntry } from '../test/helpers/signatures.js';
import { changePath, itemRepos, record, recordReader } from './record.js';
import { digest, signedText } from './signatures.js';
import USAGE_ENTRY_SCHEMA from './schemas/usage-entry.schema.json' with { type: 'json' };

const IDLE = '{ "status": "draft", "run": "idle" }\n';

/** The backlog's files: a feature in an epic, a story in the feature, a loose ranked story, an epic. */
const FILES = {
  'backlog.yaml': [
    'color_scheme: mocha',
    'language: en',
    'repos: {}',
    'id_prefixes: { F: feature, S: story, E: epic }',
    'work_types: [feature, story]',
    'graphs:',
    '  - { name: containment, engine: containment, nodes: [story, feature, epic] }',
    '  - { name: rank, engine: rank, nodes: [feature, story] }',
    '',
  ].join('\n'),
  'config/items/feature.yaml': `dir: features\n${itemStatusLines('feature')}parents:\n  - { name: epics, types: [epic], min: 0, max: 2 }\n`,
  'config/items/story.yaml': [
    'dir: stories',
    itemStatusLines('story').trimEnd(),
    'parents:',
    '  - { name: unit, types: [feature], min: 0, max: 1 }',
    'attributes:',
    '  - { name: points, schema: { type: integer } }',
    '  - { name: owner, schema: { type: string } }',
    '  - { name: category, schema: { type: string } }',
    '',
  ].join('\n'),
  'config/items/epic.yaml': `dir: epics\n${OPEN_CLOSED_LINES}`,
  'graphs/containment.json': '{ "F-1": { "epics": ["E-1"] }, "S-1": { "unit": "F-1" } }\n',
  'graphs/rank.json': '["F-1", "S-2"]\n',
  'features/F1-a-feature/index.md': '# A feature\n\n## Summary\n\nThe feature.\n',
  'features/F1-a-feature/state.json': IDLE,
  'features/F1-a-feature/attributes.json': '{}\n',
  'features/F1-a-feature/change.md': '# Change\n\nThe change of F-1.\n',
  'stories/S1-in-the-feature/index.md':
    '# In the feature\n\n## Summary\n\nA story.\n\n## Acceptance Criteria\n\n- [x] one\n- [ ] two **bold**\n',
  'stories/S1-in-the-feature/state.json': JSON.stringify({
    status: 'in_progress',
    run: 'active: implement',
    counters: { rounds: { value: 2 }, retries: { threshold: 3 } },
  }),
  'stories/S1-in-the-feature/attributes.json': '{ "owner": "ann", "points": 3 }\n',
  'stories/S1-in-the-feature/change.md': 'not the work unit, so not read\n',
  'stories/S2-loose/index.md': '# Loose\n',
  'stories/S2-loose/state.json': IDLE,
  'stories/S2-loose/attributes.json': '{}\n',
  'epics/E1-an-epic/index.md': '# An epic\n',
  'epics/E1-an-epic/state.json': IDLE,
  'epics/E1-an-epic/attributes.json': '{}\n',
};

/** A store context on the fixture backlog with `files` over `FILES`. */
function context(files = {}) {
  const all = { ...FILES, ...files };
  const dirs = fixture(Object.fromEntries(Object.entries(all).map(([path, text]) => [`backlog/${path}`, text])));
  return storeContext(dirs);
}

/** The fields of a record, in the order that `recordReader` gives them. */
const FIELDS = [
  'item_id',
  'type',
  'title',
  'id_prefix',
  'id_number',
  'status',
  'run',
  'counters',
  'attributes',
  'attribute_list',
  'sections',
  'body',
  'checkboxes',
  'signatures',
  'path',
  'dir',
  'parents',
  'work_parent',
  'ancestors',
  'unit',
  'change',
  'change_path',
  'findings',
  'rank',
  'usage',
];

test('the record of each item passes record.schema.json and holds every field of a record', () => {
  const ctx = context();
  const read = recordReader(ctx);
  for (const id of ['F-1', 'S-1', 'S-2', 'E-1']) {
    const r = read(id);
    assert.deepEqual(checkValue(RECORD_SCHEMA, r), [], id);
    assert.deepEqual(Object.keys(r).sort(), [...FIELDS].sort(), id);
  }
});

test("a story in a feature: its unit is the feature, it has no rank, and change is the feature's change.md", () => {
  const ctx = context();
  const dir = join(ctx.backlogDir, 'stories/S1-in-the-feature');
  assert.deepEqual(record(ctx, 's1'), {
    item_id: 'S-1',
    type: 'story',
    title: 'In the feature',
    id_prefix: 'S',
    id_number: 1,
    status: 'in_progress',
    run: 'active: implement',
    counters: { rounds: { value: 2 }, retries: { value: 0, threshold: 3 } },
    attributes: { owner: 'ann', points: 3 },
    attribute_list: [
      { name: 'points', value: 3 },
      { name: 'owner', value: 'ann' },
    ],
    sections: { Summary: 'A story.', 'Acceptance Criteria': '- [x] one\n- [ ] two **bold**' },
    body: FILES['stories/S1-in-the-feature/index.md'],
    checkboxes: {
      Summary: [],
      'Acceptance Criteria': [
        { checked: true, text: 'one' },
        { checked: false, text: 'two **bold**' },
      ],
    },
    signatures: [],
    path: join(dir, 'index.md'),
    dir,
    parents: { unit: 'F-1' },
    work_parent: 'F-1',
    ancestors: { feature: 'F-1', epic: 'E-1' },
    unit: 'F-1',
    change: '# Change\n\nThe change of F-1.\n',
    change_path: join(ctx.backlogDir, 'features/F1-a-feature/change.md'),
    findings: [],
    rank: null,
    usage: null,
  });
});

test('checkboxes has a key for every section that the type defines, an empty list for one that the document lacks; sections holds only the sections of the document', () => {
  const ctx = context({
    'config/items/story.yaml': `${FILES['config/items/story.yaml']}sections:\n  - { name: Summary }\n  - { name: Acceptance Criteria }\n  - { name: Deferred }\n`,
    'stories/S1-in-the-feature/index.md': `${FILES['stories/S1-in-the-feature/index.md']}\n## Extra\n\n- [ ] three\n`,
  });
  const read = recordReader(ctx);
  const r = read('S-1');
  assert.deepEqual(r.checkboxes, {
    Summary: [],
    'Acceptance Criteria': [
      { checked: true, text: 'one' },
      { checked: false, text: 'two **bold**' },
    ],
    // Defined, and not in the document.
    Deferred: [],
    // In the document, and not defined.
    Extra: [{ checked: false, text: 'three' }],
  });
  assert.deepEqual(Object.keys(r.sections), ['Summary', 'Acceptance Criteria', 'Extra']);
  assert.deepEqual(checkValue(RECORD_SCHEMA, r), []);
  // A document with no section: every defined section, each with no checkbox.
  assert.deepEqual(read('S-2').checkboxes, { Summary: [], 'Acceptance Criteria': [], Deferred: [] });
  assert.deepEqual(read('S-2').sections, {});
  // A type that defines no section: no key.
  assert.deepEqual(read('E-1').checkboxes, {});
});

test('a feature is its own work unit, with its place in the rank chain, a list slot in parents, and its epic in ancestors', () => {
  const r = record(context(), 'F-1');
  const { parents, work_parent, ancestors, unit, rank, change, counters } = r;
  assert.deepEqual(
    { parents, work_parent, ancestors, unit, rank, change, counters },
    {
      parents: { epics: ['E-1'] },
      work_parent: null,
      ancestors: { epic: 'E-1' },
      unit: 'F-1',
      rank: 1,
      change: '# Change\n\nThe change of F-1.\n',
      counters: {},
    },
  );
});

test('a loose ranked story is its own work unit, with its place as rank and no change.md', () => {
  const r = record(context(), 'S-2');
  assert.deepEqual(
    { parents: r.parents, unit: r.unit, rank: r.rank, change: r.change, attribute_list: r.attribute_list },
    { parents: {}, unit: 'S-2', rank: 2, change: '', attribute_list: [] },
  );
});

test('attributes holds what attributes.json holds, also an undeclared attribute and a value outside its schema; attribute_list holds only the declared ones', () => {
  const ctx = context({ 'stories/S1-in-the-feature/attributes.json': '{ "points": "many", "risk": "high" }\n' });
  const r = record(ctx, 'S-1');
  assert.deepEqual(r.attributes, { points: 'many', risk: 'high' });
  assert.deepEqual(r.attribute_list, [{ name: 'points', value: 'many' }]);
});

test("changePath names the file that the record's change is read from, for the unit of a feature and of its story", () => {
  const ctx = context();
  for (const id of ['F-1', 'S-1']) {
    const { unit, change, change_path: path } = record(ctx, id);
    assert.equal(changePath(ctx, unit), 'features/F1-a-feature/change.md', id);
    assert.equal(readFileSync(join(ctx.backlogDir, changePath(ctx, unit)), 'utf8'), change, id);
    assert.equal(path, join(ctx.backlogDir, changePath(ctx, unit)), id);
  }
  assert.equal(changePath(ctx, 'S-2'), 'stories/S2-loose/change.md');
});

test('an epic is of no work type: its unit is null, its rank null and its change empty', () => {
  const r = record(context(), 'E-1');
  assert.deepEqual(
    { unit: r.unit, rank: r.rank, change: r.change, change_path: r.change_path },
    { unit: null, rank: null, change: '', change_path: null },
  );
});

test("change_path is the work unit's change.md also when the file is not there, and null when the work unit has no directory", () => {
  const ctx = context({
    'graphs/containment.json': '{ "S-3": { "unit": "F-9" } }\n',
    'stories/S3-lost/index.md': '# Lost\n',
    'stories/S3-lost/state.json': IDLE,
    'stories/S3-lost/attributes.json': '{}\n',
  });
  const read = recordReader(ctx);
  const s2 = read('S-2');
  assert.deepEqual(
    { change: s2.change, change_path: s2.change_path },
    { change: '', change_path: join(ctx.backlogDir, 'stories/S2-loose/change.md') },
  );
  const s3 = read('S-3');
  assert.deepEqual(
    { unit: s3.unit, change: s3.change, change_path: s3.change_path },
    { unit: 'F-9', change: '', change_path: null },
  );
});

test('with empty graphs, each item of a work type has no parents, is its own work unit and has no rank', () => {
  const ctx = context({ 'graphs/containment.json': '{}\n', 'graphs/rank.json': '[]\n' });
  assert.deepEqual(
    ['F-1', 'S-1'].map((id) => {
      const { parents, unit, rank, change } = record(ctx, id);
      return { parents, unit, rank, change };
    }),
    [
      { parents: {}, unit: 'F-1', rank: null, change: '# Change\n\nThe change of F-1.\n' },
      { parents: {}, unit: 'S-1', rank: null, change: 'not the work unit, so not read\n' },
    ],
  );
});

/** A finding of `findings.json` with id `id`. */
const finding = (id) => ({ id, round: 1, category: 'Must fix', text: `finding ${id}`, file: 'a.js', state: 'open' });

test("the record of a story in a feature gives the feature's findings.json; no unit, or no file, gives []", () => {
  const ctx = context({
    'features/F1-a-feature/findings.json': `${JSON.stringify([finding('R1-1'), finding('R1-2')])}\n`,
    'stories/S1-in-the-feature/findings.json': `${JSON.stringify([finding('R1-9')])}\n`,
    'epics/E1-an-epic/findings.json': `${JSON.stringify([finding('R1-8')])}\n`,
  });
  const read = recordReader(ctx);
  const ids = (/** @type {string} */ id) => read(id).findings.map((f) => f.id);
  assert.deepEqual(read('S-1').findings, [finding('R1-1'), finding('R1-2')]);
  assert.deepEqual(ids('F-1'), ['R1-1', 'R1-2']);
  assert.deepEqual(ids('S-2'), []);
  assert.deepEqual(ids('E-1'), []);
  for (const id of ['F-1', 'S-1', 'S-2', 'E-1']) assert.deepEqual(checkValue(RECORD_SCHEMA, read(id)), [], id);
  assert.deepEqual(record(context(), 'F-1').findings, []);
});

test("a work unit's findings.json that fails its schema is an error that names it", () => {
  const ctx = context({ 'features/F1-a-feature/findings.json': '[{ "id": "R1-1" }]\n' });
  assert.throws(() => record(ctx, 'S-1'), {
    message: /^features\/F1-a-feature\/findings\.json: required at \/0\/round: /,
  });
});

/** A `signature` entry of `section` by `principal` at `at`, of the signed text `signed`. */
const signature = (section, principal, at, signed) =>
  JSON.stringify(signatureEntry(section, principal, at, digest(signed)));

test('signatures holds the newer of two signatures of one section by one principal, current until a word changes', () => {
  const path = 'stories/S1-in-the-feature';
  const body = FILES[`${path}/index.md`];
  const signed = /** @type {string} */ (signedText(body, 'Acceptance Criteria'));
  const log = [
    '{"at":"2026-11-01T00:00:00Z","event":"created","by":"operator"}',
    signature('Acceptance Criteria', 'senior-eng', '2026-11-02T00:00:00Z', 'an older text'),
    signature('Acceptance Criteria', 'senior-eng', '2026-11-03T00:00:00Z', signed),
    '',
  ].join('\n');
  const signatures = (/** @type {string} */ text) =>
    record(context({ [`${path}/log.jsonl`]: log, [`${path}/index.md`]: text }), 'S-1').signatures;
  assert.deepEqual(signatures(body), [
    { section: 'Acceptance Criteria', principal: 'senior-eng', at: '2026-11-03T00:00:00Z', current: true },
  ]);
  assert.deepEqual(checkValue(RECORD_SCHEMA, record(context({ [`${path}/log.jsonl`]: log }), 'S-1')), []);
  assert.equal(signatures(body.replace('- [ ] two', '- [ ] three'))[0].current, false);
  assert.equal(
    signatures(body.replace('- [x] one\n', '-   [x]   one\n\n\n').replace(/\n$/, '\n\n  \n'))[0].current,
    true,
  );
});

test('an item with no signature, or with no log.jsonl, has signatures: []', () => {
  const ctx = context({
    'stories/S2-loose/log.jsonl': '{"at":"2026-11-01T00:00:00Z","event":"created","by":"operator"}\n',
  });
  assert.deepEqual(record(ctx, 'S-2').signatures, []);
  assert.deepEqual(record(ctx, 'E-1').signatures, []);
});

test('usage sums each token kind over the usage entries, and is null with no usage.jsonl', () => {
  const entry = (at, step, input, output, cacheCreation, cacheRead) =>
    JSON.stringify({
      at,
      step,
      agent: 'headless',
      input,
      output,
      cache_creation: cacheCreation,
      cache_read: cacheRead,
    });
  const ctx = context({
    'stories/S1-in-the-feature/usage.jsonl': [
      entry('2026-11-01T00:00:00Z', 'implement', 10, 200, 3000, 40000),
      entry('2026-11-02T00:00:00Z', 'review', 1, 2, 3, 4),
      '',
    ].join('\n'),
  });
  const r = record(ctx, 'S-1');
  assert.deepEqual(r.usage, { input: 11, output: 202, cache_creation: 3003, cache_read: 40004 });
  assert.deepEqual(checkValue(RECORD_SCHEMA, r), []);
  assert.equal(record(ctx, 'S-2').usage, null);
  assert.equal(record(context({ 'stories/S2-loose/usage.jsonl': '' }), 'S-2').usage, null);
});

test("the record schema's usage has each token kind of usage-entry.schema.json, and no other", () => {
  const kinds = Object.entries(USAGE_ENTRY_SCHEMA.properties)
    .filter(([, node]) => node.$ref === '#/$defs/Tokens')
    .map(([kind]) => kind)
    .sort();
  const usage = RECORD_SCHEMA.$defs.Record.properties.usage;
  assert.deepEqual(Object.keys(usage.properties).sort(), kinds);
  assert.deepEqual([...usage.required].sort(), kinds);
});

/**
 * A backlog whose feature, story and task item files hold `attributes` (id → its
 * `attributes.json` value), with each story and the task in the feature F-1, and S-4 loose.
 * The feature and the story declare the `repos` attribute; the task declares none.
 * @param {Record<string, Record<string, unknown>>} attributes
 */
function reposBacklog(attributes) {
  const dirs = { F: 'features/F', S: 'stories/S', T: 'tasks/T' };
  const files = Object.fromEntries(
    ['F-1', 'S-1', 'S-2', 'S-3', 'S-4', 'T-1'].flatMap((id) => {
      const dir = `backlog/${dirs[/** @type {'F'|'S'|'T'} */ (id[0])]}${id.slice(2)}-item`;
      return [
        [`${dir}/index.md`, `# ${id}\n`],
        [`${dir}/state.json`, IDLE],
        [`${dir}/attributes.json`, JSON.stringify(attributes[id] ?? {})],
      ];
    }),
  );
  const REPOS = 'attributes:\n  - { name: repos, schema: { type: array, items: { type: string } } }\n';
  const backlog = fixture({
    ...files,
    'backlog/backlog.yaml': [
      'color_scheme: mocha',
      'language: en',
      'repos: {}',
      'id_prefixes: { F: feature, S: story, T: task }',
      'work_types: [feature, story, task]',
      'graphs:',
      '  - { name: containment, engine: containment, nodes: [feature, story, task] }',
      '',
    ].join('\n'),
    'backlog/config/items/feature.yaml': `dir: features\n${itemStatusLines('feature')}${REPOS}`,
    'backlog/config/items/story.yaml': [
      'dir: stories',
      itemStatusLines('story').trimEnd(),
      'parents:',
      '  - { name: unit, types: [feature], min: 0, max: 1 }',
      REPOS,
    ].join('\n'),
    'backlog/config/items/task.yaml': `dir: tasks\n${itemStatusLines('task')}parents:\n  - { name: parent, types: [feature], min: 0, max: 1 }\n`,
    'backlog/graphs/containment.json': JSON.stringify({
      'S-1': { unit: 'F-1' },
      'S-2': { unit: 'F-1' },
      'S-3': { unit: 'F-1' },
      'T-1': { parent: 'F-1' },
    }),
  });
  return storeContext(backlog);
}

test("itemRepos is the sorted union of the item's own repos and its children's, each once", () => {
  const ctx = reposBacklog({
    'F-1': { repos: ['docs'] },
    'S-1': { repos: ['web'] },
    'S-2': { repos: ['api'] },
    'S-3': { repos: ['web', 'api'] },
    'S-4': { repos: ['web'] },
  });
  // A unit with children in two repos and one child in both, and a task child with no attribute.
  assert.deepEqual(itemRepos(ctx, 'F-1'), ['api', 'docs', 'web']);
  // A loose story, and a story in the unit: its own repos only.
  assert.deepEqual(itemRepos(ctx, 's4'), ['web']);
  assert.deepEqual(itemRepos(ctx, 'S-3'), ['api', 'web']);
  // A task has no repos attribute, and a feature without one has only its children's.
  assert.deepEqual(itemRepos(ctx, 'T-1'), []);
  assert.deepEqual(itemRepos(reposBacklog({ 'S-1': { repos: ['web'] } }), 'F-1'), ['web']);
  assert.deepEqual(itemRepos(reposBacklog({}), 'F-1'), []);
});

test('an unknown id or a missing item file is an error that names it', () => {
  const ctx = context({ 'epics/E2-bare/index.md': '# Bare\n' });
  assert.throws(() => record(ctx, 'S-9'), { message: 'there is no item S-9 in the backlog' });
  assert.throws(() => record(ctx, 'E-2'), {
    message: 'epics/E2-bare/state.json is not there; every item directory holds it',
  });
});
