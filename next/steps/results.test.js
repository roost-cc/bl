// The result kinds of the agent step (F-142 D2, D3, Decisions A2 and A4): the schema places a kind
// needs, the id rule of new findings and the change.md block of a findings pass. The step's runs
// are in engine/agent-step.test.js, and the start check in steps/agent.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findingsBlock, lacks, newFindings, RESULT_KINDS } from './results.js';

const CATEGORIES = ['Must fix', 'Should fix', 'Nit'];

/** A findings schema whose finding has the properties `properties`. */
const findingsSchema = (/** @type {Record<string, unknown>} */ properties) => ({
  type: 'object',
  required: ['outcome'],
  properties: {
    outcome: { enum: ['success', 'failure'] },
    findings: { type: 'array', items: { type: 'object', properties } },
  },
});

const FULL = { category: { enum: CATEGORIES }, text: { type: 'string' }, file: { type: 'string' } };

test('lacks gives each place of a findings schema that result: findings needs and the schema does not have', () => {
  const { needs } = RESULT_KINDS.findings;
  assert.deepEqual(lacks(findingsSchema(FULL), needs), []);
  assert.deepEqual(lacks(findingsSchema({ ...FULL, category: { type: 'string' } }), needs), [
    '/properties/findings/items/properties/category/enum',
  ]);
  assert.deepEqual(lacks(findingsSchema({ ...FULL, category: { enum: [] } }), needs), [
    '/properties/findings/items/properties/category/enum',
  ]);
  const { text: _t, file: _f, ...noText } = FULL;
  assert.deepEqual(lacks(findingsSchema(noText), needs), [
    '/properties/findings/items/properties/text',
    '/properties/findings/items/properties/file',
  ]);
  assert.deepEqual(lacks({ type: 'object', properties: { outcome: { enum: ['success'] } } }, needs), [
    '/properties/findings/items',
    '/properties/findings/items/properties/category/enum',
    '/properties/findings/items/properties/text',
    '/properties/findings/items/properties/file',
  ]);
});

/** A flow set whose one flow has an increment box that counts `counter`. */
const counting = (/** @type {string} */ counter) =>
  /** @type {any} */ ({
    flows: { story: { nodes: { round: { step: 'increment', with: { counter, threshold: 3 } } } } },
  });

test('result: findings faults a box with no round, and a round that no increment box counts', () => {
  const { faults } = RESULT_KINDS.findings;
  const args = /** @type {any} */ ({ result: 'findings', round: 'self_rounds' });
  assert.deepEqual(faults(args, counting('self_rounds')), []);
  assert.deepEqual(faults(args, counting('peer_rounds')), [
    "no increment box of the flow set counts the counter 'self_rounds' of round",
  ]);
  assert.deepEqual(faults({ ...args, round: undefined }, counting('self_rounds')), [
    'result: findings needs round, the counter of the review rounds',
  ]);
});

test('new findings of a round start at R<round>-1, and go on after the highest number of that round', () => {
  const given = [
    { category: 'Nit', text: 'name the constant', file: '' },
    { category: 'Must fix', text: 'the date uses the server time zone', file: 'footer.js' },
  ];
  const ids = (/** @type {any[]} */ all, /** @type {number} */ round) =>
    newFindings(all, round, given).map(({ id }) => id);
  assert.deepEqual(ids([], 1), ['R1-1', 'R1-2']);
  // Round 2 holds R2-1 and R2-3: the numbers go on after the highest; other rounds count for nothing.
  const all = /** @type {any[]} */ (
    [
      ['R1-7', 1],
      ['R2-3', 2],
      ['R2-1', 2],
    ].map(([id, round]) => ({ id, round, category: 'Nit', text: 't', file: '', state: 'fixed' }))
  );
  assert.deepEqual(ids(all, 2), ['R2-4', 'R2-5']);
  assert.deepEqual(ids(all, 3), ['R3-1', 'R3-2']);
  assert.deepEqual(newFindings([], 1, given.slice(1)), [
    {
      id: 'R1-1',
      round: 1,
      category: 'Must fix',
      text: 'the date uses the server time zone',
      file: 'footer.js',
      state: 'open',
    },
  ]);
});

test('the findings block has one heading per category with findings, in enum order, and a file only when given', () => {
  const added = newFindings([], 2, [
    { category: 'Nit', text: 'name the constant', file: '' },
    { category: 'Must fix', text: 'the date uses the server time zone', file: 'footer.js' },
    { category: 'Nit', text: 'sort the imports', file: 'a.js' },
  ]);
  assert.equal(
    findingsBlock(2, 'deliver/peer_review/peer_correctness', added, CATEGORIES),
    [
      '## Round 2: deliver/peer_review/peer_correctness',
      '',
      '### Must fix',
      '',
      '- R2-2 `footer.js`: the date uses the server time zone',
      '',
      '### Nit',
      '',
      '- R2-1: name the constant',
      '- R2-3 `a.js`: sort the imports',
      '',
    ].join('\n'),
  );
});
