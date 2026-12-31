import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkValue } from '../../config/check.js';
import { fixture, itemStatusLines, OPEN_CLOSED_LINES, storeContext } from '../../test/helpers/config-fixture.js';
import {
  ancestors,
  canonical,
  changed,
  check,
  definitionRules,
  empty,
  kind,
  merge,
  names,
  schema,
  slotFor,
  withEdge,
  withoutEdge,
  workParent,
} from './containment.js';

/**
 * A store context with the types story, feature and epic. A story has a
 * `unit` slot of one feature and an `epics` slot of up to two epics; a
 * feature holds at most two stories; an epic needs one feature in `within`.
 * `statusOf` gives the status of each id in `statuses`, and no status for
 * any other.
 * @param {Record<string, string>} [statuses]  id → status
 */
function context(statuses = {}) {
  const files = {
    'backlog.yaml': 'color_scheme: mocha\nlanguage: en\nrepos: {}\nid_prefixes:\n  S: story\n  F: feature\n  E: epic\n',
    'config/items/story.yaml': [
      'dir: stories',
      itemStatusLines('story').trimEnd(),
      'parents:',
      '  - { name: unit, types: [feature], min: 0, max: 1 }',
      '  - { name: epics, types: [epic], min: 0, max: 2 }',
      '',
    ].join('\n'),
    'config/items/feature.yaml': `dir: features\n${itemStatusLines('feature')}child_limits:\n  - { types: [story], max: 2 }\n`,
    'config/items/epic.yaml': `dir: epics\n${OPEN_CLOSED_LINES}parents:\n  - { name: within, types: [feature], min: 1, max: 1 }\n`,
  };
  const dirs = fixture(Object.fromEntries(Object.entries(files).map(([path, text]) => [`backlog/${path}`, text])));
  return { ...storeContext(dirs), statusOf: (/** @type {string} */ id) => statuses[id] };
}

test('the schema takes a child with id slots and list slots, and refuses other shapes', () => {
  assert.deepEqual(checkValue(schema, { 'S-1': { component: 'C-1', unit: ['F-1', 'F-2'] } }), []);
  assert.deepEqual(checkValue(schema, empty), []);
  for (const bad of [[], { 'S-1': 'C-1' }, { 'S-1': { unit: 5 } }, { 'S-1': { unit: [5] } }, { 'S-1': { unit: '' } }]) {
    assert.notDeepEqual(checkValue(schema, bad), [], JSON.stringify(bad));
  }
});

test('the canonical form sorts children, slots and list slots, drops repeats and empty slots and children', () => {
  const value = {
    'S-2': { unit: 'F-1', component: 'C-1' },
    'S-10': { epics: ['E-3', 'E-1', 'E-3'] },
    'S-1': { epics: [] },
  };
  const result = canonical(value);
  assert.deepEqual(result, { 'S-10': { epics: ['E-1', 'E-3'] }, 'S-2': { component: 'C-1', unit: 'F-1' } });
  assert.equal(JSON.stringify(result), '{"S-10":{"epics":["E-1","E-3"]},"S-2":{"component":"C-1","unit":"F-1"}}');
  assert.deepEqual(canonical(result), result);
});

test('changed gives each child whose slots differ, and no child whose entry only reads in another order', () => {
  const before = { 'S-1': { unit: 'F-1' }, 'S-2': { epics: ['E-1', 'E-2'] }, 'S-3': { unit: 'F-1' } };
  const after = { 'S-1': { unit: 'F-2' }, 'S-2': { epics: ['E-2', 'E-1'] }, 'S-4': { unit: 'F-1' } };
  assert.deepEqual(changed(before, after).sort(), ['S-1', 'S-3', 'S-4']);
  assert.deepEqual(changed(empty, empty), []);
});

test('names gives the child and each of its parents, or none for a child with no entry', () => {
  const value = { 'S-1': { unit: 'F-1', epics: ['E-1', 'E-2'] } };
  assert.deepEqual(names(value, 'S-1'), ['S-1', 'F-1', 'E-1', 'E-2']);
  assert.deepEqual(names(value, 'S-2'), []);
  assert.deepEqual(names(value, 'constructor'), []);
});

test('kind gives no fault for a graph with no cycle, and one cycle fault for each cycle', () => {
  assert.deepEqual(
    kind({ 'S-1': { unit: 'F-1', epics: ['E-1'] }, 'F-1': { epic: 'E-1' }, 'S-2': { unit: 'F-1' } }),
    [],
  );
  assert.deepEqual(kind(empty), []);
  assert.deepEqual(kind({ 'S-1': { unit: 'S-1' } }), [
    { item: 'S-1', rule: 'cycle', path: '/S-1', message: 'S-1 → S-1 is a cycle' },
  ]);
  assert.deepEqual(
    kind({
      'S-1': { unit: 'F-1' },
      'F-1': { epic: 'E-1' },
      'E-1': { within: 'F-1' },
      'S-2': { unit: ['S-3'] },
      'S-3': { unit: 'S-2' },
    }),
    [
      { item: 'E-1', rule: 'cycle', path: '/E-1', message: 'E-1 → F-1 → E-1 is a cycle' },
      { item: 'S-2', rule: 'cycle', path: '/S-2', message: 'S-2 → S-3 → S-2 is a cycle' },
    ],
  );
});

test('check gives each per-item rule a fault when the entry breaks it, and none when it keeps it', () => {
  const ctx = context();
  /** [rule, a value that keeps it for the child, one that breaks it, the fault's slot] */
  const CASES = [
    ['slot', { 'S-1': { unit: 'F-1' } }, { 'S-1': { owner: 'F-1' } }, 'owner'],
    ['parent-type', { 'S-1': { epics: ['E-1'] } }, { 'S-1': { epics: ['F-1'] } }, 'epics'],
    ['slot-count', { 'S-1': { epics: ['E-1', 'E-2'] } }, { 'S-1': { epics: ['E-1', 'E-2', 'E-3'] } }, 'epics'],
    [
      'child-limit',
      { 'S-1': { unit: 'F-1' }, 'S-2': { unit: 'F-1' }, 'S-3': { unit: 'F-2' } },
      { 'S-1': { unit: 'F-1' }, 'S-2': { unit: 'F-1' }, 'S-3': { unit: 'F-1' } },
      'unit',
    ],
  ];
  for (const [rule, keeps, breaks, slot] of CASES) {
    assert.deepEqual(check(keeps, ['S-1'], ctx), [], rule);
    assert.deepEqual(
      check(breaks, ['S-1'], ctx).map((fault) => [fault.item, fault.rule, fault.path]),
      [['S-1', rule, `/S-1/${slot}`]],
      rule,
    );
  }
});

test('containment slot shape follows the configured maximum', () => {
  const ctx = context();
  /** [slot, its max, the slot's value, whether it has the right shape] */
  const CASES = [
    ['unit', 1, 'F-1', true],
    ['unit', 1, ['F-1'], false],
    ['epics', 2, ['E-1'], true],
    ['epics', 2, 'E-1', false],
  ];
  for (const [slot, max, parents, right] of CASES) {
    const value = { 'S-1': { [slot]: parents } };
    const label = JSON.stringify(value);
    assert.deepEqual(
      check(value, ['S-1'], ctx).map((fault) => [fault.rule, fault.path]),
      right ? [] : [['slot-shape', `/S-1/${slot}`]],
      label,
    );
    assert.deepEqual(canonical(value), value, `canonical keeps the shape of ${label} (max ${max})`);
    assert.deepEqual(merge(empty, value, empty), value, `merge keeps the shape of ${label}`);
    assert.deepEqual(merge(value, value, value), value, `merge keeps the shape of ${label}`);
  }
});

test('check counts a child with no entry as holding no parent, against each slot min', () => {
  const ctx = context();
  assert.deepEqual(check(empty, ['E-1'], ctx), [
    {
      item: 'E-1',
      rule: 'slot-count',
      path: '/E-1/within',
      message: 'the slot within holds 0 parents; it takes 1 to 1',
    },
  ]);
  assert.deepEqual(check({ 'E-1': { within: 'F-1' } }, ['E-1'], ctx), []);
  assert.deepEqual(check(empty, ['S-1'], ctx), []);
});

test('check gives closed-parent to an open child of a closed parent, from the child or else from the parent', () => {
  const value = { 'S-1': { unit: 'F-1', epics: ['E-1'] }, 'S-2': { unit: 'F-1' }, 'E-1': { within: 'F-2' } };
  const faults = (/** @type {Record<string, string>} */ statuses, /** @type {string[]} */ ids) =>
    check(value, ids, context(statuses))
      .filter((fault) => fault.rule === 'closed-parent')
      .map((fault) => [fault.item, fault.path, fault.message]);
  const all = { 'S-1': 'draft', 'S-2': 'draft', 'E-1': 'open', 'F-1': 'draft', 'F-2': 'draft' };
  // An open child of a closed parent, from the child.
  assert.deepEqual(faults({ ...all, 'F-1': 'done' }, ['S-1']), [
    ['S-1', '/S-1/unit', 'the open item S-1 (draft) has the closed parent F-1 (done)'],
  ]);
  // A closed parent with open children: one fault for each, from the parent.
  assert.deepEqual(faults({ ...all, 'F-1': 'done' }, ['F-1']), [
    ['F-1', '/S-1/unit', 'the open item S-1 (draft) has the closed parent F-1 (done)'],
    ['F-1', '/S-2/unit', 'the open item S-2 (draft) has the closed parent F-1 (done)'],
  ]);
  // Each edge once when ids hold the child and the parent, as a whole-graph pass gives them.
  assert.deepEqual(faults({ ...all, 'F-1': 'done' }, ['S-1', 'S-2', 'F-1', 'E-1', 'F-2']), [
    ['S-1', '/S-1/unit', 'the open item S-1 (draft) has the closed parent F-1 (done)'],
    ['S-2', '/S-2/unit', 'the open item S-2 (draft) has the closed parent F-1 (done)'],
  ]);
  // A list slot, and an item of a type with other statuses.
  assert.deepEqual(faults({ ...all, 'E-1': 'closed', 'F-2': 'superseded' }, ['S-1', 'E-1']), [
    ['S-1', '/S-1/epics', 'the open item S-1 (draft) has the closed parent E-1 (closed)'],
  ]);
  // A closed child of a closed parent, open children of an open parent, and a status that no item gives.
  assert.deepEqual(faults({ ...all, 'S-1': 'done', 'S-2': 'superseded', 'F-1': 'done' }, ['S-1', 'S-2', 'F-1']), []);
  assert.deepEqual(faults(all, ['S-1', 'S-2', 'F-1', 'E-1', 'F-2']), []);
  assert.deepEqual(faults({ 'F-1': 'done', 'S-1': 'no-such-status' }, ['S-1', 'S-2', 'F-1']), []);
  // An edge whose child and parent are both outside ids.
  assert.deepEqual(faults({ ...all, 'F-1': 'done' }, ['E-1']), []);
});

test('check without a statusOf is an error', () => {
  const { statusOf: _, ...ctx } = context();
  assert.throws(() => check({}, [], /** @type {any} */ (ctx)), /^Error: the graph check's context has no statusOf/);
});

test('check gives the rules only to the entries of ids, and leaves a parent that is no printed id to the runner', () => {
  const ctx = context();
  const value = { 'S-1': { unit: 'f1' }, 'S-2': { owner: 'F-1' } };
  assert.deepEqual(check(value, ['S-1'], ctx), []);
  assert.deepEqual(
    check({ 'S-1': { unit: 'F-1' }, 'S-2': { unit: 'F-1' }, 'S-3': { unit: 'F-1' } }, ['S-1'], ctx)[0].message,
    'F-1 holds 3 children of story; it takes 2',
  );
});

test('merge keeps the slots that two sides set on one child, and each side adds and removes', () => {
  const base = { 'S-1': { unit: 'F-1' }, 'S-2': { unit: 'F-1' } };
  const ours = { 'S-1': { unit: 'F-1', epics: ['E-1'] }, 'S-3': { unit: 'F-2' } };
  const theirs = { 'S-1': { unit: 'F-1', within: 'F-9' }, 'S-2': { unit: 'F-1' } };
  const result = merge(base, ours, theirs);
  assert.deepEqual(result, { 'S-1': { epics: ['E-1'], unit: 'F-1', within: 'F-9' }, 'S-3': { unit: 'F-2' } });
  assert.deepEqual(result, canonical(/** @type {any} */ (result)));
});

test('merge keeps one side that sets an id slot, and gives null for two sides that set it to two parents', () => {
  const base = { 'S-1': { unit: 'F-1' } };
  assert.deepEqual(merge(base, { 'S-1': { unit: 'F-2' } }, base), { 'S-1': { unit: 'F-2' } });
  assert.deepEqual(merge(base, { 'S-1': { unit: 'F-2' } }, { 'S-1': { unit: 'F-2' } }), { 'S-1': { unit: 'F-2' } });
  assert.equal(merge(base, { 'S-1': { unit: 'F-2' } }, { 'S-1': { unit: 'F-3' } }), null);
  assert.equal(merge(empty, { 'S-1': { unit: 'F-2' } }, { 'S-1': { unit: 'F-3' } }), null);
  assert.equal(merge(base, { 'S-1': { unit: 'F-2' } }, {}), null);
});

test('merge merges a list slot as a set', () => {
  const base = { 'S-1': { epics: ['E-1', 'E-2'] } };
  assert.deepEqual(
    merge(base, { 'S-1': { epics: ['E-1', 'E-2', 'E-3'] } }, { 'S-1': { epics: ['E-4', 'E-2', 'E-1'] } }),
    {
      'S-1': { epics: ['E-1', 'E-2', 'E-3', 'E-4'] },
    },
  );
  assert.deepEqual(merge(base, { 'S-1': { epics: ['E-2'] } }, { 'S-1': { epics: ['E-1', 'E-2', 'E-3'] } }), {
    'S-1': { epics: ['E-2', 'E-3'] },
  });
  assert.deepEqual(merge(base, { 'S-1': { epics: ['E-2'] } }, { 'S-1': { epics: ['E-1'] } }), empty);
});

test('merge gives null for a slot that it leaves holding an id and a list', () => {
  assert.equal(merge(empty, { 'S-1': { epics: 'E-1' } }, { 'S-1': { epics: ['E-2'] } }), null);
  assert.equal(merge(empty, { 'S-1': { epics: ['E-2'] } }, { 'S-1': { epics: 'E-1' } }), null);
});

test("slotFor gives the first slot of the child's type that takes the parent's type, and throws when none does", () => {
  const ctx = context();
  assert.deepEqual(slotFor(ctx, 'S-1', 'F-1'), { name: 'unit', types: ['feature'], min: 0, max: 1 });
  assert.equal(slotFor(ctx, 'S-1', 'E-1').name, 'epics');
  assert.equal(slotFor(ctx, 'E-1', 'F-1').name, 'within');
  assert.throws(() => slotFor(ctx, 'S-1', 'S-2'), { message: 'the type story has no parent slot that takes a story' });
  assert.throws(() => slotFor(ctx, 'F-1', 'E-1'), { message: 'the type feature has no parent slot that takes a epic' });
});

test('slotFor names a parent that is not a printed id', () => {
  const ctx = context();
  for (const [child, parent, id] of [
    ['S-1', 'f-1', 'f-1'],
    ['S-1', 'nonsense', 'nonsense'],
    ['S-1', '', ''],
    ['S-1', 'X-1', 'X-1'],
    ['s-1', 'F-1', 's-1'],
    ['', 'F-1', ''],
  ]) {
    assert.throws(() => slotFor(ctx, child, parent), { message: `'${id}' is not an item id` }, `${child} ${parent}`);
  }
});

test('withEdge puts the parent in an id slot as an id and in a list slot in a list, and keeps the value it was given', () => {
  const ctx = context();
  const value = Object.freeze({ 'S-1': Object.freeze({ epics: Object.freeze(['E-1']) }) });
  assert.deepEqual(withEdge(value, 'S-1', 'F-1', ctx), { 'S-1': { epics: ['E-1'], unit: 'F-1' } });
  assert.deepEqual(withEdge(value, 'S-1', 'E-2', ctx), { 'S-1': { epics: ['E-1', 'E-2'] } });
  assert.deepEqual(withEdge(empty, 'S-2', 'E-2', ctx), { 'S-2': { epics: ['E-2'] } });
  assert.deepEqual(value, { 'S-1': { epics: ['E-1'] } });
});

test('withEdge gives the value unchanged for an edge already there, and throws for a full slot, naming the holders', () => {
  const ctx = context();
  const value = { 'S-1': { unit: 'F-1', epics: ['E-1', 'E-2'] } };
  assert.equal(withEdge(value, 'S-1', 'F-1', ctx), value);
  assert.equal(withEdge(value, 'S-1', 'E-2', ctx), value);
  assert.throws(() => withEdge(value, 'S-1', 'F-2', ctx), {
    message: "S-1's slot unit holds F-1; detach first: bl detach S-1 F-1",
  });
  assert.throws(() => withEdge(value, 'S-1', 'E-3', ctx), {
    message: "S-1's slot epics holds E-1, E-2; detach first: bl detach S-1 E-1",
  });
  assert.throws(() => withEdge(value, 'S-1', 'S-2', ctx), {
    message: 'the type story has no parent slot that takes a story',
  });
});

test('withoutEdge takes the parent out of its slot, drops an empty slot and an empty entry, and keeps the value it was given', () => {
  const value = Object.freeze({
    'S-1': Object.freeze({ unit: 'F-1', epics: Object.freeze(['E-1', 'E-2']) }),
    'S-2': Object.freeze({ unit: 'F-1' }),
  });
  assert.deepEqual(withoutEdge(value, 'S-1', 'E-1'), {
    'S-1': { unit: 'F-1', epics: ['E-2'] },
    'S-2': { unit: 'F-1' },
  });
  assert.deepEqual(withoutEdge(value, 'S-1', 'F-1'), { 'S-1': { epics: ['E-1', 'E-2'] }, 'S-2': { unit: 'F-1' } });
  assert.deepEqual(withoutEdge(value, 'S-2', 'F-1'), { 'S-1': { unit: 'F-1', epics: ['E-1', 'E-2'] } });
  assert.deepEqual(withoutEdge({ 'S-3': { epics: ['E-1'] } }, 'S-3', 'E-1'), {});
  assert.deepEqual(value['S-1'], { unit: 'F-1', epics: ['E-1', 'E-2'] });
});

test('withoutEdge throws when no slot of the child holds the parent', () => {
  const value = { 'S-1': { unit: 'F-1' } };
  assert.throws(() => withoutEdge(value, 'S-1', 'F-2'), { message: 'S-1 is not in F-2' });
  assert.throws(() => withoutEdge(value, 'S-2', 'F-1'), { message: 'S-2 is not in F-1' });
});

test('the definition rules are those that read the child slots and the parent child limits', () => {
  assert.deepEqual([...definitionRules].sort(), ['child-limit', 'parent-type', 'slot', 'slot-count', 'slot-shape']);
});

/**
 * A store context with the work types task, story and feature, and the types epic, theme and
 * component. A task has a `parent` slot of a story or a feature; a story has a `component` slot,
 * then a `unit` slot of a feature and an `epics` list slot; a feature has an `epic` slot and then
 * a `theme` slot; an epic has a `theme` slot.
 */
function hierarchyContext() {
  const slots = (/** @type {string[]} */ ...lines) => ['parents:', ...lines.map((line) => `  - ${line}`)].join('\n');
  const files = {
    'backlog.yaml': [
      'color_scheme: mocha',
      'language: en',
      'repos: {}',
      'id_prefixes: { T: task, S: story, F: feature, E: epic, H: theme, C: component, P: __proto__ }',
      'work_types: [task, story, feature]',
      '',
    ].join('\n'),
    'config/items/task.yaml': `dir: tasks\n${OPEN_CLOSED_LINES}${slots('{ name: parent, types: [story, feature], min: 0, max: 1 }')}\n`,
    'config/items/story.yaml': [
      'dir: stories',
      itemStatusLines('story').trimEnd(),
      slots(
        '{ name: component, types: [component], min: 0, max: 1 }',
        '{ name: unit, types: [feature], min: 0, max: 1 }',
        '{ name: epics, types: [epic], min: 0, max: 2 }',
      ),
      '',
    ].join('\n'),
    'config/items/feature.yaml': `dir: features\n${itemStatusLines('feature')}${slots('{ name: epic, types: [epic], min: 0, max: 1 }', '{ name: theme, types: [theme], min: 0, max: 1 }')}\n`,
    'config/items/epic.yaml': `dir: epics\n${OPEN_CLOSED_LINES}${slots('{ name: theme, types: [theme], min: 0, max: 1 }')}\n`,
    'config/items/theme.yaml': `dir: themes\n${OPEN_CLOSED_LINES}`,
    'config/items/component.yaml': `dir: components\n${OPEN_CLOSED_LINES}`,
    'config/items/__proto__.yaml': `dir: protos\n${OPEN_CLOSED_LINES}`,
  };
  return storeContext(
    fixture(Object.fromEntries(Object.entries(files).map(([path, text]) => [`backlog/${path}`, text]))),
  );
}

/** @type {ReturnType<typeof hierarchyContext>|undefined} */
let built;

/** The hierarchy context, built once for the file: the tests only read it. */
const hierarchy = () => (built ??= hierarchyContext());

/** A graph of the hierarchy context: a story in a feature in an epic, and loose items. */
const HIERARCHY = {
  'S-1': { component: 'C-1', unit: 'F-1' },
  'F-1': { epic: 'E-1', theme: 'H-2' },
  'E-1': { theme: 'H-1' },
  'S-2': { epics: ['E-2', 'E-3'] },
  'E-2': { theme: 'H-2' },
  'E-3': { theme: 'H-3' },
  'S-3': { unit: 'S-4' },
  'S-4': { unit: 'S-3' },
  'S-5': { unit: 'X-1' },
  'S-6': { component: 'P-1' },
};

test('workParent gives the first parent of a work type in slot order, else null, and null for a type of no work', () => {
  const ctx = hierarchy();
  const CASES = [
    ['S-1', 'F-1'],
    ['F-1', null],
    ['E-1', null],
  ];
  for (const [id, expected] of CASES) {
    assert.equal(workParent(HIERARCHY, /** @type {string} */ (id), ctx), expected, /** @type {string} */ (id));
  }
});

test('ancestors gives the nearest ancestor of each type, the first in slot order at one level, and reads each item once', () => {
  const ctx = hierarchy();
  // H-2 is the feature's own theme, one level nearer than H-1, the epic's theme.
  assert.deepEqual(ancestors(HIERARCHY, 'S-1', ctx), { component: 'C-1', feature: 'F-1', epic: 'E-1', theme: 'H-2' });
  // Two epics in one list slot: the first is given, and its theme before the second's.
  assert.deepEqual(ancestors(HIERARCHY, 'S-2', ctx), { epic: 'E-2', theme: 'H-2' });
  // A cycle ends, and the item is not its own ancestor.
  assert.deepEqual(ancestors(HIERARCHY, 'S-3', ctx), { story: 'S-4' });
  // A parent of no item type is left out.
  assert.deepEqual(ancestors(HIERARCHY, 'S-5', ctx), {});
  assert.deepEqual(ancestors(HIERARCHY, 'H-1', ctx), {});
  // A type named __proto__ is an own key, not the prototype of the result.
  assert.deepEqual(Object.entries(ancestors(HIERARCHY, 'S-6', ctx)), [['__proto__', 'P-1']]);
});
