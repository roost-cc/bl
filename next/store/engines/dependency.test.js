import { test } from 'node:test';
import assert from 'node:assert/strict';
import { celEnvironment } from '../../config/cel.js';
import { checkValue } from '../../config/check.js';
import {
  canonical,
  changed,
  check,
  definitionRules,
  empty,
  kind,
  merge,
  names,
  schema,
  withEntry,
  withoutEntries,
} from './dependency.js';

const DONE = 'status == "done"';

/**
 * The part of a store context that the dependency check reads: the CEL inputs of a load, the
 * prefix S of the type story, and the statuses of a story.
 */
const CTX = {
  config: {
    celInputs: { predicates: {} },
    scope: () => ({ id_prefixes: { S: 'story' } }),
    file: (/** @type {string} */ _kind, /** @type {string} */ name) =>
      name === 'story.yaml'
        ? { initial: 'draft', statuses: { open: ['draft', 'in_progress', 'refined'], closed: ['done'] } }
        : undefined,
  },
};

test('the schema takes gated items, statuses and one-item entries, and refuses other shapes', () => {
  assert.deepEqual(checkValue(schema, { 'S-12': { in_progress: [{ 'S-44': DONE }, { 'S-45': DONE }] } }), []);
  assert.deepEqual(checkValue(schema, empty), []);
  for (const bad of [
    [],
    { 'S-12': [] },
    { 'S-12': { in_progress: {} } },
    { 'S-12': { in_progress: [{}] } },
    { 'S-12': { in_progress: [{ 'S-44': DONE, 'S-45': DONE }] } },
    { 'S-12': { in_progress: [{ 'S-44': true }] } },
    { 'S-12': { in_progress: [{ '': DONE }] } },
  ]) {
    assert.notDeepEqual(checkValue(schema, bad), [], JSON.stringify(bad));
  }
});

test('the canonical form sorts items, statuses and entries, drops repeats and empty statuses and items', () => {
  const value = {
    'S-9': { refined: [] },
    'S-12': {
      refined: [{ 'S-12': 'now > timestamp("2026-12-24T00:00:00Z")' }],
      in_progress: [{ 'S-45': DONE }, { 'S-44': 'true' }, { 'S-44': DONE }, { 'S-45': DONE }],
    },
  };
  const result = canonical(value);
  assert.deepEqual(result, {
    'S-12': {
      in_progress: [{ 'S-44': DONE }, { 'S-44': 'true' }, { 'S-45': DONE }],
      refined: [{ 'S-12': 'now > timestamp("2026-12-24T00:00:00Z")' }],
    },
  });
  assert.deepEqual(Object.keys(result['S-12']), ['in_progress', 'refined']);
  assert.deepEqual(canonical(result), result);
});

test('changed gives each gated item whose entries differ, and none whose entries only read in another order', () => {
  const before = { 'S-1': { done: [{ 'S-2': DONE }, { 'S-3': DONE }] }, 'S-4': { done: [{ 'S-2': DONE }] } };
  const after = { 'S-1': { done: [{ 'S-3': DONE }, { 'S-2': DONE }] }, 'S-4': { done: [{ 'S-2': 'true' }] } };
  assert.deepEqual(changed(before, after), ['S-4']);
});

test('names gives the gated item and the item of each of its entries, or none for an item with no entry', () => {
  const value = { 'S-1': { done: [{ 'S-2': DONE }, { 'S-1': 'true' }], refined: [{ 'F-3': DONE }] } };
  assert.deepEqual(names(value, 'S-1'), ['S-1', 'S-2', 'S-1', 'F-3']);
  assert.deepEqual(names(value, 'S-2'), []);
});

test('kind gives one cycle fault for each cycle, and counts no self-entry as an edge', () => {
  assert.deepEqual(kind({ 'S-12': { refined: [{ 'S-12': 'now > timestamp("2026-12-24T00:00:00Z")' }] } }), []);
  assert.deepEqual(kind({ 'S-1': { done: [{ 'S-2': DONE }] }, 'S-2': { refined: [{ 'S-3': DONE }] } }), []);
  assert.deepEqual(kind(empty), []);
  assert.deepEqual(
    kind({
      'S-1': { in_progress: [{ 'S-2': DONE }, { 'S-1': 'true' }] },
      'S-2': { done: [{ 'S-3': DONE }], refined: [{ 'S-1': DONE }] },
      'S-3': { done: [{ 'S-3': DONE }] },
      'F-1': { done: [{ 'F-2': DONE }] },
      'F-2': { done: [{ 'F-1': DONE }] },
    }),
    [
      { item: 'F-1', rule: 'cycle', path: '/F-1', message: 'F-1 → F-2 → F-1 is a cycle' },
      { item: 'S-1', rule: 'cycle', path: '/S-1', message: 'S-1 → S-2 → S-1 is a cycle' },
    ],
  );
});

test("check gives a cel fault with the compiler's message for an expression that does not compile or is not bool", () => {
  const BROKEN = 'status ==';
  const compiler = String(celEnvironment(CTX.config.celInputs).check(BROKEN).error?.message).split('\n')[0];
  assert.ok(compiler.length > 0);
  const value = {
    'S-1': { in_progress: [{ 'S-2': DONE }, { 'S-3': BROKEN }], done: [{ 'S-4': 'title' }] },
    'S-5': { done: [{ 'S-6': BROKEN }] },
  };
  assert.deepEqual(check(value, ['S-1'], CTX), [
    { item: 'S-1', rule: 'cel', path: '/S-1/in_progress/1/S-3', message: compiler },
    { item: 'S-1', rule: 'cel', path: '/S-1/done/0/S-4', message: 'the type is string, not bool' },
  ]);
  assert.deepEqual(check(value, ['S-6', 'S-2'], CTX), []);
  assert.deepEqual(
    check({ 'S-1': { done: [{ 'S-2': DONE }, { 'S-1': 'now > timestamp("2026-12-24T00:00:00Z")' }] } }, ['S-1'], CTX),
    [],
  );
});

test('merge keeps each entry as the side that added or removed it left it', () => {
  const base = { 'S-1': { done: [{ 'S-2': DONE }, { 'S-3': DONE }] }, 'S-4': { done: [{ 'S-2': DONE }] } };
  const ours = {
    'S-1': { done: [{ 'S-3': DONE }, { 'S-5': DONE }] },
    'S-4': { done: [{ 'S-2': DONE }] },
    'S-6': { refined: [{ 'S-1': DONE }] },
  };
  const theirs = {
    'S-1': { done: [{ 'S-2': DONE }, { 'S-3': DONE }, { 'S-5': 'true' }], refined: [{ 'S-7': DONE }] },
  };
  assert.deepEqual(merge(base, ours, theirs), {
    'S-1': { done: [{ 'S-3': DONE }, { 'S-5': DONE }, { 'S-5': 'true' }], refined: [{ 'S-7': DONE }] },
    'S-6': { refined: [{ 'S-1': DONE }] },
  });
});

test('merge keeps an entry that both sides added once, and drops one that both removed', () => {
  const base = { 'S-1': { done: [{ 'S-2': DONE }] } };
  const both = { 'S-1': { done: [{ 'S-3': DONE }] } };
  assert.deepEqual(merge(base, both, both), both);
  assert.deepEqual(merge(base, empty, empty), empty);
});

test('check gives a status fault at the path of a status key that the gated item type does not have', () => {
  const value = { 'S-1': { in_progres: [{ 'S-2': DONE }], done: [{ 'S-3': DONE }] } };
  assert.deepEqual(check(value, ['S-1'], CTX), [
    { item: 'S-1', rule: 'status', path: '/S-1/in_progres', message: 'the type story has no status in_progres' },
  ]);
});

test('a status key that names an Object.prototype property is an own key: withEntry adds it, withoutEntries keeps the rest of it, canonical keeps it, check reports it', () => {
  for (const status of ['constructor', 'toString', '__proto__']) {
    const value = canonical(withEntry({ 'S-1': { done: [{ 'S-2': DONE }] } }, 'S-1', status, 'S-3', 'true'));
    const two = canonical(withEntry(value, 'S-1', status, 'S-4', 'true'));
    const { value: one } = withoutEntries(two, 'S-1', status, 'S-4');
    assert.ok(Object.hasOwn(one['S-1'], status), status);
    assert.deepEqual(canonical(one), value);
    assert.ok(Object.hasOwn(value['S-1'], status), status);
    assert.deepEqual(value['S-1'][status], [{ 'S-3': 'true' }]);
    // A hand-edited file: JSON.parse makes the key an own key too.
    const parsed = canonical(JSON.parse(`{ "S-1": { "${status}": [{ "S-3": "true" }] } }`));
    for (const v of [value, parsed]) {
      assert.deepEqual(check(v, ['S-1'], CTX), [
        { item: 'S-1', rule: 'status', path: `/S-1/${status}`, message: `the type story has no status ${status}` },
      ]);
    }
  }
});

test('withEntry adds an entry under a new or held status, and gives a value that holds it unchanged', () => {
  const before = { 'S-1': { done: [{ 'S-2': DONE }] } };
  const added = withEntry(before, 'S-1', 'done', 'S-3', 'true');
  assert.deepEqual(added, { 'S-1': { done: [{ 'S-2': DONE }, { 'S-3': 'true' }] } });
  assert.deepEqual(before, { 'S-1': { done: [{ 'S-2': DONE }] } }, 'the value passed in does not change');
  assert.deepEqual(withEntry(empty, 'S-4', 'refined', 'S-1', DONE), { 'S-4': { refined: [{ 'S-1': DONE }] } });
  assert.equal(withEntry(added, 'S-1', 'done', 'S-3', 'true'), added, 'a repeat');
});

test('withoutEntries removes every entry of the item and gives their expressions; none is an error', () => {
  const value = { 'S-1': { done: [{ 'S-2': DONE }, { 'S-3': DONE }, { 'S-2': 'true' }], refined: [{ 'S-2': DONE }] } };
  assert.deepEqual(withoutEntries(value, 'S-1', 'done', 'S-2'), {
    value: { 'S-1': { done: [{ 'S-3': DONE }], refined: [{ 'S-2': DONE }] } },
    removed: [DONE, 'true'],
  });
  assert.deepEqual(withoutEntries({ 'S-1': { done: [{ 'S-2': DONE }] }, 'S-5': { done: [] } }, 'S-1', 'done', 'S-2'), {
    value: { 'S-5': { done: [] } },
    removed: [DONE],
  });
  assert.throws(() => withoutEntries(value, 'S-1', 'done', 'S-4'), { message: 'S-1 has no entry of S-4 under done' });
  assert.throws(() => withoutEntries(empty, 'S-1', 'done', 'S-2'), { message: 'S-1 has no entry of S-2 under done' });
});

test('the one definition rule is status, which reads the statuses of the gated item type', () => {
  assert.deepEqual([...definitionRules], ['status']);
});
