import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dependencyEntries, metExpression } from './dependency.js';

const STORY = {
  open: ['draft', 'refined', 'in_progress', 'implemented', 'merged'],
  closed: ['done', 'superseded'],
};
const FEATURE = { open: ['draft', 'refined', 'approved', 'in_progress', 'merged'], closed: ['done', 'superseded'] };

/** Today's ids → the migrated items: S-01 is S-1, and F-9 and S-3 are closed. */
const NODES = {
  'S-01': { id: 'S-1', closed: false, statuses: STORY },
  'S-2': { id: 'S-2', closed: false, statuses: STORY },
  'S-3': { id: 'S-3', closed: true, statuses: STORY },
  'F-8': { id: 'F-8', closed: false, statuses: FEATURE },
  'F-9': { id: 'F-9', closed: true, statuses: FEATURE },
};
const node = (id) => NODES[id];

test('metExpression is true at until, at each later open status and at each closed status', () => {
  assert.equal(metExpression(STORY, 'implemented'), 'status in ["implemented", "merged", "done", "superseded"]');
  assert.equal(metExpression(STORY, 'done'), 'status in ["done", "superseded"]');
  assert.throws(() => metExpression(STORY, 'shipped'), /the blocker's type has no status shipped/);
});

test('an order hold gates in_progress, by the new ids', () => {
  const holds = [{ blocker: 'S-01', gate: 'order', unit: 'S-2', until: 'implemented' }];
  assert.deepEqual(dependencyEntries(holds, node), {
    entries: [
      {
        gated: 'S-2',
        status: 'in_progress',
        item: 'S-1',
        expression: 'status in ["implemented", "merged", "done", "superseded"]',
      },
    ],
    dropped: { closed: 0, merge: 0, wildcard: 0 },
  });
});

test('an in_refinement hold gates refined (Decision A6), and other gates stay', () => {
  const holds = [
    { blocker: 'F-9', gate: 'in_refinement', unit: 'S-2', until: 'done' },
    { blocker: 'S-2', gate: 'done', unit: 'F-8', until: 'done' },
  ];
  assert.deepEqual(
    dependencyEntries(holds, node).entries.map((e) => [e.gated, e.status, e.item]),
    [
      ['S-2', 'refined', 'F-9'],
      ['F-8', 'done', 'S-2'],
    ],
  );
});

test("'*' holds, merge holds and holds on closed items are dropped and counted", () => {
  const holds = [
    { blocker: 'S-2', gate: 'in_progress', unit: '*', until: 'done', active_when: { unit: 'F-8', status: 'done' } },
    { blocker: 'F-8:bl', gate: 'merge', unit: 'F-8:app', until: 'merged' },
    { blocker: 'S-2', gate: 'order', unit: 'S-3', until: 'implemented' },
    { blocker: 'S-2', gate: 'done', unit: 'F-9', until: 'done' },
  ];
  assert.deepEqual(dependencyEntries(holds, node), {
    entries: [],
    dropped: { closed: 2, merge: 1, wildcard: 1 },
  });
});

test('a hold whose until is no status of its blocker is an error that names the hold', () => {
  const holds = [{ blocker: 'S-2', gate: 'in_progress', unit: 'F-8', until: 'shipped' }];
  assert.throws(() => dependencyEntries(holds, node), /^Error: blockers\.json: S-2 holds F-8: .* no status shipped$/);
});
