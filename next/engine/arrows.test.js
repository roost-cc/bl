// The arrows an outcome follows (F-156 D4), on the uTop flow set's story flow.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build, UTOP, UTOP_STEPS } from '../test/helpers/flow-fixture.js';
import { arrowsFrom, previousOf } from './arrows.js';

const story = build(UTOP, UTOP_STEPS).flows.story;

/** The walk of `outcome` from `box`, each arrow as its start, its outcome, its status and its next. */
const walk = (/** @type {string} */ box, /** @type {string} */ outcome) =>
  [...arrowsFrom(story, box, outcome)].map(({ from, outcome: followed, arrow }) => [
    from,
    followed,
    arrow && { status: arrow.status, next: arrow.next },
  ]);

test("a plain arrow to a step node is the walk's one arrow", () => {
  assert.deepEqual(walk('wait_implement', 'success'), [
    ['wait_implement', 'success', { status: undefined, next: 'implement' }],
  ]);
});

test("through each return node the walk goes on along the caller's arrow, to the step node after them", () => {
  assert.deepEqual(walk('deliver/self_check/self_review/findings_closed', 'success'), [
    [
      'deliver/self_check/self_review/findings_closed',
      'success',
      { status: undefined, next: 'deliver/self_check/self_review/_return_success' },
    ],
    [
      'deliver/self_check/self_review/_return_success',
      'success',
      { status: undefined, next: 'deliver/self_check/_return_success' },
    ],
    ['deliver/self_check/_return_success', 'success', { status: 'ready_for_review', next: 'deliver/open_pr' }],
  ]);
  // A return node of a failure follows the caller's failure arrow.
  assert.deepEqual(walk('peer_review/wait_peer_verify', 'failure'), [
    ['peer_review/wait_peer_verify', 'failure', { status: undefined, next: 'peer_review/_return_failure' }],
    ['peer_review/_return_failure', 'failure', { status: 'changes_requested', next: 'stop' }],
  ]);
});

test('the walk ends after an arrow to stop', () => {
  assert.deepEqual(walk('wait_implement', 'failure'), [
    ['wait_implement', 'failure', { status: undefined, next: 'stop' }],
  ]);
});

test('a missing arrow ends the walk with arrow undefined', () => {
  // prepare ends only with success, so it has no failure arrow.
  assert.deepEqual(walk('prepare', 'failure'), [['prepare', 'failure', undefined]]);
});

test('previousOf gives the subflow box for a return node, and the node itself for a step node', () => {
  assert.equal(previousOf(story, 'deliver/self_check/_return_success'), 'deliver/self_check');
  assert.equal(previousOf(story, 'deliver/self_check/self_review/_return_success'), 'deliver/self_check/self_review');
  assert.equal(previousOf(story, 'deliver/open_pr'), 'deliver/open_pr');
});
