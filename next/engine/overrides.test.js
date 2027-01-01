/**
 * `applyOverrides` and `overrideFaults` on the uTop story flow with the real `agent`
 * step. The runs of an invocation with overrides are in `agent-step.test.js` and
 * `code-steps.test.js`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agent } from '../steps/agent.js';
import { agentList } from '../steps/capacity.js';
import { wait } from '../steps/wait.js';
import { copies, engineBacklog } from '../test/helpers/engine-backlog.js';
import { withEnv } from '../test/helpers/env.js';
import { fakeAgentPath } from '../test/helpers/fake-agent.js';
import { faultFacts } from '../test/helpers/faults.js';
import { UTOP_STEPS } from '../test/helpers/flow-fixture.js';
import { applyOverrides, overrideFaults } from './overrides.js';

const CATALOGUE = { ...UTOP_STEPS, agent };

/** A copy of its own of the uTop backlog with the real agent step, which the file builds once. */
const withAgent = copies(() => engineBacklog({}, undefined, CATALOGUE));

/** A copy of the uTop backlog with the real agent step: its context and its story flow. */
function story() {
  const ctx = withAgent();
  return { ctx, flow: ctx.flowSet.flows.story };
}

/** The `agents` of `node` after `overrides`. */
const agentsOf = (/** @type {any} */ node, /** @type {any[]} */ overrides) =>
  /** @type {any} */ (applyOverrides(node, overrides, CATALOGUE)).agents;

test('an override with steps replaces the with key in the boxes of the defined steps it names', () => {
  const { nodes } = story().flow;
  const only = [{ sets: 'agents', value: ['replay-b'], steps: ['implement'] }];
  assert.deepEqual(agentsOf(nodes.implement, only), ['replay-b']);
  assert.deepEqual(
    applyOverrides(nodes.implement, only, CATALOGUE),
    { ...nodes.implement.with, agents: ['replay-b'] },
    'the other keys are kept',
  );
  assert.deepEqual(nodes.implement.with.agents, ['replay', 'claude', 'codex'], 'the node is not changed');
  assert.equal(applyOverrides(nodes.refine, only, CATALOGUE), nodes.refine.with, 'another defined step');
});

test("an override of agents for unblock_session replaces the agents of a wait box's session", () => {
  const catalogue = { ...CATALOGUE, wait };
  const ctx = engineBacklog({}, undefined, catalogue);
  const flow = ctx.flowSet.flows.story;
  const node = flow.nodes['deliver/self_check/wait_fix'];
  assert.equal(node.defined, 'unblock_session');
  const override = [{ sets: 'agents', value: ['replay'], steps: ['unblock_session'] }];
  assert.deepEqual(applyOverrides(node, override, catalogue), { ...node.with, agents: ['replay'] });
  assert.deepEqual(node.with.agents, ['replay', 'claude', 'codex'], 'the node is not changed');
  assert.deepEqual(agentList(node, applyOverrides(node, override, catalogue)), ['replay'], "the session's list");
  // The profiles of the override are checked at each wait box as at an agent box.
  const nobody = [{ sets: 'agents', value: ['nobody'], steps: ['unblock_session'] }];
  const messages = overrideFaults(ctx, 'story', catalogue, nobody).map((f) => f.message);
  assert.ok(messages.length > 0);
  for (const message of messages) {
    assert.ok(message.includes('with.agents') && message.includes("'nobody'"), message);
  }
});

test('an override without steps applies to every box whose step has the property in its with schema', () => {
  const { nodes } = story().flow;
  const every = [{ sets: 'agents', value: ['replay-b'] }];
  assert.deepEqual(agentsOf(nodes.implement, every), ['replay-b']);
  assert.deepEqual(agentsOf(nodes.refine, every), ['replay-b']);
  // in_unit runs a fake step whose with schema has no properties; a return node runs no step.
  assert.equal(applyOverrides(nodes.in_unit, every, CATALOGUE), nodes.in_unit.with);
  const done = nodes['deliver/_return_success'];
  assert.equal(applyOverrides(done, every, CATALOGUE), done.with);
});

test('overrideFaults refuses a with that fails the step schema, and an undefined profile, at each box it changes', () => {
  const { ctx, flow } = story();
  const { file, path } = flow.nodes.implement.source;
  const faultsOf = (/** @type {unknown} */ value) =>
    overrideFaults(ctx, 'story', CATALOGUE, [{ sets: 'agents', value, steps: ['implement'] }]);
  /**
   * Asserts one fault at the implement box for each entry of `named`, whose message holds each
   * of its facts.
   * @param {unknown} value
   * @param {string[][]} named
   */
  const assertRefused = (value, named) => {
    const faults = faultsOf(value);
    assert.deepEqual(
      faultFacts(faults),
      named.map(() => `${file}: ${path}: override`),
    );
    faults.forEach(({ message }, i) => {
      for (const fact of ['with.agents', ...named[i]]) assert.ok(message.includes(fact), message);
    });
  };
  assert.deepEqual(
    withEnv({ PATH: fakeAgentPath('codex') }, () => faultsOf(['replay', 'codex'])),
    [],
  );
  // The message names the schema path and the rule that the value breaks.
  assertRefused([], [['with/agents', 'minItems']]);
  assertRefused('replay', [['with/agents', 'type']]);
  // Only an own key names a profile.
  const names = ['nobody', 'constructor', '__proto__'];
  assertRefused(
    names,
    names.map((name) => [`'${name}'`, 'config/agents.yaml']),
  );
  assert.deepEqual(overrideFaults(ctx, 'story', CATALOGUE, []), []);
});

test('overrideFaults checks the combined with of each box', () => {
  const node = { kind: 'step', step: 'probe', defined: null, with: { a: 1, b: 1 }, source: { file: 'f', path: '/p' } };
  const probe = (/** @type {object} */ schema) => ({
    probe: /** @type {any} */ ({ with: { type: 'object', ...schema } }),
  });
  const number = { properties: { a: { type: 'number' }, b: {} } };
  // a: 2 needs b: 2; and a: 2 with b: 2 is refused.
  const pair = {
    properties: { a: {}, b: {} },
    if: { properties: { a: { const: 2 } } },
    then: { properties: { b: { const: 2 } } },
  };
  const notBoth = { properties: { a: {}, b: {} }, not: { properties: { a: { const: 2 }, b: { const: 2 } } } };
  const a = (/** @type {unknown} */ value) => ({ sets: 'a', value });
  const b = (/** @type {unknown} */ value) => ({ sets: 'b', value });
  for (const [name, schema, overrides, faults] of /** @type {const} */ ([
    ['two keys combine into an invalid with', notBoth, [a(2), b(2)], [['/p', 'with.a, with.b', 'with', 'not']]],
    ['two keys repair each other', pair, [a(2), b(2)], []],
    ['a later option replaces an earlier invalid value', number, [a('x'), a(2)], []],
    [
      'a later invalid value replaces an earlier valid one',
      number,
      [a(2), a('x')],
      [['/p', 'with.a', 'with/a', 'type']],
    ],
  ])) {
    const got = overrideFaults(
      /** @type {any} */ ({ flowSet: { flows: { probe: { nodes: { probe: node } } } } }),
      'probe',
      probe(schema),
      overrides,
    );
    // Each fault: its path, then the keys that the message names and the schema path and rule it breaks.
    assert.deepEqual(
      got.map((f) => `${f.path}: ${f.rule}`),
      faults.map(([path]) => `${path}: override`),
      name,
    );
    got.forEach(({ message }, i) => {
      for (const fact of faults[i].slice(1)) assert.ok(message.includes(fact), `${name}: ${message}`);
    });
  }
  // The profiles checked are those of the final agents list.
  const { ctx } = story();
  const agents = (/** @type {string[]} */ value) => ({ sets: 'agents', value, steps: ['implement'] });
  assert.deepEqual(overrideFaults(ctx, 'story', CATALOGUE, [agents(['nobody']), agents(['replay'])]), []);
  const messages = overrideFaults(ctx, 'story', CATALOGUE, [agents(['replay']), agents(['nobody'])]).map(
    (f) => f.message,
  );
  assert.equal(messages.length, 1, messages.join('\n'));
  assert.ok(messages[0].includes('with.agents') && messages[0].includes("'nobody'"), messages[0]);
});
