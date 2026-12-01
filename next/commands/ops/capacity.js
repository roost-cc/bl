/**
 * capacity.js — `bl capacity`: the capacity of each agent profile (F-157 D2;
 * commands.md, the `capacity` line; carry-over.md, `src/capacity.js`).
 *
 * The op takes no arguments and gives one record per key of
 * `config/agents.yaml`, in the file's order after layering. It exits 0
 * whatever the states: a failed read is already `available: true` with
 * `capacity unknown: …` (F-154 D4), so the op adds no state of its own.
 */

import { capacities } from '../../engine/agent-commands.js';
import AGENTS_SCHEMA from '../../config/schemas/agents.schema.json' with { type: 'json' };

const stringOrNull = Object.freeze({ type: ['string', 'null'] });

/** The record: a profile, its adapter and model, and the adapter's `Capacity`. */
const SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'capacity-record.schema.json',
  type: 'object',
  additionalProperties: false,
  required: ['profile', 'adapter', 'model', 'available', 'resets_at', 'windows', 'message'],
  properties: {
    profile: { type: 'string' },
    adapter: AGENTS_SCHEMA.additionalProperties.properties.adapter,
    model: stringOrNull,
    available: { type: 'boolean' },
    resets_at: stringOrNull,
    windows: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'remaining_percent', 'resets_at'],
        properties: { name: { type: 'string' }, remaining_percent: { type: 'number' }, resets_at: stringOrNull },
      },
    },
    message: stringOrNull,
  },
});

/** @type {import('./index.js').Op} */
export const capacity = {
  args: {},
  schema: SCHEMA,
  run: async (_args, ctx) => await capacities(ctx),
};
