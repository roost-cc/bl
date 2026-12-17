/**
 * watch.js — `bl watch <id> [--from-start]`: follow the run of an item, its
 * boxes, the commands and progress messages of its code steps, and its agent
 * sessions, until no process holds it (F-157 D5; F-225 D8, D10; commands.md,
 * the `watch` line).
 *
 * The op gives `watchItem`'s records as they come. Each record has `kind`,
 * `level` (1 for a box, a child run, `held` and `end`, 2 for what happens inside
 * a box) and
 * one key that only its kind has, never a number or a text that can be empty,
 * so a Mustache template tells the kinds apart with sections:
 *
 * | `kind`          | level | key       |
 * | --------------- | ----- | --------- |
 * | `box_start`     | 1     | `entered` |
 * | `box_end`       | 1     | `left`    |
 * | `held`          | 1     | `held`    |
 * | `child_start`   | 1     | `started` |
 * | `child_end`     | 1     | `ended`   |
 * | `end`           | 1     | `run`     |
 * | `box`           | 2     | `box`     |
 * | `text`          | 2     | `text`    |
 * | `tool`          | 2     | `tool`    |
 * | `command_start` | 2     | `command` |
 * | `command_end`   | 2     | `exited`  |
 * | `message`       | 2     | `message` |
 *
 * Without `--from-start`, the watch starts at the box that is open and the
 * last events of a session; with it, at the first box of the run.
 */

import { watchItem } from '../../engine/watch.js';
import { ITEM_ID } from '../args.js';

/** A text that is never empty. */
const TEXT = { type: 'string', minLength: 1 };
/** The time a record was written. */
const AT = { at: TEXT };
/** A wall time: `ms` and the same as text, such as `4m 51s`. */
const TOOK = { ms: { type: 'integer', minimum: 0 }, took: TEXT };

/**
 * One `oneOf` branch: a record of the kind `kind` at the level `level`, with the fields
 * `properties`, of which `required` must be there beside `kind` and `level`.
 * @param {string} kind
 * @param {1|2} level
 * @param {Record<string, object>} properties
 * @param {string[]} [optional]  the fields of `properties` that may be left out
 */
const branch = (kind, level, properties, optional = []) => ({
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'level', ...Object.keys(properties).filter((key) => !optional.includes(key))],
  properties: { kind: { const: kind }, level: { const: level }, ...properties },
});

/** The record: one `oneOf` branch per kind, each with its own key. */
const SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'watch-record.schema.json',
  oneOf: [
    branch('box_start', 1, { entered: TEXT, ...AT }),
    branch('box_end', 1, { left: TEXT, ...AT, outcome: TEXT, ...TOOK, note: { type: 'string' } }, ['note']),
    branch('held', 1, { held: TEXT }),
    branch('child_start', 1, { started: TEXT, ...AT, child: TEXT }),
    branch('child_end', 1, {
      ended: TEXT,
      ...AT,
      child: TEXT,
      status: TEXT,
      run_state: TEXT,
      exit: { type: ['integer', 'null'] },
      signal: { type: ['string', 'null'] },
    }),
    branch('end', 1, { run: TEXT }),
    branch('box', 2, { box: TEXT, profile: TEXT, session: TEXT }),
    branch('text', 2, { ...AT, text: { type: 'string' } }),
    branch('tool', 2, { ...AT, tool: { type: 'string' }, summary: { type: 'string' } }),
    branch('command_start', 2, { command: TEXT, ...AT, id: TEXT, cwd: { type: 'string' } }),
    branch('command_end', 2, {
      exited: TEXT,
      ...AT,
      id: TEXT,
      command_line: { type: 'string' },
      exit: { type: ['integer', 'null'] },
      signal: { type: ['string', 'null'] },
      ...TOOK,
    }),
    branch('message', 2, { message: TEXT, ...AT }),
  ],
});

/** @type {import('./index.js').Op} */
export const watch = {
  args: {
    ...ITEM_ID,
    '--from-start': {
      action: 'store_true',
      help: 'the run from its first box, and the first session from its start, not its last events',
    },
  },
  schema: SCHEMA,
  run: ({ id, from_start: fromStart }, ctx) =>
    watchItem(ctx, /** @type {string} */ (id), { fromStart: /** @type {boolean} */ (fromStart) }),
};
