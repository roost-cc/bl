import { test } from 'node:test';
import assert from 'node:assert/strict';
import { definitionFindings } from './definition-rules.js';

const UNKNOWN = { item: 'S-1', file: 'index.md', rule: 'unknown-section', section: 'Remarks' };
const MISSING = { item: 'S-1', file: 'index.md', rule: 'missing-section', section: 'Risk' };
const ENUM = { item: 'S-1', file: 'attributes.json', rule: 'enum', path: '/category', message: 'must be one of a, b' };

/** A `before` that the rule must not call. */
const unread = () => assert.fail('before was read');

test('a closed item keeps no definition finding, in either kind of check', () => {
  for (const asIs of [true, false]) {
    assert.deepEqual(definitionFindings({ after: [UNKNOWN, ENUM], closed: true, asIs, before: unread }), []);
  }
});

test('an open item keeps every definition finding in a check of the files as they are', () => {
  assert.deepEqual(definitionFindings({ after: [UNKNOWN, ENUM], closed: false, asIs: true, before: unread }), [
    UNKNOWN,
    ENUM,
  ]);
});

test('in a check of a change, an open item keeps only the findings that the files before it do not give, in their order', () => {
  const before = () => [{ ...ENUM }, { ...UNKNOWN, section: 'Notes' }];
  const after = [MISSING, UNKNOWN, ENUM];
  assert.deepEqual(definitionFindings({ after, closed: false, asIs: false, before }), [MISSING, UNKNOWN]);
});

test('a finding that differs before the change in its section, path or message is added', () => {
  for (const changed of [{ section: 'Other' }, { path: '/points' }, { message: 'must be one of a' }]) {
    const before = () => [{ ...ENUM, ...changed }];
    assert.deepEqual(definitionFindings({ after: [ENUM], closed: false, asIs: false, before }), [ENUM]);
  }
});

test('each finding before the change matches one equal finding after it, so a further copy of a fault is added', () => {
  const repeated = [
    { ...UNKNOWN, section: 'Justification' },
    { item: 'S-1', file: 'index.md', rule: 'duplicate-section', section: 'Notes' },
    { item: 'S-1', file: 'index.md', rule: 'task-list', section: 'Task List', message: 'a second list' },
  ];
  for (const finding of repeated) {
    const before = () => [{ ...finding }];
    const after = [finding, { ...finding }];
    assert.deepEqual(definitionFindings({ after, closed: false, asIs: false, before }), [{ ...finding }]);
    const twice = () => [{ ...finding }, { ...finding }];
    assert.deepEqual(definitionFindings({ after, closed: false, asIs: false, before: twice }), []);
  }
});

test('an item that the change creates has no findings before it, so each one stays', () => {
  assert.deepEqual(definitionFindings({ after: [MISSING, ENUM], closed: false, asIs: false, before: () => [] }), [
    MISSING,
    ENUM,
  ]);
});
