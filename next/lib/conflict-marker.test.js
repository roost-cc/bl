import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ADDED_MARKER_LINE, MARKER_LINE } from './conflict-marker.js';

const LINES = [
  ['<<<<<<< ours', true],
  ['>>>>>>> theirs', true],
  ['<<<<<<<', true],
  ['>>>>>>>', true],
  ['=======', false],
  ['<<<<<<<< eight', false],
  ['>>>>>>>x', false],
  ['text <<<<<<< inside', false],
];

test('a marker line and an added marker line agree on every line (F-226 R1-1)', () => {
  for (const [line, marker] of LINES) {
    assert.equal(MARKER_LINE.test(`before\n${line}\nafter`), marker, `MARKER_LINE: ${line}`);
    assert.equal(ADDED_MARKER_LINE.test(`+before\n+${line}\n+after`), marker, `ADDED_MARKER_LINE: +${line}`);
    assert.equal(ADDED_MARKER_LINE.test(` ${line}\n-${line}`), false, `ADDED_MARKER_LINE: context or removed ${line}`);
  }
});
