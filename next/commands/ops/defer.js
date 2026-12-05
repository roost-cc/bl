/**
 * defer.js — `bl defer <id> <finding id> --section <name>`: move an open
 * finding of the item's work unit to the unit's section `name` (F-142 D3,
 * Decisions A1 and A5).
 *
 * The section comes from the `commands.yaml` line, for example
 * `defer: { op: defer, args: [--section, Deferred] }`. One store write, under
 * the backlog lock:
 *
 * 1. sets the finding's state to `deferred` in the unit's `findings.json`;
 * 2. appends `- [ ] <finding id> <file>: <text>` to the unit's section, as a
 *    checkbox, which triage later ticks (A5);
 * 3. adds a `## bl defer` block to the unit's `change.md`.
 *
 * An item with no work unit, an id the unit does not have, a finding that is
 * not `open`, or a section the unit's type does not define is an error, and
 * the write changes nothing. Only the operator defers (D-113). The record is
 * the finding with its new state.
 */

import { oneLine } from '../../lib/follow.js';
import { DEFERRED, OPEN } from '../../store/findings.js';
import { record } from '../../store/record.js';
import { storeWrite } from '../../store/write.js';
import { ITEM_ID } from '../args.js';
import { FINDING_SCHEMA } from './findings.js';

/** @type {import('./index.js').Op} */
export const defer = {
  args: {
    ...ITEM_ID,
    finding: { help: 'the id of the finding, for example R1-2' },
    '--section': { metavar: 'name', required: true, help: "the section of the work unit's Deferred bullets" },
  },
  schema: FINDING_SCHEMA,
  run: async ({ id, finding: findingId, section }, ctx) => {
    const { item_id: itemId, unit } = record(ctx, /** @type {string} */ (id));
    if (unit === null) throw new Error(`${itemId} has no work unit, so it has no findings`);
    const name = /** @type {string} */ (section);
    /** @type {import('../../store/findings.js').Finding|undefined} */
    let deferred;
    await storeWrite(ctx, { message: `defer: ${unit} ${findingId} to "${name}"` }, (w) => {
      w.findings(unit, (all) =>
        all.map((finding) => {
          if (finding.id !== findingId) return finding;
          if (finding.state !== OPEN) throw new Error(`${unit}: ${findingId} is ${finding.state}, not ${OPEN}`);
          deferred = { ...finding, state: DEFERRED };
          return deferred;
        }),
      );
      if (deferred === undefined) throw new Error(`${unit} has no finding ${findingId}`);
      // The finding's text and file become one line, so they make one checkbox.
      const where = deferred.file === '' ? '' : ` ${oneLine(deferred.file)}`;
      w.append(unit, name, `- [ ] ${deferred.id}${where}: ${oneLine(deferred.text)}\n`);
      w.change(unit, `## bl defer\n\n- ${deferred.id} → deferred to ${name}.\n`);
    });
    return /** @type {import('../../store/findings.js').Finding} */ (deferred);
  },
};
