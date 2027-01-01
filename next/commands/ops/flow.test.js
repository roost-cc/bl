/**
 * The flow op: `bl-next flow task --json` on a task flow of the test's own, `bl-next flow` on the
 * uTop flow set, the unknown-type error, and a fixture `flow-chart` line whose `records_template`
 * view draws a Mermaid flowchart.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'yaml';
import { checkValue } from '../../config/check.js';
import { copies, engineBacklog } from '../../test/helpers/engine-backlog.js';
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

/**
 * The test's task flow: two boxes and three arrows. The box `outer` runs a subflow that nests the
 * subflow `inner`, and the box `last` runs a subflow that reaches `inner` again. The status `done`
 * has a gate, and the subflows end in return arrows.
 */
const TASK_FLOW = `flows:
  task:
    entries:
      run: { from: [draft], start: outer }
      # The uTop flows of the other types run this entry on their tasks.
      supersede: { from: [draft], start: last }
    statuses:
      done: { gate: [{ condition: 'item_id != ""', class: expected }] }
    steps:
      outer:
        success: last
        failure: { status: refined, next: stop }
      last:
        success: { status: done, next: stop }
subflows:
  outer:
    start: check
    steps:
      check:
        use: assert
        with: ['true']
        success: inner
        failure: { return: failure }
      inner:
        success: { return: success }
  inner:
    start: pass
    steps:
      pass:
        use: succeed
        success: { return: success }
  last:
    start: inner
    steps:
      inner:
        success: { return: success }
`;

/**
 * A uTop backlog with the task flow `TASK_FLOW`, the lines `COMMANDS` and the views `VIEWS`: a
 * copy of its own of the one build of the file.
 */
const backlog = copies(() =>
  utopBacklog({ flows: { 'task.yaml': TASK_FLOW }, commands: COMMANDS, files: { 'config/views.yaml': VIEWS } }),
);

/** The task flow and its subflows, as `TASK_FLOW` writes them. */
const CONFIG = /** @type {{ flows: Record<string, any>, subflows: Record<string, any> }} */ (parse(TASK_FLOW));

/** Run `bl-next <argv>` on `ctx`, and give its stdout; it must exit 0 with no stderr. */
const printed = async (/** @type {any} */ ctx, /** @type {string[]} */ argv) => {
  const { status, stdout, stderr } = await blNextOn(ctx, argv);
  assert.equal(stderr, '', argv.join(' '));
  assert.equal(status, 0, argv.join(' '));
  return stdout;
};

test('bl-next flow task --json gives the entries, the boxes in configuration order, then each subflow it reaches, depth-first and once, each with type task', async () => {
  const ctx = backlog();
  const records = (await printed(ctx, ['flow', 'task', '--json']))
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
  for (const record of records) assert.deepEqual(checkValue(OPS.flow.schema, record), []);
  assert.ok(records.every((r) => r.type === 'task'));

  const task = CONFIG.flows.task;
  const entries = records.filter((r) => r.flow === 'task' && 'entry' in r);
  assert.deepEqual(
    entries,
    Object.entries(task.entries).map(([entry, { from, start }]) => ({
      type: 'task',
      flow: 'task',
      entry,
      from,
      start,
    })),
  );
  const boxes = records.filter((r) => r.flow === 'task' && 'box' in r).map((r) => r.box);
  assert.deepEqual(boxes, Object.keys(task.steps));
  assert.deepEqual(
    records.slice(0, entries.length + boxes.length).map((r) => r.flow),
    [...entries.map(() => 'task'), ...boxes.map(() => 'task')],
  );

  // The subflows: each once, depth-first, with one entry record, then its boxes in configuration order.
  const rest = records.slice(entries.length + boxes.length);
  const starts = rest.filter((r) => 'entry' in r);
  assert.deepEqual(
    starts.map((r) => r.flow),
    ['outer', 'inner', 'last'],
  );
  for (const start of starts) {
    const sub = CONFIG.subflows[start.flow];
    assert.deepEqual(start, { type: 'task', flow: start.flow, entry: 'start', start: sub.start });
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

  // A box record: a subflow box, a stop arrow with a status and no gate, a stop arrow with a status
  // and its status gate, a return arrow.
  const outer = records.find((r) => r.flow === 'task' && r.box === 'outer');
  assert.equal(outer.code_step, 'subflow');
  assert.equal(outer.use, 'outer');
  assert.deepEqual(outer.arrows, [
    { outcome: 'success', next: 'last' },
    { outcome: 'failure', status: 'refined', status_gate: '', stop: true },
  ]);
  const last = records.find((r) => r.flow === 'task' && r.box === 'last');
  assert.deepEqual(last.arrows, [{ outcome: 'success', status: 'done', status_gate: 'item_id != ""', stop: true }]);
  const check = records.find((r) => r.flow === 'outer' && r.box === 'check');
  assert.deepEqual(check.arrows, [
    { outcome: 'success', next: 'inner' },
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
  await assert.rejects(records(ctx, ['epic']), (/** @type {Error} */ error) =>
    ["'epic'", ...types].every((fact) => error.message.includes(fact)),
  );
});

test('a flow-chart line with a records_template view prints a Mermaid flowchart: one node per box, one edge per arrow', async () => {
  const ctx = backlog();
  assert.equal(
    await printed(ctx, ['flow-chart', 'task']),
    [
      'flowchart TD',
      '  task_outer[outer]',
      '  task_last[last]',
      '  outer_check[check]',
      '  outer_inner[inner]',
      '  inner_pass[pass]',
      '  last_inner[inner]',
      '  task_outer -->|success| task_last',
      '  task_outer -->|failure refined| task_stop',
      '  task_last -->|success done| task_stop',
      '  outer_check -->|success| outer_inner',
      '  outer_check -->|failure| outer_return_failure',
      '  outer_inner -->|success| outer_return_success',
      '  inner_pass -->|success| inner_return_success',
      '  last_inner -->|success| last_return_success',
      '',
    ].join('\n'),
  );
});
