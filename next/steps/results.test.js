// The result kinds of the agent step (F-142 D2, D3, Decisions A2 and A4): the schema places a kind
// needs, the id rule of new findings and the change.md block of a findings pass. The step's runs
// are in engine/agent-step.test.js, and the start check in steps/agent.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { answersBlock, findingsBlock, lacks, newFindings, RESULT_KINDS } from './results.js';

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

/** An answers schema whose answer has the properties `properties`. */
const answersSchema = (/** @type {Record<string, unknown>} */ properties) => ({
  type: 'object',
  required: ['outcome'],
  properties: {
    outcome: { enum: ['success', 'failure'] },
    answers: { type: 'array', items: { type: 'object', properties } },
  },
});

const ANSWER = { id: { type: 'string' }, answer: { enum: ['fixed', 'rejected'] }, reason: { type: 'string' } };

test('result: answers needs answers with an id, an answer enum and a reason, and refuses an enum that allows deferred', () => {
  const { needs, schemaFaults } = RESULT_KINDS.answers;
  assert.deepEqual(lacks(answersSchema(ANSWER), needs), []);
  assert.deepEqual(schemaFaults(answersSchema(ANSWER)), []);
  const { id: _i, reason: _r, ...noId } = ANSWER;
  assert.deepEqual(lacks(answersSchema({ ...noId, answer: { type: 'string' } }), needs), [
    '/properties/answers/items/properties/id',
    '/properties/answers/items/properties/answer/enum',
    '/properties/answers/items/properties/reason',
  ]);
  assert.deepEqual(lacks({ type: 'object', properties: {} }, needs), [
    '/properties/answers/items',
    '/properties/answers/items/properties/id',
    '/properties/answers/items/properties/answer/enum',
    '/properties/answers/items/properties/reason',
  ]);
  assert.deepEqual(schemaFaults(answersSchema({ ...ANSWER, answer: { enum: ['open', 'deferred'] } })), [
    "allows the answer 'deferred' at /properties/answers/items/properties/answer/enum, " +
      'and only the operator defers a finding (bl defer)',
  ]);
  assert.deepEqual(
    RESULT_KINDS.answers.faults(/** @type {any} */ ({ result: 'answers' }), /** @type {any} */ ({})),
    [],
  );
});

/** A writer that records the findings that `w.findings` makes from `held`, and each `w.change` block. */
function recordingWriter(/** @type {any[]} */ held) {
  /** @type {{ findings: any[]|null, blocks: string[], units: string[] }} */
  const wrote = { findings: null, blocks: [], units: [] };
  const w = /** @type {any} */ ({
    findings: (/** @type {string} */ unit, /** @type {(all: any[]) => any[]} */ edit) => {
      wrote.units.push(unit);
      wrote.findings = edit(held);
    },
    change: (/** @type {string} */ unit, /** @type {string} */ block) => {
      wrote.units.push(unit);
      wrote.blocks.push(block);
    },
  });
  return { w, wrote };
}

const HELD = [
  { id: 'R1-1', round: 1, category: 'Must fix', text: 'utc', file: 'footer.js', state: 'open' },
  { id: 'R1-2', round: 1, category: 'Should fix', text: 'empty list', file: '', state: 'open' },
  { id: 'R1-3', round: 1, category: 'Nit', text: 'imports', file: 'a.js', state: 'fixed' },
];

/** The context of a fix box of the unit F-1. */
const CTX = /** @type {any} */ ({ id: 'F-1', box: 'deliver/fix', record: { unit: 'F-1' } });

test("result: answers sets each given finding's state to its answer and adds one block, and names the answers it does not apply", () => {
  const result = {
    outcome: 'success',
    answers: [
      { id: 'R1-1', answer: 'fixed', reason: 'formats in UTC' },
      { id: 'R1-3', answer: 'rejected', reason: 'sorted' },
      { id: 'R1-2', answer: 'rejected', reason: 'never empty' },
    ],
  };
  const applied = RESULT_KINDS.answers.apply(CTX, /** @type {any} */ ({}), result, {}, ['R1-1', 'R1-2']);
  assert.deepEqual(applied.unanswered, []);
  assert.equal(applied.note, 'the answers to R1-3 were not applied: no open finding given to the step has that id');
  const { w, wrote } = recordingWriter(HELD);
  applied.write(w);
  assert.deepEqual(wrote.units, ['F-1', 'F-1']);
  assert.deepEqual(
    /** @type {any[]} */ (wrote.findings).map(({ id, state }) => `${id} ${state}`),
    ['R1-1 fixed', 'R1-2 rejected', 'R1-3 fixed'],
  );
  assert.deepEqual(wrote.blocks, [
    '## deliver/fix: answers\n\n- R1-1 → fixed: formats in UTC\n- R1-2 → rejected: never empty\n',
  ]);
});

test('result: answers gives the given ids that the result leaves unanswered, and writes nothing when it applies no answer', () => {
  const answers = RESULT_KINDS.answers;
  const one = answers.apply(
    CTX,
    /** @type {any} */ ({}),
    { answers: [{ id: 'R1-1', answer: 'fixed', reason: 'r' }] },
    {},
    ['R1-1', 'R1-2'],
  );
  assert.deepEqual(one.unanswered, ['R1-2']);
  assert.equal(one.note, undefined);
  const none = answers.apply(CTX, /** @type {any} */ ({}), { answers: [] }, {}, ['R1-2']);
  assert.deepEqual(none.unanswered, ['R1-2']);
  const { w, wrote } = recordingWriter(HELD);
  none.write(w);
  assert.deepEqual(wrote, { findings: null, blocks: [], units: [] });
});

test('the answers block has one bullet per answer: the id, the answer and the reason', () => {
  assert.equal(
    answersBlock('deliver/fix', [{ id: 'R2-1', answer: 'fixed', reason: 'the footer formats in UTC (3f1c2aa).' }]),
    '## deliver/fix: answers\n\n- R2-1 → fixed: the footer formats in UTC (3f1c2aa).\n',
  );
});
