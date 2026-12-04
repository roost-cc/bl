/**
 * findings.js — `bl findings <id> [--open]`: the review findings of the
 * item's work unit (F-142 D3, Decision A1).
 *
 * The op gives the records of the unit's `findings.json`, in file order, as
 * the record's `findings` holds them (`next/store/record.js`). `--open` keeps
 * those with state `open`. An item with no work unit, or a unit with no
 * findings, gives no records.
 */

import FINDINGS_SCHEMA from '../../config/schemas/findings.schema.json' with { type: 'json' };
import { OPEN } from '../../store/findings.js';
import { record } from '../../store/record.js';
import { ITEM_ID } from '../args.js';

/** The record of `bl findings` and `bl defer`: one finding of the findings file. */
export const FINDING_SCHEMA = Object.freeze({
  $schema: FINDINGS_SCHEMA.$schema,
  $id: 'finding-record.schema.json',
  ...FINDINGS_SCHEMA.$defs.Finding,
});

/** @type {import('./index.js').Op} */
export const findings = {
  args: {
    ...ITEM_ID,
    '--open': { action: 'store_true', help: 'only the findings with state open' },
  },
  schema: FINDING_SCHEMA,
  run: ({ id, open }, ctx) => {
    const all = record(ctx, /** @type {string} */ (id)).findings;
    return open ? all.filter((finding) => finding.state === OPEN) : all;
  },
};
