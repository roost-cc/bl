import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recordOutcome } from './outcome.js';

/** A writer that keeps each log entry it is given, as `[id, entry]`. */
function logWriter() {
  /** @type {Array<[string, Record<string, unknown>]>} */
  const logged = [];
  const w = /** @type {import('../store/write.js').Writer} */ (
    /** @type {unknown} */ ({ log: (/** @type {string} */ id, /** @type {any} */ entry) => logged.push([id, entry]) })
  );
  return { w, logged };
}

test('recordOutcome stages one outcome entry by the operator in the item log, and gives it', () => {
  const { w, logged } = logWriter();
  const entry = recordOutcome(w, 'S-1', 'wait_implement', 'success', 'the interactive session (replay)');
  assert.deepEqual(logged, [['S-1', entry]]);
  const { at, ...rest } = entry;
  assert.match(at, /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual(rest, {
    event: 'outcome',
    box: 'wait_implement',
    outcome: 'success',
    note: 'the interactive session (replay)',
    by: 'operator',
  });
});

test('recordOutcome with no note writes an entry with no note', () => {
  for (const note of [undefined, null]) {
    const { w } = logWriter();
    assert.equal('note' in recordOutcome(w, 'S-1', 'wait_implement', 'failure', note), false, String(note));
  }
});
