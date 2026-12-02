/**
 * burnup.js — `bl burnup`: a measure summed per status, for each UTC day with a change (F-151 A2,
 * D5; commands.md, the `burnup` line).
 *
 * The op names no item type and no attribute: the shop's `commands.yaml` line gives `--type` and
 * `--measure`. It runs these steps:
 *
 * 1. Checks: `--measure` compiles and `--since` is a date, before any record is read.
 * 2. Selection: `selectRecords` with `--type`, `--under` and `--where`, closed items always kept
 *    and no gates evaluated, so a `--where` that reads `gates` is an evaluation error (D4).
 * 3. Measure: `--measure` over each selected record, with the current values, because attribute
 *    changes are not logged (D-616). A value that is not a CEL number is an error that names the
 *    expression and the item.
 * 4. Timelines: one `itemHistory` for all the selected items, then each item's `statusTimeline`,
 *    so a status that a flow sets between its `flow_start` and its `flow_end` counts from the day
 *    of its commit (Decision A1). Steps 2 and 4 read under the backlog lock, so no store write
 *    lands between the record reads and the history reads.
 * 5. Days: for each UTC day on which a timeline entry falls, in date order, `{ date, by_status }`:
 *    each status → the sum of the measure over the items whose last entry on or before that day
 *    has that status. An item before its first entry is in no status, and a status with no item
 *    is not a key. `--since` leaves out the earlier days; their entries still give each item's
 *    status on the first kept day.
 * 6. Last: with `--last`, only the last kept record, the sums per status as of now (F-174 D2); with
 *    no kept record, none.
 */

import { withLock } from '../../lib/lock.js';
import { itemHistory, statusTimeline } from '../../store/history.js';
import { existingItem } from '../../store/items.js';
import { compiled, selectRecords, valueOf } from '../select.js';
import { kindOf } from '../view-cel.js';

/** The record: one UTC day and the measure's sum per status on it. */
const SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'burnup-record.schema.json',
  type: 'object',
  additionalProperties: false,
  required: ['date', 'by_status'],
  properties: {
    date: { type: 'string' },
    by_status: { type: 'object', additionalProperties: { type: 'number' } },
  },
});

/**
 * The value of `--since`: a `YYYY-MM-DD` calendar date. Any other value is an error that names it.
 * @param {string} since
 */
function sinceArg(since) {
  const time = /^\d{4}-\d{2}-\d{2}$/.test(since) ? Date.parse(`${since}T00:00:00Z`) : NaN;
  if (Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== since) {
    throw new Error(`--since ${since}: not a date in the form YYYY-MM-DD`);
  }
  return since;
}

/**
 * The value of `--measure <expr>` over `record`, as a JavaScript number (step 3).
 * @param {string} expr
 * @param {Record<string, any>} record
 */
function measureOf(expr, record) {
  const value = valueOf('--measure', expr, record);
  const kind = kindOf(value);
  if (kind !== 'number') throw new Error(`--measure ${expr}: ${record.item_id}: the value is a ${kind}, not a number`);
  return Number(value.valueOf());
}

/** @type {import('./index.js').Op} */
export const burnup = {
  args: {
    '--type': { nargs: '+', help: 'only the items of these types' },
    '--under': { nargs: '+', help: 'only the items below one of these items, at any depth', complete: 'item' },
    '--where': { help: 'only the records for which this CEL expression is true' },
    '--measure': { required: true, help: "the CEL expression over each item's record to sum per status" },
    '--since': { help: 'only the days from this date (YYYY-MM-DD) on' },
    '--last': { action: 'store_true', help: 'only the last record: the sums as of now' },
  },
  schema: SCHEMA,
  run: async ({ type: types, under, where, measure, since, last }, ctx) => {
    const expr = /** @type {string} */ (measure);
    compiled('--measure', [expr]);
    const from = since == null ? null : sinceArg(/** @type {string} */ (since));
    const selection = /** @type {any} */ ({ types, under, where });
    const { records, history } = await withLock(ctx.backlogDir, async () => {
      const selected = await selectRecords(ctx, { ...selection, all: true, gates: false });
      return {
        records: selected,
        history: itemHistory(
          ctx,
          selected.map(({ item_id }) => existingItem(ctx, item_id)),
        ),
      };
    });
    const tracks = records.map((record) => {
      const { log, commits } = /** @type {{ log: any[], commits: any[] }} */ (history.get(record.item_id));
      return {
        value: measureOf(expr, record),
        timeline: statusTimeline(log, commits),
        next: 0,
        status: /** @type {string | null} */ (null),
      };
    });
    const days = [...new Set(tracks.flatMap(({ timeline }) => timeline.map(({ at }) => at.slice(0, 10))))].sort();
    const out = [];
    for (const date of days) {
      // A Map, not an object: a status may be any string, `constructor` and `__proto__` too.
      /** @type {Map<string, number>} */
      const byStatus = new Map();
      for (const track of tracks) {
        while (track.next < track.timeline.length && track.timeline[track.next].at.slice(0, 10) <= date) {
          track.status = track.timeline[track.next].status;
          track.next += 1;
        }
        if (track.status !== null) byStatus.set(track.status, (byStatus.get(track.status) ?? 0) + track.value);
      }
      // `Object.fromEntries` defines each key as an own property, `__proto__` too.
      if (from === null || date >= from) out.push({ date, by_status: Object.fromEntries(byStatus) });
    }
    return last ? out.slice(-1) : out;
  },
};
