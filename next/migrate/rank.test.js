import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rankChain } from './rank.js';

const STATUSES = { open: ['draft'], closed: ['done'] };
const NODES = {
  'F-9': { id: 'F-9', closed: false, statuses: STATUSES },
  S01: { id: 'S-1', closed: false, statuses: STATUSES },
  'F-3': { id: 'F-3', closed: true, statuses: STATUSES },
  'T-4': { id: 'T-4', closed: false, statuses: STATUSES },
};
const node = (id) => NODES[id];

test('the rank chain keeps the order, by the new ids, without the closed items', () => {
  assert.deepEqual(rankChain('- F-9\n- S01\n- F-3\n- T-4\n', node), {
    chain: ['F-9', 'S-1', 'T-4'],
    closed: 1,
    repeated: 0,
  });
  assert.deepEqual(rankChain('', node), { chain: [], closed: 0, repeated: 0 });
});

test('an item ranked twice keeps its first place, as today, and the repeat is counted', () => {
  assert.deepEqual(rankChain('- S01\n- F-9\n- S01\n- F-3\n- F-3\n', node), {
    chain: ['S-1', 'F-9'],
    closed: 2,
    repeated: 1,
  });
});

test('a priority.yaml that is not a list of ids is an error', () => {
  assert.throws(() => rankChain('top: F-9\n', node), /priority\.yaml is not a list of ids/);
  assert.throws(() => rankChain('- 12\n', node), /priority\.yaml is not a list of ids/);
});
