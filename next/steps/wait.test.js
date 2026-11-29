// The wait step (F-152 D5, F-156 D2): its shape in the catalogue, and the load checks a wait box gets.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build, faultLines, step, UTOP, UTOP_STEPS } from '../test/helpers/flow-fixture.js';
import { agent } from './agent.js';
import { STEPS } from './index.js';

/** The session configuration of the wait box `hold`. */
const WITH = { agents: ['replay'], prompt: 'operator-session.md', schema: 'operator-session.json' };

/** A story flow whose `work` box goes on to the wait box `hold`, which `edit` changes. */
const flows = (edit = (/** @type {any} */ hold) => hold) => ({
  'flow-set.yaml': { max_box_visits: 20, gate_recheck_minutes: 15 },
  'story.yaml': {
    flows: {
      story: {
        initial: 'draft',
        statuses: { draft: {}, done: {} },
        entries: { run: { from: ['draft'], start: 'work' } },
        steps: {
          work: { success: 'hold', failure: 'stop' },
          hold: edit({ use: 'wait', with: WITH, success: { status: 'done', next: 'stop' }, failure: 'stop' }),
        },
      },
    },
  },
});
const CATALOGUE = { work: step(), wait: STEPS.wait };

test("wait is in STEPS with success and failure, the with of agents, prompt and schema of the agent step's with, waits, and no run", () => {
  const { properties } = /** @type {any} */ (agent.with);
  assert.deepEqual(
    { ...STEPS.wait },
    {
      outcomes: ['success', 'failure'],
      with: {
        type: 'object',
        properties: { agents: properties.agents, prompt: properties.prompt, schema: properties.schema },
        required: ['agents', 'prompt', 'schema'],
        additionalProperties: false,
      },
      waits: true,
    },
  );
  // The same schemas, not copies.
  const own = /** @type {any} */ (STEPS.wait.with).properties;
  for (const key of ['agents', 'prompt', 'schema']) assert.equal(own[key], properties[key], key);
});

test('the uTop flow set builds with the real wait step, and each wait box is an operator_session box with both outcomes', () => {
  const set = build(UTOP, { ...UTOP_STEPS, ...STEPS });
  const node = set.flows.story.nodes['deliver/self_check/wait_fix'];
  assert.equal(node.step, 'wait');
  assert.equal(node.defined, 'operator_session');
  assert.deepEqual(node.with, {
    agents: ['replay', 'claude', 'codex'],
    prompt: 'operator-session.md',
    schema: 'operator-session.json',
  });
  assert.deepEqual(node.outcomes, ['success', 'failure']);
  assert.deepEqual(Object.keys(node.arrows), ['success', 'failure']);
  const waits = Object.values(set.flows).flatMap((flow) => Object.values(flow.nodes).filter((n) => n.step === 'wait'));
  assert.ok(waits.length > 0);
  assert.deepEqual([...new Set(waits.map((n) => n.defined))], ['operator_session']);
});

test('a wait box with both arrows and its with loads; one with no failure arrow, a missing with key, or a mode is a fault', () => {
  assert.doesNotThrow(() => build(flows(), CATALOGUE));
  const at = 'config/flows/story.yaml: /flows/story/steps/hold';
  const missing = faultLines(
    flows(({ failure, ...hold }) => hold),
    CATALOGUE,
  );
  assert.ok(
    missing.some((line) => line.startsWith(at)),
    missing.join('\n'),
  );
  for (const key of ['agents', 'prompt', 'schema']) {
    const { [key]: _, ...rest } = /** @type {Record<string, unknown>} */ (WITH);
    const lines = faultLines(
      flows((hold) => ({ ...hold, with: rest })),
      CATALOGUE,
    );
    assert.ok(
      lines.some((line) => line.startsWith(at) && line.includes(key)),
      `${key}: ${lines.join('\n')}`,
    );
  }
  const mode = faultLines(
    flows((hold) => ({ ...hold, with: { ...WITH, mode: 'interactive' } })),
    CATALOGUE,
  );
  assert.ok(
    mode.some((line) => line.startsWith(at) && line.includes('mode')),
    mode.join('\n'),
  );
});
