/**
 * The flow op: `bl-next flow story --json` and `bl-next flow` on the uTop
 * flow set, the unknown-type error, and a fixture `flow-chart` line whose `records_template` view
 * draws a Mermaid flowchart.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'yaml';
import { checkValue } from '../../config/check.js';
import { copies, engineBacklog } from '../../test/helpers/engine-backlog.js';
import { UTOP } from '../../test/helpers/flow-fixture.js';
import { blNextOn, utopBacklog } from '../../test/helpers/utop-backlog.js';
import { dispatch } from '../dispatch.js';
import { OPS } from './index.js';

const COMMANDS = `flow: { op: flow, help: the flow of an item type }
flow-chart: { op: flow, help: the flow of an item type as a Mermaid chart }
`;

/** A Mermaid flowchart: one node per box, then one edge per arrow, to a box, `stop` or a return. */
const VIEWS = `flow-chart:
  records_template: "flowchart TD\\n{{#records}}{{#box}}  {{flow}}_{{box}}[{{box}}]\\n{{/box}}{{/records}}{{#records}}{{#arrows}}  {{flow}}_{{box}} -->|{{outcome}}{{#status}} {{status}}{{/status}}| {{#next}}{{flow}}_{{next}}{{/next}}{{#stop}}{{flow}}_stop{{/stop}}{{#return}}{{flow}}_return_{{return}}{{/return}}\\n{{/arrows}}{{/records}}"
`;

/** A uTop backlog with the lines `COMMANDS` and the views `VIEWS`: a copy of its own of the one build of the file. */
const backlog = copies(() => utopBacklog({ commands: COMMANDS, files: { 'config/views.yaml': VIEWS } }));

/** Every flow, subflow and defined step of the uTop flow set, as the configuration writes them. */
const CONFIG = Object.values(UTOP).reduce((all, text) => {
  const value = parse(text) ?? {};
  return { flows: { ...all.flows, ...value.flows }, subflows: { ...all.subflows, ...value.subflows } };
}, /** @type {{ flows: Record<string, any>, subflows: Record<string, any> }} */ ({ flows: {}, subflows: {} }));

/** Run `bl-next <argv>` on `ctx`, and give its stdout; it must exit 0 with no stderr. */
const printed = async (/** @type {any} */ ctx, /** @type {string[]} */ argv) => {
  const { status, stdout, stderr } = await blNextOn(ctx, argv);
  assert.equal(stderr, '', argv.join(' '));
  assert.equal(status, 0, argv.join(' '));
  return stdout;
};

test('bl-next flow story --json gives the entries, the boxes in configuration order, then each subflow it reaches, depth-first and once, each with type story', async () => {
  const ctx = backlog();
  const records = (await printed(ctx, ['flow', 'story', '--json']))
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
  for (const record of records) assert.deepEqual(checkValue(OPS.flow.schema, record), []);
  assert.ok(records.every((r) => r.type === 'story'));

  const story = CONFIG.flows.story;
  const entries = records.filter((r) => r.flow === 'story' && 'entry' in r);
  assert.deepEqual(
    entries,
    Object.entries(story.entries).map(([entry, { from, start }]) => ({
      type: 'story',
      flow: 'story',
      entry,
      from,
      start,
    })),
  );
  const boxes = records.filter((r) => r.flow === 'story' && 'box' in r).map((r) => r.box);
  assert.deepEqual(boxes, Object.keys(story.steps));
  assert.deepEqual(
    records.slice(0, entries.length + boxes.length).map((r) => r.flow),
    [...entries.map(() => 'story'), ...boxes.map(() => 'story')],
  );

  // The subflows: each once, with one entry record, then its boxes in configuration order.
  const rest = records.slice(entries.length + boxes.length);
  const starts = rest.filter((r) => 'entry' in r);
  assert.deepEqual(
    starts.map((r) => r.flow),
    [
      'self_check',
      'self_review',
      'join_child',
      'deliver',
      'peer_review',
      'deliver_child',
      'merge_unit',
      'resolution_review',
      'fix_round',
    ],
  );
  for (const start of starts) {
    const sub = CONFIG.subflows[start.flow];
    assert.deepEqual(start, { type: 'story', flow: start.flow, entry: 'start', start: sub.start });
    const at = rest.indexOf(start);
    const own = rest.slice(at + 1, at + 1 + Object.keys(sub.steps).length);
    assert.deepEqual(
      own.map((r) => [r.flow, r.box]),
      Object.keys(sub.steps).map((box) => [start.flow, box]),
    );
  }
  assert.equal(
    rest.length,
    starts.reduce((n, s) => n + 1 + Object.keys(CONFIG.subflows[s.flow].steps).length, 0),
  );

  // A box record: a subflow box, a stop arrow with a status and its status gate, a return arrow.
  const peer = records.find((r) => r.flow === 'story' && r.box === 'peer_review');
  assert.equal(peer.code_step, 'subflow');
  assert.equal(peer.use, 'peer_review');
  assert.deepEqual(peer.arrows[0], { outcome: 'success', status: 'ready_for_merge', status_gate: '', stop: true });
  const close = records.find((r) => r.flow === 'story' && r.box === 'close');
  assert.deepEqual(close.arrows, [
    { outcome: 'success', status: 'done', status_gate: 'children("task").all(c, c.closed)', stop: true },
  ]);
  const verify = records.find((r) => r.flow === 'peer_review' && r.box === 'findings_closed');
  assert.deepEqual(verify.arrows, [
    { outcome: 'success', return: 'success' },
    { outcome: 'failure', return: 'failure' },
  ]);
});

/** Run `bl-next flow <argv>` through `dispatch`, and give its records. */
const records = async (/** @type {any} */ ctx, /** @type {string[]} */ argv) =>
  /** @type {any[]} */ (
    /** @type {import('../dispatch.js').Run} */ (await dispatch(['flow', ...argv], { ...ctx, ops: OPS })).result
  );

test('bl-next flow with no type gives the records of every type in flow-set order; an unknown type lists the types with a flow', async () => {
  const ctx = engineBacklog({}, undefined, undefined, { 'config/commands.yaml': COMMANDS });
  const all = await records(ctx, []);
  const types = Object.keys(ctx.flowSet.flows);
  assert.deepEqual([...new Set(all.map((r) => r.type))], types);
  assert.deepEqual(
    all.map((r) => r.type),
    all.map((r) => r.type).toSorted((a, b) => types.indexOf(a) - types.indexOf(b)),
  );
  for (const type of types) {
    assert.deepEqual(
      all.filter((r) => r.type === type),
      await records(ctx, [type]),
    );
  }
  await assert.rejects(records(ctx, ['epic']), {
    message: `the item type 'epic' has no flow; these types have one: ${types.join(', ')}`,
  });
});

test('a flow-chart line with a records_template view prints a Mermaid flowchart: one node per box, one edge per arrow', async () => {
  const ctx = backlog();
  assert.equal(
    await printed(ctx, ['flow-chart', 'task']),
    [
      'flowchart TD',
      '  task_refine[refine]',
      '  task_run_task[run_task]',
      '  task_notify_task_failed[notify_task_failed]',
      '  task_wait_run_task[wait_run_task]',
      '  task_close[close]',
      '  task_supersede[supersede]',
      '  task_refine -->|success refined| task_stop',
      '  task_refine -->|failure draft| task_stop',
      '  task_run_task -->|success done| task_stop',
      '  task_run_task -->|failure| task_notify_task_failed',
      '  task_notify_task_failed -->|success| task_wait_run_task',
      '  task_notify_task_failed -->|failure| task_wait_run_task',
      '  task_wait_run_task -->|success| task_run_task',
      '  task_wait_run_task -->|failure| task_stop',
      '  task_close -->|success done| task_stop',
      '  task_supersede -->|success superseded| task_stop',
      '',
    ].join('\n'),
  );
});
