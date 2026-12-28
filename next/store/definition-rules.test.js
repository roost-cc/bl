import { test } from 'node:test';
import assert from 'node:assert/strict';
import { definitionFindings } from './definition-rules.js';

const UNKNOWN = { item: 'S-1', file: 'index.md', rule: 'unknown-section', section: 'Remarks' };
const MISSING = { item: 'S-1', file: 'index.md', rule: 'missing-section', section: 'Risk' };
const ENUM = { item: 'S-1', file: 'attributes.json', rule: 'enum', path: '/category', message: 'must be one of a, b' };

/** A `before` that the rule must not call. */
const unread = () => assert.fail('before was read');

/** An open item, an edit, of its own files: the case that compares with the findings before. */
const EDIT = { closedBefore: false, closedAfter: false, asIs: false, edit: true, ownFiles: true };

test('an item that is closed before the change and after it keeps no definition finding, whatever the check', () => {
  for (const asIs of [true, false]) {
    for (const edit of [true, false]) {
      for (const ownFiles of [true, false]) {
        const check = { after: [UNKNOWN, ENUM], closedBefore: true, closedAfter: true, asIs, edit, ownFiles };
        assert.deepEqual(definitionFindings({ ...check, before: unread }), []);
      }
    }
  }
});

test('a check of the files as they are keeps every definition finding of an open item', () => {
  const check = { ...EDIT, asIs: true, edit: false, ownFiles: false };
  assert.deepEqual(definitionFindings({ ...check, after: [UNKNOWN, ENUM], before: unread }), [UNKNOWN, ENUM]);
});

test('a change that closes or reopens the item keeps every definition finding, also an edit', () => {
  for (const [closedBefore, closedAfter] of [
    [false, true],
    [true, false],
  ]) {
    for (const ownFiles of [true, false]) {
      const check = { ...EDIT, closedBefore, closedAfter, ownFiles };
      assert.deepEqual(definitionFindings({ ...check, after: [UNKNOWN, ENUM], before: unread }), [UNKNOWN, ENUM]);
    }
  }
});

test('work on the files of an open item keeps every definition finding, also one that it had before', () => {
  const check = { ...EDIT, edit: false };
  assert.deepEqual(definitionFindings({ ...check, after: [UNKNOWN, ENUM], before: unread }), [UNKNOWN, ENUM]);
});

test('an edit of an open item, and work that changes only a graph entry of it, keep only the findings that the item did not have before, in their order', () => {
  const before = () => [{ ...ENUM }, { ...UNKNOWN, section: 'Notes' }];
  const after = [MISSING, UNKNOWN, ENUM];
  for (const check of [EDIT, { ...EDIT, edit: false, ownFiles: false }]) {
    assert.deepEqual(definitionFindings({ ...check, after, before }), [MISSING, UNKNOWN]);
  }
});

test('a finding that differs before the change in its section, path or message is added', () => {
  for (const changed of [{ section: 'Other' }, { path: '/points' }, { message: 'must be one of a' }]) {
    const before = () => [{ ...ENUM, ...changed }];
    assert.deepEqual(definitionFindings({ ...EDIT, after: [ENUM], before }), [ENUM]);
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
    assert.deepEqual(definitionFindings({ ...EDIT, after, before }), [{ ...finding }]);
    const twice = () => [{ ...finding }, { ...finding }];
    assert.deepEqual(definitionFindings({ ...EDIT, after, before: twice }), []);
  }
});

test('an item that the change creates has no findings before it, so each one stays', () => {
  assert.deepEqual(definitionFindings({ ...EDIT, after: [MISSING, ENUM], before: () => [] }), [MISSING, ENUM]);
});
