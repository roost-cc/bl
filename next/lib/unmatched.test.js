import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unmatched } from './unmatched.js';

test('each key before matches one equal key after, wherever it is; a further copy and a new key are unmatched', () => {
  assert.deepEqual(unmatched(['A', 'A', 'B'], ['A', 'C', 'B', 'A', 'B', 'A']), [false, true, false, false, true, true]);
  assert.deepEqual(unmatched([], ['A']), [true]);
  assert.deepEqual(unmatched(['A'], []), []);
});
