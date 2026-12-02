/**
 * timing.js — `bl timing`: when each selected item was created, started and closed, the data of the
 * flow metrics (F-174 Decision A6, D5; commands.md, the `timing` line).
 *
 * The op names no item type, attribute or status: the shop's `commands.yaml` line gives `--type`
 * and `--where`, and the flow's status properties (D-64) say which statuses count. It runs these
 * steps:
 *
 * 1. Selection and timelines: `selectTimelines` with `--type`, `--under` and `--where`, as
 *    `burnup` (F-174 D4): closed items kept, no gates, each item's log and status timeline, so a
 *    status that a flow sets between its `flow_start` and its `flow_end` counts from its commit.
 * 2. Times: each item's record plus three fields, each a UTC ISO 8601 time or `null`:
 *    - `created`: the earlier of the log's `created` entry and the first timeline entry;
 *    - `started`: the first timeline entry whose status has the property `started`;
 *    - `closed`: the first timeline entry whose status has the property `closed`.
 *    `statusHas` reads each property, over the record with its `status` replaced by the entry's.
 *    `closed` replaces the record's boolean of that name, so a `--where` reads the boolean.
 *
 * Records are in selection order. The shop's views aggregate them (Decision A3).
 */

import { statusHas } from '../../engine/conditions.js';
import { newest } from '../../store/jsonl.js';
import { selectTimelines } from '../select.js';
import RECORD_SCHEMA from '../../config/schemas/record.schema.json' with { type: 'json' };

/** A UTC ISO 8601 time, or null. */
const TIME = { type: ['string', 'null'] };

/** The `list` record with `created`, `started` and `closed` (D5). */
const { $schema: _schema, $id: _id, ...RECORD } = RECORD_SCHEMA;
const SCHEMA = Object.freeze({
  ...RECORD,
  $id: 'timing-record.schema.json',
  $defs: {
    ...RECORD.$defs,
    Record: {
      ...RECORD.$defs.Record,
      required: [...RECORD.$defs.Record.required, 'created', 'started', 'closed'],
      properties: {
        ...RECORD.$defs.Record.properties,
        created: { ...TIME, description: "The earlier of the log's `created` entry and the first status." },
        started: { ...TIME, description: 'The first status that has the property `started`; null if none.' },
        closed: { ...TIME, description: 'The first status that has the property `closed`; null if none.' },
      },
    },
  },
});

/**
 * The time of the first entry of `timeline` whose status has `property`, or null.
 * @param {import('../../engine/conditions.js').EngineContext} ctx
 * @param {Record<string, any>} record
 * @param {import('../../store/history.js').TimelineEntry[]} timeline
 * @param {string} property
 */
async function firstWith(ctx, record, timeline, property) {
  for (const { at, status } of timeline) {
    if (await statusHas(ctx, /** @type {any} */ ({ ...record, status }), property)) return at;
  }
  return null;
}

/** @type {import('./index.js').Op} */
export const timing = {
  args: {
    '--type': { nargs: '+', help: 'only the items of these types' },
    '--under': { nargs: '+', help: 'only the items below one of these items, at any depth', complete: 'item' },
    '--where': { help: 'only the records for which this CEL expression is true' },
  },
  schema: SCHEMA,
  run: async ({ type: types, under, where }, ctx) => {
    const selected = await selectTimelines(ctx, /** @type {any} */ ({ types, under, where }));
    const out = [];
    for (const { record, log, timeline } of selected) {
      const times = [newest(log, ['created'])?.at, timeline[0]?.at].filter((at) => at !== undefined);
      out.push({
        ...record,
        created: times.sort((a, b) => Date.parse(a) - Date.parse(b))[0] ?? null,
        started: await firstWith(ctx, record, timeline, 'started'),
        closed: await firstWith(ctx, record, timeline, 'closed'),
      });
    }
    return out;
  },
};
