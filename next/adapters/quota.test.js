/**
 * The capacity rules of `next/adapters/quota.js` (F-154 D4): the `Capacity`
 * of quota windows, of a read that failed, and the bound of a window's
 * remaining part.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { remainingPercent, unknownCapacity, windowsCapacity } from './quota.js';

const at = (/** @type {number} */ hour) => new Date(Date.UTC(2030, 0, 1, hour)).toISOString();

test('windowsCapacity: no windows, or windows with quota left, are available', () => {
  for (const windows of [[], [{ name: 'a', remaining_percent: 1, resets_at: at(1) }]]) {
    assert.deepEqual(windowsCapacity(windows), { available: true, resets_at: null, message: null, windows });
  }
});

test('windowsCapacity: a used-up window is not available until the latest reset of the used-up windows', () => {
  const windows = [
    { name: '5h', remaining_percent: 0, resets_at: at(2) },
    { name: '7d', remaining_percent: -1, resets_at: at(5) },
    { name: 'open', remaining_percent: 50, resets_at: at(9) },
  ];
  assert.deepEqual(windowsCapacity(windows), {
    available: false,
    resets_at: at(5),
    message: 'no quota left in 5h, 7d',
    windows,
  });
});

test('windowsCapacity: a used-up window with no reset gives no reset', () => {
  const windows = [
    { name: '5h', remaining_percent: 0, resets_at: at(2) },
    { name: 'cap', remaining_percent: 0, resets_at: null },
  ];
  assert.equal(windowsCapacity(windows).resets_at, null);
  assert.equal(windowsCapacity(windows).available, false);
});

test('unknownCapacity is available, with the reason and no windows', () => {
  assert.deepEqual(unknownCapacity('no answer'), {
    available: true,
    resets_at: null,
    message: 'capacity unknown: no answer',
    windows: [],
  });
});

// [used, remaining]
const BOUNDS = [
  [-50, 100],
  [0, 100],
  [25.5, 74.5],
  [100, 0],
  [250, 0],
];

for (const [used, remaining] of BOUNDS) {
  test(`remainingPercent(${used}) is ${remaining}`, () => {
    assert.equal(remainingPercent(used), remaining);
  });
}
