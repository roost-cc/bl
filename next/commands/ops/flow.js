/**
 * flow.js — `bl flow [<type>]`: one record per entry and per box of an item
 * type's flow and of each subflow it reaches, each with `type` (F-171 D3,
 * Decision A3; commands.md, D-451). With no type, the records of every item
 * type of the flow set, in order. A type that has no flow is an error that
 * lists the types that have one. The records come from `flowSetRecords`; a
 * `flow-chart: { op: flow }` line draws them with a `records_template` view.
 */

import { flowSetRecords } from '../../engine/flow-records.js';

/** The text of a gate: its expressions joined with ` && `, `''` with none. */
const GATE = { type: 'string' };

/** One record: an entry record or a box record; `type` and `flow` on both. */
const SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'flow-record.schema.json',
  type: 'object',
  additionalProperties: false,
  required: ['type', 'flow'],
  properties: {
    type: { type: 'string', description: 'The item type whose flow is shown.' },
    flow: { type: 'string', description: 'The flow or subflow of the entry or the box.' },
    entry: { type: 'string', description: "An entry record: the entry's name; 'start' for a subflow." },
    from: { type: 'array', items: { type: 'string' }, description: "An entry record: the entry's from statuses." },
    start: { type: 'string', description: 'An entry record: the box the entry starts at.' },
    box: { type: 'string', description: "A box record: the box's name." },
    use: { type: 'string', description: 'The defined step, subflow or code step that the box runs.' },
    code_step: { type: 'string', description: "The code step that the box runs, or 'subflow'." },
    gate: { ...GATE, description: "The box's step gate." },
    arrows: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['outcome'],
        properties: {
          outcome: { type: 'string' },
          status: { type: 'string', description: 'The status that the arrow sets.' },
          status_gate: { ...GATE, description: "The gate of that status in the type's flow." },
          next: { type: 'string', description: 'The box that the arrow goes to.' },
          stop: { const: true, description: 'The arrow ends the flow invocation.' },
          return: { type: 'string', description: 'The outcome with which the arrow ends its subflow.' },
        },
      },
    },
  },
});

/** @type {import('./index.js').Op} */
export const flow = {
  args: {
    type: { nargs: '?', help: 'the item type whose flow to show; every type when omitted' },
  },
  schema: SCHEMA,
  run: ({ type }, ctx) => {
    const types = Object.keys(ctx.flowSet.levels.flows);
    if (type != null && !types.includes(/** @type {string} */ (type))) {
      throw new Error(`the item type '${type}' has no flow; these types have one: ${types.join(', ')}`);
    }
    return flowSetRecords(ctx.flowSet, type == null ? undefined : /** @type {string} */ (type));
  },
};
