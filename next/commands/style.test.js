/**
 * Styles: a style name to its formats and match highlighting, on a fake
 * terminal whose color comes from the environment. The table tests style a
 * cell with its column and row styles.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withEnv } from '../test/helpers/env.js';
import { ESCAPE, recorder } from '../test/helpers/streams.js';
import { highlight, refusedFormats, styleFormats } from './style.js';

const SCHEME = Object.freeze({ match: ['bold', 'yellow'], done: ['green'], blocked: ['red', 'underline'] });
const COLOR = { FORCE_COLOR: '1', NO_COLOR: undefined };
const NO_COLOR = { FORCE_COLOR: undefined, NO_COLOR: '1' };
const terminal = () => recorder({ terminal: { rows: 24, columns: 80 } }).stream;

test('a style name gives its formats; a name the scheme does not hold, or a failed style, gives none', () => {
  assert.deepEqual(styleFormats(SCHEME, 'done'), ['green']);
  assert.deepEqual(styleFormats(SCHEME, 'nope'), []);
  assert.deepEqual(styleFormats(SCHEME, undefined), []);
  assert.deepEqual(styleFormats(SCHEME, 3n), []);
  assert.deepEqual(styleFormats(SCHEME, 'toString'), []);
});

test('with FORCE_COLOR=1, each span gets the match style; with NO_COLOR=1, the text stays plain', () => {
  const text = 'a story about stories';
  const spans = /** @type {Array<[number, number]>} */ ([
    [2, 6],
    [14, 18],
  ]);
  withEnv(COLOR, () => {
    assert.equal(
      highlight(text, spans, SCHEME, terminal()),
      'a \u001b[1m\u001b[33mstor\u001b[39m\u001b[22my about \u001b[1m\u001b[33mstor\u001b[39m\u001b[22mies',
    );
    assert.equal(highlight(text, [], SCHEME, terminal()), text);
  });
  withEnv(NO_COLOR, () => {
    assert.doesNotMatch(highlight(text, spans, SCHEME, terminal()), ESCAPE);
  });
});

test('refusedFormats gives the path of each format that util.styleText refuses', () => {
  assert.deepEqual(refusedFormats(SCHEME), []);
  assert.deepEqual(refusedFormats({ match: ['bold', 'blod'], 'a/b': ['#f9e2af', 'nope'] }), [
    { path: '/match/1', format: 'blod' },
    { path: '/a~1b/1', format: 'nope' },
  ]);
});
