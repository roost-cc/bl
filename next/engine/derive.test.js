/**
 * The checks of the flat flow and its derived statuses (F-139 D5; F-191 D2),
 * through `buildFlowSet`: missing arrows, statuses and entries against the
 * item definition, the two closed-status faults (D-768), and each arrow's
 * derived `from`, on the uTop flow set and on small flow sets. The arrow-target
 * faults (a `next` to no box, `stop` in a subflow, `return` in a flow, a
 * `return:` whose caller has no arrow, with and without a status) and a flow
 * with no item definition are `flow-set.js`'s, and `flow-set.test.js` tests
 * them.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build, faultLines, statusItem, step, UTOP, UTOP_STEPS } from '../test/helpers/flow-fixture.js';

test("on the uTop flow set, deliver's status arrows have the derived from of flow-config.md's table, for the story and the feature", () => {
  const set = build(UTOP, UTOP_STEPS);
  for (const type of ['story', 'feature']) {
    const nodes = set.flows[type].nodes;
    // self_check success → ready_for_review: in_review through the fix loop (peer_round_cap → fix → self_check).
    const selfCheck = nodes['deliver/self_check/_return_success'].arrows.success;
    assert.equal(selfCheck.status, 'ready_for_review', type);
    assert.deepEqual(selfCheck.from, ['in_progress', 'in_review'], type);
    const openPr = nodes['deliver/open_pr'].arrows.success;
    assert.equal(openPr.status, 'in_review', type);
    assert.deepEqual(openPr.from, ['ready_for_review'], type);
    const review = nodes['deliver/peer_review/_return_success'].arrows.success;
    assert.equal(review.status, 'ready_for_merge', type);
    assert.deepEqual(review.from, ['in_review'], type);
  }
});

const SETTINGS = { max_box_visits: 20, gate_recheck_minutes: 15 };
/** A small flow set: the story runs `work`, then the subflow `check`, which sets `checked`. */
const BASE = {
  'flow-set.yaml': SETTINGS,
  'check.yaml': {
    subflows: {
      check: {
        start: 'look',
        steps: { look: { success: { status: 'checked', return: 'success' }, failure: 'look' } },
      },
    },
  },
  'story.yaml': {
    flows: {
      story: {
        entries: { run: { from: ['draft'], start: 'work' }, drop: { from: ['draft', 'checked'], start: 'drop' } },
        steps: {
          work: { success: 'check', failure: 'stop' },
          check: { success: { status: 'done', next: 'stop' }, failure: 'stop' },
          drop: { use: 'work', success: { status: 'dropped', next: 'stop' }, failure: 'stop' },
          unused: { use: 'work', success: { status: 'draft', next: 'stop' }, failure: 'stop' },
        },
      },
    },
  },
};
/** The story's item definition: the statuses that `BASE` names. */
const ITEMS = { 'story.yaml': statusItem(['draft', 'checked'], ['done', 'dropped']) };
const STEPS = { work: step(), look: step() };
/** `BASE` with the story flow changed by `edit`, and `files` added. */
const withStory = (edit, files = {}) => ({
  ...BASE,
  'story.yaml': { flows: { story: edit(structuredClone(BASE['story.yaml'].flows.story)) } },
  ...files,
});

test("each arrow's from is the set of statuses that the walk from the entries carries to its node", () => {
  const story = build(BASE, STEPS, ITEMS).flows.story;
  const from = (id, outcome) => story.nodes[id].arrows[outcome].from;
  assert.deepEqual(from('work', 'success'), ['draft']);
  // The loop inside the subflow carries draft; the arrow with a status passes on only checked.
  assert.deepEqual(from('check/look', 'failure'), ['draft']);
  assert.deepEqual(from('check/look', 'success'), ['draft']);
  assert.deepEqual(from('check/_return_success', 'success'), ['checked']);
  assert.deepEqual(from('drop', 'success'), ['draft', 'checked']);
  // No entry reaches unused.
  assert.deepEqual(from('unused', 'success'), []);
});

test("an arrow's from is in the order of the item definition's statuses, open then closed, and the flow has no terminal", () => {
  const story = build(BASE, STEPS, { 'story.yaml': statusItem(['checked', 'draft'], ['done', 'dropped']) }).flows.story;
  assert.deepEqual(story.nodes.drop.arrows.success?.from, ['checked', 'draft']);
  assert.equal(Object.hasOwn(story, 'terminal'), false);
});

test('each fault of arrows, statuses and entries is one fault with the file and the path', () => {
  assert.doesNotThrow(() => build(BASE, STEPS, ITEMS));
  const cases = [
    // [what, files, item definitions, the `<file>: <path>: <rule>` of the fault]
    [
      'a missing arrow for an outcome the step can return',
      withStory((flow) => ({ ...flow, steps: { ...flow.steps, work: { success: 'check' } } })),
      ITEMS,
      'config/flows/story.yaml: /flows/story/steps/work: arrow',
    ],
    [
      'a status gate for a status that the item definition does not give',
      withStory((flow) => ({ ...flow, statuses: { gone: { gate: ['1 == 1'] } } })),
      ITEMS,
      'config/flows/story.yaml: /flows/story/statuses/gone: status',
    ],
    [
      'an arrow status that the item definition does not give',
      withStory((flow) => ({
        ...flow,
        steps: { ...flow.steps, check: { success: { status: 'gone', next: 'stop' }, failure: 'stop' } },
      })),
      ITEMS,
      'config/flows/story.yaml: /flows/story/steps/check/success/status: status',
    ],
    [
      "an arrow status in a subflow that the calling type's item definition does not give",
      withStory((flow) => ({ ...flow, entries: { run: flow.entries.run } })),
      { 'story.yaml': statusItem(['draft'], ['done', 'dropped']) },
      'config/flows/check.yaml: /subflows/check/steps/look/success/status: status',
    ],
    [
      'an entry from that the item definition does not give',
      withStory((flow) => ({ ...flow, entries: { ...flow.entries, run: { from: ['gone'], start: 'work' } } })),
      ITEMS,
      'config/flows/story.yaml: /flows/story/entries/run/from/0: status',
    ],
    [
      'an entry from that names a closed status',
      withStory((flow) => ({
        ...flow,
        entries: { ...flow.entries, redo: { from: ['draft', 'done'], start: 'work' } },
      })),
      ITEMS,
      'config/flows/story.yaml: /flows/story/entries/redo/from/1: status',
    ],
    [
      'an arrow that sets a closed status and goes on to a box',
      withStory((flow) => ({
        ...flow,
        steps: { ...flow.steps, work: { success: { status: 'done', next: 'check' }, failure: 'stop' } },
      })),
      ITEMS,
      'config/flows/story.yaml: /flows/story/steps/work/success/status: status',
    ],
    [
      'an entry start that is not a box',
      withStory((flow) => ({ ...flow, entries: { ...flow.entries, run: { from: ['draft'], start: 'gone' } } })),
      ITEMS,
      'config/flows/story.yaml: /flows/story/entries/run/start: entry',
    ],
  ];
  for (const [what, files, items, where] of cases) {
    const lines = faultLines(files, STEPS, items);
    assert.equal(lines.length, 1, `${what}:\n${lines.join('\n')}`);
    assert.ok(lines[0].startsWith(`${where}: `), `${what}: ${lines[0]}`);
  }
});

test('the closed-status faults name the status, and a subflow arrow that sets one and returns goes on to its return node (D-768)', () => {
  const files = {
    ...withStory((flow) => ({ ...flow, entries: { ...flow.entries, reopen: { from: ['dropped'], start: 'work' } } })),
    'check.yaml': {
      subflows: {
        check: { start: 'look', steps: { look: { success: { status: 'done', return: 'success' }, failure: 'look' } } },
      },
    },
  };
  assert.deepEqual(faultLines(files, STEPS, ITEMS), [
    "config/flows/check.yaml: /subflows/check/steps/look/success/status: status: the arrow sets the closed status 'done' and goes on to 'check/_return_success': a flow ends when the item closes (D-768)",
    "config/flows/story.yaml: /flows/story/entries/reopen/from/0: status: 'dropped' is closed: no entry starts on a closed item (D-768)",
  ]);
});

test('a status in a subflow is checked for every item type that calls it, and the fault names the type', () => {
  const task = {
    entries: { run: { from: ['draft'], start: 'check' } },
    steps: { check: { success: 'stop', failure: 'stop' } },
  };
  const lines = faultLines({ ...BASE, 'task.yaml': { flows: { task } } }, STEPS, ITEMS);
  assert.deepEqual(lines, [
    "config/flows/check.yaml: /subflows/check/steps/look/success/status: status: 'checked' is not a status of the item type 'task'",
  ]);
});
