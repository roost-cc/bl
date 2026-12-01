/**
 * watch.js — `bl watch <id> [--from-start]`: follow the agent sessions of an
 * item until no process holds it (F-157 D5; commands.md, the `watch` line).
 *
 * The op gives `watchItem`'s records as they come: a `box` record for each
 * session that `state.json` names, a `text` or `tool` record for each message
 * or tool call, and, last, the `end` record. Each kind has a key that only it
 * has (`box`, `text`, `tool`, `run`), so a Mustache template tells the kinds
 * apart with sections.
 */

import { watchItem } from '../../engine/watch.js';
import { ITEM_ID } from '../args.js';

/** The fields of a message or a tool call: the time the session wrote it. */
const AT = { at: { type: 'string', minLength: 1 } };

/** The record: one `oneOf` branch per kind, each with its own key. */
const SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'watch-record.schema.json',
  oneOf: [
    {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'box', 'profile', 'session'],
      properties: {
        kind: { const: 'box' },
        box: { type: 'string', minLength: 1 },
        profile: { type: 'string', minLength: 1 },
        session: { type: 'string', minLength: 1 },
      },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'at', 'text'],
      properties: { kind: { const: 'text' }, ...AT, text: { type: 'string' } },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'at', 'tool', 'summary'],
      properties: { kind: { const: 'tool' }, ...AT, tool: { type: 'string' }, summary: { type: 'string' } },
    },
    {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'run'],
      properties: { kind: { const: 'end' }, run: { type: 'string', minLength: 1 } },
    },
  ],
});

/** @type {import('./index.js').Op} */
export const watch = {
  args: {
    ...ITEM_ID,
    '--from-start': { action: 'store_true', help: 'the first session from its start, not its last events' },
  },
  schema: SCHEMA,
  run: ({ id, from_start: fromStart }, ctx) =>
    watchItem(ctx, /** @type {string} */ (id), { fromStart: /** @type {boolean} */ (fromStart) }),
};
