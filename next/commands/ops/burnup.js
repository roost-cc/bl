/**
 * burnup.js — `bl burnup`: a measure summed per status, for each day with a change in the backlog's
 * `time_zone` (F-151 A2, D5; F-193, Decision A5; commands.md, the `burnup` line).
 *
 * The op names no item type and no attribute: the shop's `commands.yaml` line gives `--type` and
 * `--measure`. It runs these steps:
 *
 * 1. Checks: `--measure` compiles and `--since` is a date, before any record is read.
 * 2. Selection: `selectTimelines` (F-174 D4), which runs `selectRecords` with `--type`, `--under`
 *    and `--where`, closed items always kept and no gates evaluated, so a `--where` that reads
 *    `gates` is an evaluation error (D4).
 * 3. Measure: `--measure` over each selected record, with the current values, because attribute
 *    changes are not logged (D-616). A value that is not a CEL number is an error that names the
 *    expression and the item.
 * 4. Timelines: each item's `statusTimeline` from `selectTimelines`, which reads one
 *    `itemHistory` for all the selected items, so a status that a flow sets between its
 *    `flow_start` and its `flow_end` counts from the day of its commit (Decision A1).
 *    `selectTimelines` reads the records and the history from one commit view (`commitView`,
 *    S-2110), so both are of the commit that `HEAD` names, and it holds the backlog lock only
 *    while `git rev-parse` reads it.
 * 5. Days: for each day on which a timeline entry falls, in date order, `{ date, by_status }`:
 *    each status → the sum of the measure over the items whose last entry on or before that day
 *    has that status. A day is a date in the top-level scope's `time_zone` (`dayIn`), which the
 *    operator's `config.yaml` may override. An item before its first entry is in no status, and a
 *    status with no item is not a key. `--since` is a date in that zone too: it leaves out the
 *    earlier days, and their entries still give each item's status on the first kept day.
 * 6. Last: with `--last`, only the last kept record, the sums per status as of now (F-174 D2); with
 *    no kept record, none.
 */

import { compiled, selectTimelines, SELECTION_ARGS, valueOf } from '../select.js';
import { kindOf } from '../view-cel.js';

/** The record: one day in the backlog's time zone and the measure's sum per status on it. */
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
 * The day of a time in `timeZone`, an IANA zone name: a function of an ISO 8601 time that gives
 * its `YYYY-MM-DD` date there (F-193, Decision A5).
 * @param {string} timeZone
 * @returns {(at: string) => string}
 */
function dayIn(timeZone) {
  const format = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  return (at) => {
    const parts = Object.fromEntries(format.formatToParts(new Date(at)).map(({ type, value }) => [type, value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
  };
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
    ...SELECTION_ARGS,
    '--measure': {
      required: true,
      help: "the CEL expression over each item's record to sum per status",
      complete: 'variable',
    },
    '--since': { help: "only the days from this date (YYYY-MM-DD, in the backlog's time zone) on" },
    '--last': { action: 'store_true', help: 'only the last record: the sums as of now' },
  },
  schema: SCHEMA,
  run: async ({ type: types, under, where, measure, since, last }, ctx) => {
    const expr = /** @type {string} */ (measure);
    compiled('--measure', [expr]);
    const from = since == null ? null : sinceArg(/** @type {string} */ (since));
    const dayOf = dayIn(ctx.config.scope(null).time_zone);
    const selected = await selectTimelines(ctx, /** @type {any} */ ({ types, under, where }));
    const tracks = selected.map(({ record, timeline }) => ({
      value: measureOf(expr, record),
      timeline,
      next: 0,
      status: /** @type {string | null} */ (null),
    }));
    const days = [...new Set(tracks.flatMap(({ timeline }) => timeline.map(({ at }) => dayOf(at))))].sort();
    const out = [];
    for (const date of days) {
      // A Map, not an object: a status may be any string, `constructor` and `__proto__` too.
      /** @type {Map<string, number>} */
      const byStatus = new Map();
      for (const track of tracks) {
        while (track.next < track.timeline.length && dayOf(track.timeline[track.next].at) <= date) {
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
