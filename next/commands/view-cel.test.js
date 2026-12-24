/**
 * The view environment (F-138 D5, Decision A5): checked by name, evaluated
 * with `undefined` for a failure; `evaluateStrict` and `compareValues` for
 * `list --where` and `--sort` (F-150 D4).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import RECORD_SCHEMA from '../config/schemas/record.schema.json' with { type: 'json' };
import {
  checkOrderable,
  compareValues,
  evaluate,
  evaluateStrict,
  recordsVars,
  recordVars,
  variableNames,
  viewEnvironment,
} from './view-cel.js';

const SCHEMA = { type: 'object', properties: { id: { type: 'string' }, depth: { type: 'integer' }, type: {} } };

test('a top-level property name, record and records are known names of type dyn', () => {
  const env = viewEnvironment(SCHEMA);
  for (const expr of ['id', 'depth', 'record.type', 'record["a-b"]', 'id.nested']) {
    assert.deepEqual([expr, env.check(expr).valid, env.check(expr).type], [expr, true, 'dyn']);
  }
  assert.equal(env.check('size(records)').type, 'int');
});

test("a schema whose root is a $ref into itself gives the properties of the node it names (record.schema.json's Record)", () => {
  const env = viewEnvironment(RECORD_SCHEMA);
  for (const expr of ['status', 'rank', 'gates', 'attributes.owner']) assert.equal(env.check(expr).valid, true, expr);
  assert.equal(env.check('nope').valid, false);
});

test('variableNames gives the fields that viewEnvironment declares, in schema order, then record (S-2193)', () => {
  // `type` is CEL's own name, and `record` and `records` are the environment's: none is a field variable.
  assert.deepEqual(variableNames(SCHEMA), ['id', 'depth', 'record']);
  assert.deepEqual(variableNames({ properties: { records: {}, id: {}, record: {} } }), ['id', 'record']);
  assert.deepEqual(variableNames({}), ['record']);
  // A schema whose root is a $ref into itself: each name is a variable of its view environment.
  const names = variableNames(RECORD_SCHEMA);
  const env = viewEnvironment(RECORD_SCHEMA);
  for (const name of names) assert.deepEqual([name, env.check(name).type], [name, 'dyn']);
  assert.ok(
    ['rank', 'id_number', 'status', 'attributes'].every((name) => names.includes(name)),
    names.join(' '),
  );
  assert.ok(!names.includes('type') && !names.includes('records'), names.join(' '));
});

test('an unknown name and a syntax error do not compile', () => {
  const env = viewEnvironment(SCHEMA);
  assert.match(env.check('title').error.message, /^Unknown variable: title/);
  assert.equal(env.check('id +').valid, false);
  assert.equal(viewEnvironment({ type: 'object' }).check('id').valid, false);
});

test('evaluate gives the value over a record, its integers as BigInt', () => {
  const env = viewEnvironment(SCHEMA);
  const vars = recordVars({ id: 'S-1', depth: 2, type: 'story' });
  assert.equal(evaluate(env, 'id + "!"', vars), 'S-1!');
  assert.equal(evaluate(env, 'depth', vars), 2n);
  assert.equal(evaluate(env, 'record.type', vars), 'story');
  const all = recordsVars([{ id: 'S-1' }, { id: 'S-2' }]);
  assert.equal(evaluate(env, 'string(size(records)) + " items"', all), '2 items');
});

test('view_environment_accepts_reserved_record_fields: a field named record or records is read through record', () => {
  for (const name of ['record', 'records']) {
    const env = viewEnvironment({ type: 'object', properties: { [name]: { type: 'string' }, id: {} } });
    const vars = recordVars({ [name]: 'x', id: 'S-1' });
    for (const expr of [`record.${name}`, 'id', 'record'])
      assert.equal(env.check(expr).valid, true, `${name}: ${expr}`);
    assert.equal(evaluate(env, `record.${name}`, vars), 'x', name);
    assert.equal(evaluate(env, 'id', vars), 'S-1', name);
    // A CEL map is a `Map` (S-2191, R2-2).
    assert.deepEqual(
      evaluate(env, 'record', vars),
      new Map([
        [name, 'x'],
        ['id', 'S-1'],
      ]),
      name,
    );
    assert.equal(env.check('size(records)').type, 'int', name);
    assert.equal(evaluate(env, 'size(records)', recordsVars([{ [name]: 'x' }, { [name]: 'y' }])), 2n, name);
  }
});

test('a checkboxes key named constructor hides no checkboxes from list --where (S-2191, R2-2)', () => {
  const env = viewEnvironment(RECORD_SCHEMA);
  const exprs = [
    'checkboxes["Deferred"].all(c, c.checked)',
    'record.checkboxes["Deferred"].all(c, c.checked)',
    'checkboxes["constructor"].size() == 0',
  ];
  const values = (/** @type {unknown[]} */ deferred) =>
    exprs.map((e) => evaluateStrict(env, e, recordVars({ checkboxes: { constructor: [], Deferred: deferred } })));
  assert.deepEqual(values([]), [true, true, true], 'an empty Deferred section');
  assert.deepEqual(values([{ checked: false, text: 'open' }]), [false, false, true], 'an open bullet');
});

test('evaluateStrict gives the value, and throws for an absent key and for a parse error', () => {
  const env = viewEnvironment(SCHEMA);
  const vars = recordVars({ id: 'S-1' });
  assert.equal(evaluateStrict(env, 'id + "!"', vars), 'S-1!');
  assert.equal(evaluateStrict(env, 'has(record.depth)', vars), false);
  assert.throws(() => evaluateStrict(env, 'depth', vars));
  assert.throws(() => evaluateStrict(env, 'id.nested', vars));
  assert.throws(() => evaluateStrict(env, 'id +', vars));
  // evaluate shares the parse cache, and gives undefined where evaluateStrict throws.
  assert.equal(evaluate(env, 'id + "!"', vars), 'S-1!');
  assert.equal(evaluate(env, 'id +', vars), undefined);
});

test('compareValues orders each kind, null after every other value, and refuses mixed kinds', () => {
  const sign = (/** @type {unknown} */ a, /** @type {unknown} */ b) => Math.sign(compareValues(a, b));
  const t = (/** @type {string} */ s) => new Date(s);
  const uint = (/** @type {string} */ s) => evaluateStrict(viewEnvironment(SCHEMA), s, {});
  for (const [a, b, order] of /** @type {[unknown, unknown, number][]} */ ([
    [1n, 2n, -1],
    [10n, 9n, 1],
    [2n, 2n, 0],
    [1.5, 2n, -1],
    [-1, 0.5, -1],
    ['B', 'a', -1],
    ['story 10', 'story 3', -1],
    ['a', 'a', 0],
    [false, true, -1],
    [true, false, 1],
    [t('2026-01-02T00:00:00Z'), t('2026-01-01T00:00:00Z'), 1],
    [t('2026-01-01T00:00:00Z'), t('2026-01-01T00:00:00Z'), 0],
    [null, 1n, 1],
    ['a', null, -1],
    [null, null, 0],
    [uint('2u'), uint('10u'), -1],
    [uint('3u'), 2n, 1],
    [1.5, uint('1u'), 1],
  ])) {
    assert.equal(sign(a, b), order, `${String(a)} ${String(b)}`);
  }
  assert.throws(() => compareValues(1n, 'a'), { message: 'cannot order a number and a string' });
  assert.throws(() => compareValues(true, t('2026-01-01T00:00:00Z')), {
    message: 'cannot order a bool and a timestamp',
  });
  assert.throws(() => compareValues([1n], [2n]), { message: 'cannot order a list' });
  assert.throws(() => compareValues(null, [1n]), { message: 'cannot order a list' });
  assert.throws(() => compareValues({}, {}), { message: 'cannot order a map' });
});

test('sort_nan_key_does_not_compare_equal_to_finite_values: a NaN is refused, an infinity ordered', () => {
  const cel = (/** @type {string} */ s) => evaluateStrict(viewEnvironment(SCHEMA), s, {});
  const [nan, inf, uint] = [cel('0.0 / 0.0'), cel('1.0 / 0.0'), cel('1u')];
  const t = (/** @type {string} */ s) => new Date(s);
  for (const [a, b, message] of /** @type {[unknown, unknown, string][]} */ ([
    [nan, 1n, 'cannot order a number that is NaN'],
    [1n, nan, 'cannot order a number that is NaN'],
    [nan, nan, 'cannot order a number that is NaN'],
    [nan, 1.5, 'cannot order a number that is NaN'],
    [nan, inf, 'cannot order a number that is NaN'],
    [uint, nan, 'cannot order a number that is NaN'],
    [t('not a time'), t('2026-01-01T00:00:00Z'), 'cannot order a timestamp that is NaN'],
    [nan, null, 'cannot order a number that is NaN'],
    [null, nan, 'cannot order a number that is NaN'],
    [t('not a time'), null, 'cannot order a timestamp that is NaN'],
    [null, {}, 'cannot order a map'],
  ])) {
    assert.throws(() => compareValues(a, b), { message }, `${String(a)} ${String(b)}`);
  }
  for (const [a, b, order] of /** @type {[unknown, unknown, number][]} */ ([
    [inf, 1n, 1],
    [-inf, 1.5, -1],
    [inf, uint, 1],
    [inf, inf, 0],
    [inf, null, -1],
    [null, null, 0],
  ])) {
    assert.equal(Math.sign(compareValues(a, b)), order, `${String(a)} ${String(b)}`);
  }
  for (const value of [nan, t('not a time'), {}, [1n]]) assert.throws(() => checkOrderable(value), String(value));
  for (const value of [null, inf, 1n, uint, 'a', true, t('2026-01-01T00:00:00Z')]) checkOrderable(value);
});

test('a failed evaluation, or an expression that does not compile, gives undefined', () => {
  const env = viewEnvironment(SCHEMA);
  const vars = recordVars({ id: 'S-1' });
  assert.equal(evaluate(env, 'id.nested', vars), undefined);
  assert.equal(evaluate(env, 'depth', vars), undefined);
  assert.equal(evaluate(env, 'id +', vars), undefined);
});
