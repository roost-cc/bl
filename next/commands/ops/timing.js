/**
 * timing.js — `bl timing`: when each selected item was created, started and closed, the data of the
 * flow metrics (F-174 Decision A6, D5; commands.md, the `timing` line).
 *
 * The op names no item type, attribute or status: the shop's `commands.yaml` line gives `--type`
 * and `--where`, and the item definition's status properties (D-64, D-769) say which statuses
 * count. It runs these steps:
 *
 * 1. Selection and timelines: `selectTimelines` with `--type`, `--under` and `--where`, as
 *    `burnup` (F-174 D4): closed items kept, no gates, each item's log and status timeline, so a
 *    status that a flow sets between its `flow_start` and its `flow_end` counts from its commit.
 *    It runs on one commit view (`commitView`, S-2110), which step 2 reads too: the records and
 *    the history are of the commit that `HEAD` names, and the run holds the backlog lock only
 *    while `git rev-parse` reads it.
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
import { commitView } from '../../store/commit-view.js';
import { newest } from '../../store/jsonl.js';
import { recordSchemaWith, selectTimelines, SELECTION_ARGS } from '../select.js';

/** A UTC ISO 8601 time, or null. */
const TIME = { type: ['string', 'null'] };

/** The `list` record with `created`, `started` and `closed` (D5). */
const SCHEMA = recordSchemaWith(
  'timing-record.schema.json',
  {
    created: { ...TIME, description: "The earlier of the log's `created` entry and the first status." },
    started: { ...TIME, description: 'The first status that has the property `started`; null if none.' },
    closed: { ...TIME, description: 'The first status that has the property `closed`; null if none.' },
  },
  ['created', 'started', 'closed'],
);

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
  args: SELECTION_ARGS,
  schema: SCHEMA,
  run: async ({ type: types, under, where }, store) => {
    // One view for the selection and for each `statusHas`: no read of this run is of a directory on disk.
    const ctx = await commitView(store);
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
