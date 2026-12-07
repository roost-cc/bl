/**
 * The records of `bl flow` (F-171 D3, Decision A3): entry records, box records with `use`,
 * `code_step`, `gate` and `arrows`, and the subflows each type reaches, depth-first and once.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { flowSetRecords } from './flow-records.js';
import { build, statusItem, step } from '../test/helpers/flow-fixture.js';

/**
 * Two types that reach the subflow `build`, which runs the subflow `check`. The story runs
 * `build` from two boxes, and a defined step whose step gate has two entries.
 */
const SET = build(
  {
    'flow-set.yaml': { max_box_visits: 20, gate_recheck_minutes: 15 },
    'steps.yaml': {
      defined_steps: { fixer: { use: 'work' } },
      step_gates: { build: ['1 == 1'], fixer: ['2 == 2'], work: ['3 == 3'] },
      subflows: {
        build: {
          start: 'compile',
          steps: {
            compile: { use: 'work', success: 'check', failure: { return: 'failure' } },
            check: { success: { status: 'built', return: 'success' }, failure: { return: 'failure' } },
          },
        },
        check: { start: 'lint', steps: { lint: { success: { return: 'success' }, failure: { return: 'failure' } } } },
      },
    },
    'story.yaml': {
      flows: {
        story: {
          statuses: { built: { gate: ['1 == 1', { condition: '2 == 2', class: 'expected' }] } },
          entries: { run: { from: ['draft'], start: 'build' }, fix: { from: ['built'], start: 'fixer' } },
          steps: {
            build: { success: { status: 'done', next: 'stop' }, failure: 'fixer' },
            fixer: { success: 'again', failure: 'stop' },
            again: { use: 'build', success: 'stop', failure: 'stop' },
          },
        },
      },
    },
    'task.yaml': {
      flows: {
        task: {
          statuses: { built: { gate: ['3 == 3'] } },
          entries: { run: { from: ['draft'], start: 'build' } },
          steps: { build: { success: 'stop', failure: 'stop' } },
        },
      },
    },
  },
  { work: step(), lint: step() },
  { 'story.yaml': statusItem(['draft', 'built'], ['done']), 'task.yaml': statusItem(['draft', 'built']) },
);

/** The records of the subflows `build` and `check`, as `type` reaches them. */
const subflowRecords = (/** @type {string} */ type, /** @type {string} */ builtGate) => [
  { type, flow: 'build', entry: 'start', start: 'compile' },
  {
    type,
    flow: 'build',
    box: 'compile',
    use: 'work',
    code_step: 'work',
    gate: '3 == 3',
    arrows: [
      { outcome: 'success', next: 'check' },
      { outcome: 'failure', return: 'failure' },
    ],
  },
  {
    type,
    flow: 'build',
    box: 'check',
    use: 'check',
    code_step: 'subflow',
    gate: '',
    arrows: [
      { outcome: 'success', status: 'built', status_gate: builtGate, return: 'success' },
      { outcome: 'failure', return: 'failure' },
    ],
  },
  { type, flow: 'check', entry: 'start', start: 'lint' },
  {
    type,
    flow: 'check',
    box: 'lint',
    use: 'lint',
    code_step: 'lint',
    gate: '',
    arrows: [
      { outcome: 'success', return: 'success' },
      { outcome: 'failure', return: 'failure' },
    ],
  },
];

const STORY = [
  { type: 'story', flow: 'story', entry: 'run', from: ['draft'], start: 'build' },
  { type: 'story', flow: 'story', entry: 'fix', from: ['built'], start: 'fixer' },
  {
    type: 'story',
    flow: 'story',
    box: 'build',
    use: 'build',
    code_step: 'subflow',
    gate: '1 == 1',
    arrows: [
      { outcome: 'success', status: 'done', status_gate: '', stop: true },
      { outcome: 'failure', next: 'fixer' },
    ],
  },
  {
    type: 'story',
    flow: 'story',
    box: 'fixer',
    use: 'fixer',
    code_step: 'work',
    gate: '(2 == 2) && (3 == 3)',
    arrows: [
      { outcome: 'success', next: 'again' },
      { outcome: 'failure', stop: true },
    ],
  },
  {
    type: 'story',
    flow: 'story',
    box: 'again',
    use: 'build',
    code_step: 'subflow',
    gate: '1 == 1',
    arrows: [
      { outcome: 'success', stop: true },
      { outcome: 'failure', stop: true },
    ],
  },
  ...subflowRecords('story', '(1 == 1) && (2 == 2)'),
];

const TASK = [
  { type: 'task', flow: 'task', entry: 'run', from: ['draft'], start: 'build' },
  {
    type: 'task',
    flow: 'task',
    box: 'build',
    use: 'build',
    code_step: 'subflow',
    gate: '1 == 1',
    arrows: [
      { outcome: 'success', stop: true },
      { outcome: 'failure', stop: true },
    ],
  },
  ...subflowRecords('task', '3 == 3'),
];

test("the records of one type: its entries, its boxes, then each subflow it reaches, depth-first and once, with status_gate from the type's flow", () => {
  assert.deepEqual(flowSetRecords(SET, 'story'), STORY);
  assert.deepEqual(flowSetRecords(SET, 'task'), TASK);
});

test('with no type, the records of every type in flow-set order; a shared subflow appears once per type', () => {
  assert.deepEqual(flowSetRecords(SET), [...STORY, ...TASK]);
});
