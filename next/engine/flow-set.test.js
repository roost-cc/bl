/**
 * `buildFlowSet`: names across the flow set, boxes, step gates, flattening
 * with return nodes, and entry gates, on the uTop flow set and on small flow
 * sets.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigurationFaults } from '../config/check.js';
import { STEPS } from '../steps/index.js';
import { build, faultLines, statusItem, step, UTOP, UTOP_STEPS } from '../test/helpers/flow-fixture.js';
import { taskListSections } from './flow-set.js';

/** A node's arrows without their sources: outcome → `{ status?, next }` or `null`. */
const arrowsOf = (node) =>
  Object.fromEntries(
    Object.entries(node.arrows).map(([outcome, arrow]) => [
      outcome,
      arrow === null ? null : { ...(arrow.status === undefined ? {} : { status: arrow.status }), next: arrow.next },
    ]),
  );

const SETTINGS = { max_box_visits: 20, gate_recheck_minutes: 15 };

test('the uTop flow set gives a flat flow per item type, with box paths and return nodes, and no fault', () => {
  const set = build(UTOP, UTOP_STEPS);
  assert.deepEqual(Object.keys(set.flows).sort(), ['batch', 'feature', 'story', 'task']);
  assert.equal(set.maxBoxVisits, 20);
  assert.equal(set.gateRecheckMinutes, 15);

  const story = set.flows.story;
  // The item definition gives initial, the statuses and the properties.
  assert.deepEqual(Object.keys(story).sort(), ['conditions', 'entries', 'nodes', 'source', 'statuses']);
  const verify = story.nodes['deliver/self_check/self_review/self_verify'];
  assert.equal(verify.kind, 'step');
  assert.equal(verify.step, 'agent');
  assert.deepEqual(verify.after, ['worktree_unchanged()']);
  assert.deepEqual(verify.outcomes, ['success', 'failure']);
  assert.deepEqual(arrowsOf(verify), {
    success: { next: 'deliver/self_check/self_review/findings_closed' },
    failure: { next: 'deliver/self_check/self_review/notify_self_verify' },
  });
  assert.ok(verify.source.file.endsWith('/config/flows/self_review.yaml'));
  assert.equal(verify.source.path, '/subflows/self_review/steps/self_verify');

  // deliver's peer_review returns success with ready_for_merge, then deliver returns to the story's stop.
  assert.deepEqual(arrowsOf(story.nodes['deliver/peer_review/_return_success']), {
    success: { status: 'ready_for_merge', next: 'deliver/_return_success' },
  });
  const done = story.nodes['deliver/_return_success'];
  assert.equal(done.kind, 'return');
  assert.equal(done.step, null);
  assert.deepEqual(done.outcomes, ['success']);
  assert.deepEqual(arrowsOf(done), { success: { next: 'stop' } });
  // An arrow to a subflow box goes to the node it enters.
  assert.deepEqual(arrowsOf(story.nodes.in_unit), {
    success: { next: 'deliver_child/self_check/test_unit' },
    failure: { next: 'deliver/self_check/test_unit' },
  });
  assert.deepEqual(arrowsOf(story.nodes['deliver/fix']).success, { next: 'deliver/self_check/test_unit' });
  // An entry's start is the node its box enters.
  assert.equal(story.entries.fix.start, 'fix_round/fix');
  assert.equal(story.entries.run.start, 'prepare');
  assert.deepEqual(story.entries.run.from, ['refined']);
  // Every arrow goes to a node or to stop.
  for (const [type, flow] of Object.entries(set.flows)) {
    for (const [id, node] of Object.entries(flow.nodes)) {
      for (const arrow of Object.values(node.arrows)) {
        assert.ok(arrow.next === 'stop' || Object.hasOwn(flow.nodes, arrow.next), `${type} ${id} → ${arrow.next}`);
      }
    }
  }
});

test('a box under another name runs that defined step with its gate; a code step with step_gates gives its gate to every box that uses it', () => {
  const set = build(UTOP, UTOP_STEPS);
  const AGENT = [{ condition: 'has_capacity()', class: 'expected' }];
  // merge_unit's fix_resolution_test runs the defined step fix_test_failure under another name.
  const under = set.flows.story.nodes['merge_unit/fix_resolution_test'];
  assert.equal(under.step, 'agent');
  assert.equal(under.with.prompt, 'fix-test-failure.md');
  assert.deepEqual(under.after, ['worktree_clean()']);
  assert.deepEqual(under.gate, AGENT);
  // implement has step_gates of its own, then agent's.
  assert.deepEqual(set.flows.story.nodes.implement.gate, [
    { condition: 'sections["Escalation"] == "None."', class: 'needs_operator_action' },
    ...AGENT,
  ]);
  // A box that runs a code step inline carries no defined step's gate.
  assert.deepEqual(set.flows.story.nodes.notify_implement.gate, []);

  // A small set: a defined step under another name, and an inline box of a code step with step_gates.
  const small = build(
    {
      'flow-set.yaml': SETTINGS,
      'steps.yaml': {
        defined_steps: { fix_it: { use: 'agent', with: { prompt: 'fix.md' } } },
        step_gates: { fix_it: ['1 == 1'], agent: ['2 == 2'] },
      },
      'story.yaml': {
        flows: {
          story: {
            steps: {
              fix_again: { use: 'fix_it', success: 'ask', failure: 'stop' },
              ask: { use: 'agent', with: { prompt: 'ask.md' }, success: 'stop', failure: 'stop' },
            },
          },
        },
      },
    },
    { agent: step({}) },
  );
  const nodes = small.flows.story.nodes;
  assert.deepEqual(nodes.fix_again.gate, ['1 == 1', '2 == 2']);
  assert.deepEqual(nodes.fix_again.with, { prompt: 'fix.md' });
  assert.deepEqual(nodes.ask.gate, ['2 == 2']);
  assert.deepEqual(nodes.ask.with, { prompt: 'ask.md' });
});

test('a step_gates entry for a subflow is an entry gate on its first node only, outermost first', () => {
  const files = {
    ...UTOP,
    'defined-steps.yaml': UTOP['defined-steps.yaml'].replace(
      'step_gates:\n',
      "step_gates:\n  self_check: ['1 == 1']\n",
    ),
  };
  const set = build(files, UTOP_STEPS);
  for (const prefix of ['deliver/self_check', 'deliver_child/self_check', 'fix_round/self_check']) {
    const nodes = set.flows.story.nodes;
    const first = nodes[`${prefix}/test_unit`];
    assert.deepEqual(first.entryGates, [{ subflow: prefix, gate: ['1 == 1'] }]);
    assert.ok(!first.gate.includes('1 == 1'));
    for (const [id, node] of Object.entries(nodes)) {
      if (id.startsWith(`${prefix}/`) && id !== `${prefix}/test_unit`) assert.deepEqual(node.entryGates, [], id);
    }
  }
  assert.deepEqual(set.flows.story.nodes.implement.entryGates, []);

  // A subflow whose first box is another subflow box: both entry gates, outermost first.
  const nested = build(
    {
      'flow-set.yaml': SETTINGS,
      'flows.yaml': {
        step_gates: { outer: ['1 == 1'], inner: ['2 == 2'], a: ['3 == 3'] },
        subflows: {
          outer: {
            start: 'inner',
            steps: { inner: { success: { return: 'success' }, failure: { return: 'failure' } } },
          },
          inner: { start: 'a', steps: { a: { success: 'a', failure: { return: 'failure' } } } },
        },
        flows: {
          story: { steps: { outer: { success: 'stop', failure: 'stop' } } },
        },
      },
    },
    { a: step() },
  );
  const a = nested.flows.story.nodes['outer/inner/a'];
  assert.deepEqual(a.entryGates, [
    { subflow: 'outer', gate: ['1 == 1'] },
    { subflow: 'outer/inner', gate: ['2 == 2'] },
  ]);
  assert.deepEqual(a.gate, ['3 == 3']);
  // The loop back to a goes to the node itself; the runner does not check the entry gates on it.
  assert.deepEqual(arrowsOf(a).success, { next: 'outer/inner/a' });
});

test('the flow set gives the levels: a flow with its configured entries, a subflow box run with its step_gates as gate', () => {
  const set = build(
    {
      'flow-set.yaml': SETTINGS,
      'flows.yaml': {
        step_gates: { outer: ['1 == 1'], a: ['3 == 3'] },
        subflows: {
          outer: {
            start: 'inner',
            steps: { inner: { success: { return: 'success' }, failure: { return: 'failure' } } },
          },
          inner: { start: 'a', steps: { a: { success: { return: 'success' }, failure: { return: 'failure' } } } },
        },
        flows: {
          story: {
            entries: { run: { from: ['draft'], start: 'outer' } },
            steps: { outer: { success: 'stop', failure: 'stop' } },
          },
        },
      },
    },
    { a: step() },
  );
  assert.deepEqual(Object.keys(set.levels.flows), ['story']);
  assert.deepEqual(Object.keys(set.levels.subflows), ['outer', 'inner']);
  const story = set.levels.flows.story;
  assert.equal(story.kind, 'flow');
  assert.deepEqual(story.entries, { run: { from: ['draft'], start: 'outer' } });
  assert.deepEqual(/** @type {any} */ (story.boxes.get('outer')).run, {
    kind: 'subflow',
    subflow: 'outer',
    gate: ['1 == 1'],
  });
  const outer = set.levels.subflows.outer;
  assert.equal(outer.entries, undefined);
  assert.equal(outer.start, 'inner');
  assert.deepEqual(/** @type {any} */ (outer.boxes.get('inner')).run, { kind: 'subflow', subflow: 'inner', gate: [] });
  assert.deepEqual(/** @type {any} */ (set.levels.subflows.inner.boxes.get('a')).run.gate, ['3 == 3']);
});

/**
 * One case of how a `return:` is flattened: the subflow `build` (boxes
 * `compile` and `test`) as `subflow` gives it, called from the story's box
 * `build` with `caller`'s arrows.
 */
function returnCase(subflow, caller, extra = {}) {
  return {
    'flow-set.yaml': SETTINGS,
    'build.yaml': { subflows: { build: { start: 'compile', steps: subflow } } },
    'story.yaml': {
      flows: {
        story: {
          steps: { build: caller, open_pr: { success: 'stop', failure: 'stop' } },
        },
      },
    },
    ...extra,
  };
}
const CODE = { compile: step(), test: step(), open_pr: step() };
const COMPILE = { success: 'test', failure: { return: 'failure' } };

test('the eight cases of a return: and its caller give the flat graph or the fault that each case expects', () => {
  const nodesOf = (files) => build(files, CODE).flows.story.nodes;
  const failureToStop = { success: 'open_pr', failure: 'stop' };

  // 1. return; the caller has an arrow.
  let nodes = nodesOf(
    returnCase({ compile: COMPILE, test: { success: { return: 'success' }, failure: 'compile' } }, failureToStop),
  );
  assert.deepEqual(arrowsOf(nodes['build/test']).success, { next: 'build/_return_success' });
  assert.deepEqual(arrowsOf(nodes['build/_return_success']), { success: { next: 'open_pr' } });
  assert.equal(nodes['build/_return_success'].kind, 'return');
  assert.deepEqual(arrowsOf(nodes.open_pr), { success: { next: 'stop' }, failure: { next: 'stop' } });
  assert.equal(nodes.build, undefined, 'a subflow box is no node');

  // 2. a status inside only.
  nodes = nodesOf(
    returnCase(
      { compile: COMPILE, test: { success: { status: 'implemented', return: 'success' }, failure: 'compile' } },
      failureToStop,
    ),
  );
  assert.deepEqual(arrowsOf(nodes['build/test']).success, { status: 'implemented', next: 'build/_return_success' });
  assert.deepEqual(arrowsOf(nodes['build/_return_success']), { success: { next: 'open_pr' } });

  // 3. a status on the caller only.
  nodes = nodesOf(
    returnCase(
      { compile: COMPILE, test: { success: { return: 'success' }, failure: 'compile' } },
      { success: { status: 'ready_for_merge', next: 'open_pr' }, failure: 'stop' },
    ),
  );
  assert.deepEqual(arrowsOf(nodes['build/test']).success, { next: 'build/_return_success' });
  assert.deepEqual(arrowsOf(nodes['build/_return_success']), {
    success: { status: 'ready_for_merge', next: 'open_pr' },
  });

  // 4. a status on both: one transition on the way in, one on the way out.
  nodes = nodesOf(
    returnCase(
      { compile: COMPILE, test: { success: { status: 'implemented', return: 'success' }, failure: 'compile' } },
      { success: { status: 'ready_for_merge', next: 'open_pr' }, failure: 'stop' },
    ),
  );
  assert.deepEqual(arrowsOf(nodes['build/test']).success, { status: 'implemented', next: 'build/_return_success' });
  assert.deepEqual(arrowsOf(nodes['build/_return_success']), {
    success: { status: 'ready_for_merge', next: 'open_pr' },
  });

  // 5. return; the caller has no arrow: the arrow counts as missing, and is refused at the arrow.
  let lines = faultLines(
    returnCase(
      { compile: COMPILE, test: { success: { return: 'success' }, failure: 'compile' } },
      { success: 'open_pr' },
    ),
    CODE,
  );
  assert.deepEqual(lines, [
    "config/flows/build.yaml: /subflows/build/steps/compile/failure: arrow: return: failure goes to the box 'build' that runs 'build', which has no failure arrow",
  ]);

  // 6. as 5, with a status: refused at load, at the arrow that sets the status.
  lines = faultLines(
    returnCase(
      {
        compile: { success: 'test', failure: { status: 'blocked', return: 'failure' } },
        test: { success: { return: 'success' }, failure: 'compile' },
      },
      { success: 'open_pr' },
    ),
    CODE,
  );
  assert.deepEqual(lines, [
    "config/flows/build.yaml: /subflows/build/steps/compile/failure: arrow: return: failure sets a status, but goes to the box 'build' that runs 'build', which has no failure arrow",
  ]);

  // 7. no arrow inside: test has no failure arrow, a missing arrow (derive.js).
  lines = faultLines(returnCase({ compile: COMPILE, test: { success: { return: 'success' } } }, failureToStop), CODE);
  assert.deepEqual(lines, [
    "config/flows/build.yaml: /subflows/build/steps/test: arrow: no failure arrow: the step 'test' can end with failure",
  ]);

  // 8. two levels: deliver calls build, and the story calls deliver.
  const two = build(
    {
      'flow-set.yaml': SETTINGS,
      'build.yaml': {
        subflows: {
          build: {
            start: 'compile',
            steps: { compile: COMPILE, test: { success: { return: 'success' }, failure: 'compile' } },
          },
        },
      },
      'deliver.yaml': {
        subflows: {
          deliver: {
            start: 'build',
            steps: { build: { success: { return: 'success' }, failure: { return: 'failure' } } },
          },
        },
      },
      'story.yaml': {
        flows: {
          story: {
            steps: { deliver: { success: 'stop', failure: 'stop' } },
          },
        },
      },
    },
    CODE,
  ).flows.story.nodes;
  assert.deepEqual(arrowsOf(two['deliver/build/test']).success, { next: 'deliver/build/_return_success' });
  assert.deepEqual(arrowsOf(two['deliver/build/_return_success']), { success: { next: 'deliver/_return_success' } });
  assert.deepEqual(arrowsOf(two['deliver/_return_success']), { success: { next: 'stop' } });
  assert.deepEqual(Object.keys(two).sort(), [
    'deliver/_return_failure',
    'deliver/_return_success',
    'deliver/build/_return_failure',
    'deliver/build/_return_success',
    'deliver/build/compile',
    'deliver/build/test',
  ]);
});

/** A valid small flow set: the story flow runs the code step `work`, then `count`. */
const BASE = {
  'flow-set.yaml': SETTINGS,
  'story.yaml': {
    flows: {
      story: {
        entries: { run: { from: ['draft'], start: 'work' } },
        steps: {
          work: { success: 'tally', failure: 'stop' },
          tally: {
            use: 'count',
            with: { counter: 'rounds' },
            success: { status: 'done', next: 'stop' },
            failure: 'stop',
          },
        },
      },
    },
  },
};
const COUNTER = {
  type: 'object',
  additionalProperties: false,
  required: ['counter'],
  properties: { counter: { type: 'string' } },
};
const BASE_STEPS = { work: step(), count: step(COUNTER) };
/** `BASE` with the story flow's steps changed by `edit`, and `files` added. */
const withSteps = (edit, files = {}) => ({
  ...BASE,
  'story.yaml': {
    flows: { story: { ...BASE['story.yaml'].flows.story, steps: edit(BASE['story.yaml'].flows.story.steps) } },
  },
  ...files,
});
/** The story's steps with `work` going on to the box `call`, which runs the subflow `one` under another name. */
const callOne = (s) => ({
  ...s,
  work: { success: 'call', failure: 'stop' },
  call: { use: 'one', success: 'tally', failure: 'stop' },
});

/** A story item definition with the status `stop`, so 'stop as a status name' gives only the reserved-name fault. */
const STOP_ITEMS = { 'story.yaml': statusItem(['draft', 'stop'], ['done']) };

test('each fault of names, settings, boxes, with: and subflow calls is one fault with the file and the path', () => {
  assert.doesNotThrow(() => build(BASE, BASE_STEPS));
  const sub = (start, steps) => ({ start, steps });
  const cases = [
    // [what, files, catalogue, the `<file>: <path>: <rule>` of the fault]
    [
      'a subflow in two files',
      withSteps((s) => s, {
        'a.yaml': { subflows: { review: sub('work', { work: { success: { return: 'success' } } }) } },
        'b.yaml': { subflows: { review: sub('work', { work: { success: { return: 'success' } } }) } },
      }),
      BASE_STEPS,
      'config/flows/b.yaml: /subflows/review: name',
    ],
    [
      'a defined step in two files',
      withSteps((s) => s, {
        'a.yaml': { defined_steps: { again: { use: 'work' } } },
        'b.yaml': { defined_steps: { again: { use: 'work' } } },
      }),
      BASE_STEPS,
      'config/flows/b.yaml: /defined_steps/again: name',
    ],
    [
      'a flow in two files',
      withSteps((s) => s, { 'a.yaml': { flows: { story: {} } } }),
      BASE_STEPS,
      'config/flows/story.yaml: /flows/story: name',
    ],
    [
      'a defined step with the name of a code step',
      withSteps((s) => s, { 'steps.yaml': { defined_steps: { work: { use: 'count', with: { counter: 'x' } } } } }),
      BASE_STEPS,
      'config/flows/steps.yaml: /defined_steps/work: name',
    ],
    [
      'a subflow with the name of a defined step',
      withSteps((s) => s, {
        'steps.yaml': {
          defined_steps: { review: { use: 'work' } },
          subflows: { review: sub('work', { work: { success: { return: 'success' } } }) },
        },
      }),
      BASE_STEPS,
      'config/flows/steps.yaml: /subflows/review: name',
    ],
    [
      'stop as a box name',
      withSteps((s) => ({ ...s, stop: { use: 'work', success: 'stop', failure: 'stop' } })),
      BASE_STEPS,
      'config/flows/story.yaml: /flows/story/steps/stop: name',
    ],
    [
      'stop as a status name',
      {
        ...BASE,
        'story.yaml': {
          flows: { story: { ...BASE['story.yaml'].flows.story, statuses: { stop: { gate: ['1 == 1'] } } } },
        },
      },
      BASE_STEPS,
      'config/flows/story.yaml: /flows/story/statuses/stop: name',
    ],
    [
      'step_gates for one step in two files',
      withSteps((s) => s, {
        'a.yaml': { step_gates: { work: ['1 == 1'] } },
        'b.yaml': { step_gates: { work: ['2 == 2'] } },
      }),
      BASE_STEPS,
      'config/flows/b.yaml: /step_gates/work: name',
    ],
    [
      'step_gates for a name that is no step',
      withSteps((s) => s, { 'a.yaml': { step_gates: { nothing: ['1 == 1'] } } }),
      BASE_STEPS,
      'config/flows/a.yaml: /step_gates/nothing: step_gates',
    ],
    [
      'no max_box_visits',
      { ...BASE, 'flow-set.yaml': { gate_recheck_minutes: 15 } },
      BASE_STEPS,
      'config/flows: /max_box_visits: setting',
    ],
    [
      'gate_recheck_minutes in two files',
      withSteps((s) => s, { 'more.yaml': { gate_recheck_minutes: 5 } }),
      BASE_STEPS,
      'config/flows/more.yaml: /gate_recheck_minutes: setting',
    ],
    [
      'a box name that resolves to nothing',
      withSteps((s) => ({ ...s, work: { success: 'nothing', failure: 'stop' }, nothing: { success: 'stop' } })),
      BASE_STEPS,
      'config/flows/story.yaml: /flows/story/steps/nothing: box',
    ],
    [
      'a use: that names nothing',
      withSteps((s) => ({ ...s, tally: { use: 'nothing', success: 'stop', failure: 'stop' } })),
      BASE_STEPS,
      'config/flows/story.yaml: /flows/story/steps/tally/use: box',
    ],
    [
      'an inline box that shares a resolvable name',
      withSteps((s) => ({ ...s, work: { use: 'count', with: { counter: 'x' }, success: 'tally', failure: 'stop' } })),
      BASE_STEPS,
      'config/flows/story.yaml: /flows/story/steps/work: box',
    ],
    [
      'a box with with: and no use:',
      withSteps((s) => ({ ...s, work: { ...s.work, with: { counter: 'x' } } })),
      BASE_STEPS,
      'config/flows/story.yaml: /flows/story/steps/work/with: box',
    ],
    [
      'an inline box whose use: names a defined step',
      withSteps((s) => ({ ...s, tally: { use: 'again', with: { counter: 'x' }, success: 'stop', failure: 'stop' } }), {
        'steps.yaml': { defined_steps: { again: { use: 'work' } } },
      }),
      BASE_STEPS,
      'config/flows/story.yaml: /flows/story/steps/tally/use: box',
    ],
    [
      'a with: that fails its step schema, inline',
      withSteps((s) => ({ ...s, tally: { ...s.tally, with: { counter: 3 } } })),
      BASE_STEPS,
      'config/flows/story.yaml: /flows/story/steps/tally/with/counter: type',
    ],
    [
      'a with: that fails its step schema, in a defined step',
      withSteps((s) => ({ ...s, tally: { use: 'again', success: 'stop', failure: 'stop' } }), {
        'steps.yaml': { defined_steps: { again: { use: 'count', with: {} } } },
      }),
      BASE_STEPS,
      'config/flows/steps.yaml: /defined_steps/again/with/counter: required',
    ],
    [
      'a with: for a step that takes none',
      withSteps((s) => s, { 'steps.yaml': { defined_steps: { again: { use: 'work', with: { x: 1 } } } } }),
      BASE_STEPS,
      'config/flows/steps.yaml: /defined_steps/again/with: with',
    ],
    [
      'a defined step whose use: names no code step',
      withSteps((s) => s, { 'steps.yaml': { defined_steps: { again: { use: 'nothing' } } } }),
      BASE_STEPS,
      'config/flows/steps.yaml: /defined_steps/again/use: step',
    ],
    [
      'a subflow that calls itself through another',
      withSteps(callOne, {
        'one.yaml': {
          subflows: { one: sub('two', { two: { success: { return: 'success' }, failure: { return: 'failure' } } }) },
        },
        'two.yaml': {
          subflows: { two: sub('one', { one: { success: { return: 'success' }, failure: { return: 'failure' } } }) },
        },
      }),
      BASE_STEPS,
      'config/flows/two.yaml: /subflows/two/steps/one: subflow',
    ],
    [
      'a subflow that calls itself directly',
      withSteps(callOne, {
        'one.yaml': {
          subflows: { one: sub('one', { one: { success: { return: 'success' }, failure: { return: 'failure' } } }) },
        },
      }),
      BASE_STEPS,
      'config/flows/one.yaml: /subflows/one/steps/one: subflow',
    ],
    [
      'a subflow whose start names no box',
      withSteps(callOne, {
        'one.yaml': {
          subflows: {
            one: sub('nothing', { work: { success: { return: 'success' }, failure: { return: 'failure' } } }),
          },
        },
      }),
      BASE_STEPS,
      'config/flows/one.yaml: /subflows/one/start: subflow',
    ],
    [
      'an arrow to a box that does not exist',
      withSteps((s) => ({ ...s, work: { success: 'nothing', failure: 'stop' } })),
      BASE_STEPS,
      'config/flows/story.yaml: /flows/story/steps/work/success: arrow',
    ],
    [
      'stop inside a subflow',
      withSteps(callOne, {
        'one.yaml': {
          subflows: { one: sub('work', { work: { success: { next: 'stop' }, failure: { return: 'failure' } } }) },
        },
      }),
      BASE_STEPS,
      'config/flows/one.yaml: /subflows/one/steps/work/success/next: arrow',
    ],
    [
      'return inside a flow',
      withSteps((s) => ({ ...s, work: { success: { return: 'success' }, failure: 'stop' } })),
      BASE_STEPS,
      'config/flows/story.yaml: /flows/story/steps/work/success/return: arrow',
    ],
  ];
  for (const [what, files, catalogue, where] of cases) {
    const lines = faultLines(files, catalogue, STOP_ITEMS);
    assert.equal(lines.length, 1, `${what}:\n${lines.join('\n')}`);
    assert.ok(lines[0].startsWith(`${where}: `), `${what}: ${lines[0]}`);
  }
});

test('buildFlowSet_rejects_cross_kind_duplicates_and_reserved_code_step', () => {
  const flow = {};
  // The item definitions of the flows review and work, so each case gives its one fault.
  const items = { 'review.yaml': statusItem(['draft']), 'work.yaml': statusItem(['draft']) };
  const sub = { start: 'work', steps: { work: { success: { return: 'success' }, failure: { return: 'failure' } } } };
  const cases = [
    // [what, files, catalogue, the `<file>: <path>: <rule>` of the fault]
    [
      'a flow and a subflow, in two files',
      withSteps((s) => s, { 'a.yaml': { flows: { review: flow } }, 'b.yaml': { subflows: { review: sub } } }),
      BASE_STEPS,
      'config/flows/b.yaml: /subflows/review: name',
    ],
    [
      'a flow and a defined step, in two files',
      withSteps((s) => s, {
        'a.yaml': { flows: { review: flow } },
        'b.yaml': { defined_steps: { review: { use: 'work' } } },
      }),
      BASE_STEPS,
      'config/flows/b.yaml: /defined_steps/review: name',
    ],
    [
      'a flow and a code step',
      withSteps((s) => s, { 'a.yaml': { flows: { work: flow } } }),
      BASE_STEPS,
      'config/flows/a.yaml: /flows/work: name',
    ],
    [
      'a subflow and a defined step, in two files',
      withSteps((s) => s, {
        'a.yaml': { subflows: { review: sub } },
        'b.yaml': { defined_steps: { review: { use: 'work' } } },
      }),
      BASE_STEPS,
      'config/flows/a.yaml: /subflows/review: name',
    ],
    [
      'a subflow and a code step',
      withSteps((s) => s, { 'a.yaml': { subflows: { work: sub } } }),
      BASE_STEPS,
      'config/flows/a.yaml: /subflows/work: name',
    ],
    ['a code step named stop', BASE, { ...BASE_STEPS, stop: step() }, 'config/flows: : name'],
  ];
  for (const [what, files, catalogue, where] of cases) {
    const lines = faultLines(files, catalogue, items);
    assert.equal(lines.length, 1, `${what}:\n${lines.join('\n')}`);
    assert.ok(lines[0].startsWith(`${where}: `), `${what}: ${lines[0]}`);
  }
});

test('buildFlowSet_rejects_missing_required_with_in_every_box_form', () => {
  const cases = [
    // [what, files, the `<file>: <path>: <rule>` of the fault]
    [
      'a box that runs the code step of its name',
      withSteps(() => ({ work: { success: 'count', failure: 'stop' }, count: { success: 'stop', failure: 'stop' } })),
      'config/flows/story.yaml: /flows/story/steps/count: type',
    ],
    [
      'an inline box with use: and no with:',
      withSteps((s) => ({ ...s, tally: { use: 'count', success: 'stop', failure: 'stop' } })),
      'config/flows/story.yaml: /flows/story/steps/tally: type',
    ],
    [
      'a box that runs a defined step of its name',
      withSteps((s) => ({ ...s, tally: { success: 'stop', failure: 'stop' } }), {
        'steps.yaml': { defined_steps: { tally: { use: 'count' } } },
      }),
      'config/flows/steps.yaml: /defined_steps/tally: type',
    ],
    [
      'a box that runs a defined step under another name',
      withSteps((s) => ({ ...s, tally: { use: 'again', success: 'stop', failure: 'stop' } }), {
        'steps.yaml': { defined_steps: { again: { use: 'count' } } },
      }),
      'config/flows/steps.yaml: /defined_steps/again: type',
    ],
  ];
  for (const [what, files, where] of cases) {
    const lines = faultLines(files, BASE_STEPS);
    assert.equal(lines.length, 1, `${what}:\n${lines.join('\n')}`);
    assert.ok(lines[0].startsWith(`${where}: `), `${what}: ${lines[0]}`);
  }
  // A step whose schema takes the omitted with: (null) passes in every form.
  const any = { ...BASE_STEPS, count: step({}) };
  for (const [what, files] of cases) assert.doesNotThrow(() => build(files, any), what);
});

test('a flow whose type has no item definition is a fault at the flow, and its statuses are not checked', () => {
  const chore = {
    statuses: { shut: { gate: ['1 == 1'] } },
    entries: { run: { from: ['open'], start: 'work' } },
    steps: { work: { success: { status: 'shut', next: 'stop' }, failure: 'stop' } },
  };
  const files = { ...BASE, 'chore.yaml': { flows: { chore } } };
  assert.deepEqual(faultLines(files, BASE_STEPS), [
    "config/flows/chore.yaml: /flows/chore: flow: the flow 'chore' has no item definition: config/items/chore.yaml",
  ]);
  // With its item definition, the same flow loads.
  const set = build(files, BASE_STEPS, { 'chore.yaml': statusItem(['open'], ['shut']) });
  assert.deepEqual(set.flows.chore.nodes.work.arrows.success?.from, ['open']);
});

test('faults in two files are both reported, in one ConfigurationFaults', () => {
  const files = withSteps((s) => ({ ...s, work: { success: 'nothing', failure: 'stop' } }), {
    'more.yaml': { max_box_visits: 3 },
  });
  assert.throws(
    () => build(files, BASE_STEPS),
    (error) => {
      assert.ok(error instanceof ConfigurationFaults);
      assert.deepEqual(
        error.faults.map((f) => `${f.file}: ${f.path}`),
        ['config/flows/more.yaml: /max_box_visits', 'config/flows/story.yaml: /flows/story/steps/work/success'],
      );
      return true;
    },
  );
});

test('buildFlowSet_accepts_utop_with_real_steps: the with schemas and CEL checks of the real steps accept every uTop box', () => {
  assert.doesNotThrow(() => build(UTOP, { ...UTOP_STEPS, ...STEPS }));
});

test('buildFlowSet_rejects_assert_cel_at_load: an assert entry that does not compile, or is not bool, is a fault with the file and path', () => {
  const steps = { work: step(), assert: STEPS.assert };
  /** BASE with `work` going on to an `assert` box with `entries`, inline or through a defined step. */
  const files = (/** @type {unknown[]} */ entries, defined = false) =>
    withSteps(
      () => ({
        work: { success: 'check', failure: 'stop' },
        check: {
          use: defined ? 'gate_check' : 'assert',
          ...(defined ? {} : { with: entries }),
          success: { status: 'done', next: 'stop' },
          failure: 'stop',
        },
      }),
      defined ? { 'steps.yaml': { defined_steps: { gate_check: { use: 'assert', with: entries } } } } : {},
    );
  const cases = [
    // [what, files, the start of the fault line]
    [
      'an inline entry that does not compile',
      files(['status ==']),
      'config/flows/story.yaml: /flows/story/steps/check/with/0: cel: ',
    ],
    [
      'an inline entry that is not bool',
      files(['true', 'title']),
      'config/flows/story.yaml: /flows/story/steps/check/with/1: cel: the type is string, not bool',
    ],
    [
      "a defined step's entry with an unknown name",
      files(['nope == 1'], true),
      'config/flows/steps.yaml: /defined_steps/gate_check/with/0: cel: ',
    ],
    ['an empty list', files([]), 'config/flows/story.yaml: /flows/story/steps/check/with: minItems: '],
    ['an entry that is no string', files([1]), 'config/flows/story.yaml: /flows/story/steps/check/with/0: type: '],
  ];
  for (const [what, set, where] of cases) {
    const lines = faultLines(/** @type {any} */ (set), steps);
    assert.equal(lines.length, 1, `${what}:\n${lines.join('\n')}`);
    assert.ok(lines[0].startsWith(/** @type {string} */ (where)), `${what}: ${lines[0]}`);
  }
  assert.doesNotThrow(() => build(files(['status == "draft"', 'has_terminal()']), steps));
});

// ---- the options of the entries ----

/** A catalogue whose `agent` step's `with` schema has the property `agents`, and whose `succeed` takes no `with`. */
const OPTION_STEPS = { agent: step({ type: 'object', properties: { agents: {} } }), succeed: step(null, ['success']) };

/**
 * A flow set with the defined steps `fix` (an agent) and `done` (succeed), and a story and a task
 * flow whose `fix` entries declare `--agent` as `story` and `task` give it; `undefined`: no `args`.
 * @param {object} [story]
 * @param {object} [task]
 */
const optionFlows = (story, task) => {
  const flow = (/** @type {object|undefined} */ option) => ({
    entries: {
      fix: { from: ['draft'], start: 'fix', ...(option === undefined ? {} : { args: { '--agent': option } }) },
    },
    steps: { fix: { success: 'stop', failure: 'stop' } },
  });
  return {
    'settings.yaml': SETTINGS,
    'steps.yaml': { defined_steps: { fix: { use: 'agent', with: { agents: ['replay'] } }, done: { use: 'succeed' } } },
    'story.yaml': { flows: { story: flow(story) } },
    'task.yaml': { flows: { task: flow(task) } },
  };
};

test('buildFlowSet takes an entry option with sets and steps, and refuses a wrong one with the file and the path', () => {
  const agent = { metavar: 'profile', nargs: 1, help: 'the agent profile', sets: 'agents', steps: ['fix'] };
  assert.doesNotThrow(() => build(optionFlows(agent, agent), OPTION_STEPS), 'one declaration in two flows');
  assert.doesNotThrow(() => build(optionFlows({ sets: 'agents' }), OPTION_STEPS), 'sets with no steps');
  const at = 'config/flows/story.yaml: /flows/story/entries/fix/args/--agent';
  const cases = [
    // [what, the story's declaration, the fault lines]
    [
      'steps without sets',
      { nargs: 1, steps: ['fix'] },
      [`${at}/steps: args: steps needs sets: the key of with that the option replaces`],
    ],
    [
      'a name that is no defined step',
      { sets: 'agents', steps: ['agent', 'nope'] },
      [`${at}/steps/0: args: 'agent' names no defined step`, `${at}/steps/1: args: 'nope' names no defined step`],
    ],
    [
      'a sets that is no property of a named step',
      { sets: 'model', steps: ['fix', 'done'] },
      [
        `${at}/steps/0: args: the with of 'fix' (the step 'agent') has no property 'model'`,
        `${at}/steps/1: args: the with of 'done' (the step 'succeed') has no property 'model'`,
      ],
    ],
  ];
  for (const [what, option, lines] of cases) {
    assert.deepEqual(faultLines(optionFlows(/** @type {object} */ (option)), OPTION_STEPS), lines, String(what));
  }
  assert.doesNotThrow(
    () => build(optionFlows({ complete: 'item', choices: ['a', 'b'] }), OPTION_STEPS),
    "complete: 'item' and a list of choices",
  );
  const schemaCases = [
    // [what, the story's declaration, the start of the one fault line]
    ['a complete that is not item', { complete: 'nope' }, `${at}/complete: enum`],
    ['complete: items', { complete: 'items' }, `${at}/complete: enum`],
    ['choices that are no list', { choices: 'ab' }, `${at}/choices: type`],
  ];
  for (const [what, option, start] of schemaCases) {
    const lines = faultLines(optionFlows(/** @type {object} */ (option)), OPTION_STEPS);
    assert.equal(lines.length, 1, `${what}:\n${lines.join('\n')}`);
    assert.ok(lines[0].startsWith(String(start)), `${what}: ${lines[0]}`);
  }
  assert.deepEqual(faultLines(optionFlows(agent, { ...agent, help: 'another help' }), OPTION_STEPS), [
    "config/flows/task.yaml: /flows/task/entries/fix/args/--agent: args: the entry 'fix' declares --agent differently in story.yaml",
  ]);
});

test('taskListSections gives each type the sections its run_task_list nodes name, once each, in node order', () => {
  assert.deepEqual(taskListSections(build(UTOP, UTOP_STEPS)), { task: ['Task List'] });
  assert.deepEqual(taskListSections(build(BASE, BASE_STEPS)), {});

  const SECTION = { type: 'object', required: ['section'], properties: { section: { type: 'string' } } };
  const list = (section, next) => ({ use: 'run_task_list', with: { section }, success: next, failure: 'stop' });
  const files = {
    ...BASE,
    'task.yaml': {
      flows: {
        task: {
          entries: { run: { from: ['draft'], start: 'first' } },
          steps: { first: list('Steps', 'second'), second: list('Checks', 'third'), third: list('Steps', 'stop') },
        },
      },
    },
  };
  const task = `${statusItem(['draft'], ['done'])}sections:\n  - name: Steps\n  - name: Checks\n`;
  const set = build(files, { ...BASE_STEPS, run_task_list: step(SECTION) }, { 'task.yaml': task });
  assert.deepEqual(taskListSections(set), { task: ['Steps', 'Checks'] });
});

test('a section that a with.section, a sections["X"] or a signed("X", …) names, and the type does not define, is a fault at the box or the status gate', () => {
  const SECTION = { type: 'object', properties: { section: { type: 'string' } } };
  const ASSERT = { type: 'array', items: { type: 'string', cel: 'bool' } };
  const files = {
    ...BASE,
    'task.yaml': {
      flows: {
        task: {
          statuses: { done: { gate: ['sections["Notes"] == "None."', 'sections["Missing"] == ""'] } },
          entries: { run: { from: ['draft'], start: 'list' } },
          steps: {
            list: { use: 'run_task_list', with: { section: 'Steps' }, success: 'check', failure: 'stop' },
            check: {
              use: 'assert',
              with: ['signed("Plan", "eng") && record.sections["Steps"] != ""'],
              after: ['sections["Notes"] != ""'],
              success: { status: 'done', next: 'stop' },
              failure: 'stop',
            },
          },
        },
      },
    },
  };
  const catalogue = { ...BASE_STEPS, run_task_list: step(SECTION), assert: step(ASSERT) };
  const task = (/** @type {string[]} */ sections) =>
    `${statusItem(['draft'], ['done'])}sections:\n${sections.map((name) => `  - name: ${name}\n`).join('')}`;
  assert.doesNotThrow(() => build(files, catalogue, { 'task.yaml': task(['Steps', 'Notes', 'Plan', 'Missing']) }));
  assert.deepEqual(faultLines(files, catalogue, { 'task.yaml': task(['Notes']) }), [
    "config/flows/task.yaml: /flows/task/statuses/done/gate: section: the gate of the status 'done' names the section 'Missing', which the type 'task' does not define",
    "config/flows/task.yaml: /flows/task/steps/check: section: the with names the section 'Plan', which the type 'task' does not define",
    "config/flows/task.yaml: /flows/task/steps/check: section: the with names the section 'Steps', which the type 'task' does not define",
    "config/flows/task.yaml: /flows/task/steps/list: section: with.section names the section 'Steps', which the type 'task' does not define",
  ]);
});

test('a checkboxes or dot-form section name that the type lacks is a section fault', () => {
  // Each form names its own section; a child's sections are another type's, and no fault here.
  const forms = {
    A: 'checkboxes["A"].all(c, c.checked)',
    B: 'record.checkboxes["B"].all(c, c.checked)',
    C: 'sections.C == ""',
    D: 'has(sections.D)',
    E: '"E" in sections',
    F: 'record.sections.F == ""',
    G: '"G" in record.checkboxes',
    H: 'record["sections"]["H"] == ""',
  };
  const files = {
    ...BASE,
    'task.yaml': {
      flows: {
        task: {
          statuses: {
            done: { gate: [...Object.values(forms), 'children("task").all(c, c.sections["Other"] == "")'] },
          },
          entries: { run: { from: ['draft'], start: 'end' } },
          steps: { end: { use: 'succeed', success: { status: 'done', next: 'stop' } } },
        },
      },
    },
  };
  const task = `${statusItem(['draft'], ['done'])}sections:\n  - name: Notes\n`;
  assert.deepEqual(
    faultLines(files, { ...BASE_STEPS, ...OPTION_STEPS }, { 'task.yaml': task }),
    Object.keys(forms).map(
      (name) =>
        `config/flows/task.yaml: /flows/task/statuses/done/gate: section: the gate of the status 'done' names the section '${name}', which the type 'task' does not define`,
    ),
  );
});
