/**
 * force.js — `bl force <id> <path> <value> [<note>]`: one value of the item's
 * `state.json` set by hand. It is
 * the one way to change a status, a run state or a counter outside a flow.
 *
 * `<path>` is a JSON Pointer (RFC 6901). `<value>` is read as one YAML 1.2
 * scalar with the `yaml` library, so `done` is a string, `6` a number and
 * `null` deletes. The op applies one JSON Patch operation (RFC 6902) with the
 * `fast-json-patch` library: `remove` for `null`, otherwise `add`. All in one
 * store write. The op reads `state.json` through a read view (`readView`), and
 * the store write compares it under the backlog lock: when a store write of
 * this process or another one changed it since, the store write fails with
 * `ECHANGED`, which names the file, and writes nothing. Under the lock, the op
 * checks the statuses of the type by the configuration that the files hold
 * then. It checks the whole patched `state.json` against the state schema
 * (`checkState`), and writes nothing when the check fails. Then it writes the
 * state and `{ at, event: 'force',
 * path, from, to, status, by: 'operator', note }`, and gives that entry as
 * its record. `from` is absent when the path did not exist. The log
 * entry schema requires `note`: with no `<note>`, it is empty. The store
 * write's check (`checkItem`) refuses a status that the item definition does
 * not give, for a type with a flow and for one without. It also refuses the
 * change while the item does not match its definition (a definition fault),
 * with one exception: when the stored status is not a status of the item's
 * type, a change of `/status` is checked as an edit command is, and is
 * refused only for a definition fault that it adds, unless it sets a closed
 * status, which is refused for every fault. So that status can be fixed
 * first, and the edit commands then fix the rest.
 *
 * It refuses while the stored run state is `active: <box>` and a process
 * holds the item lock (`itemHolder`): a step runs, and its next commit would
 * replace the change. A suspended process (`gated`, `gated before`, `waiting`)
 * holds the lock too, and the op changes its item: the process reads the
 * change at its next wake (`runner.js`).
 */

import jsonPatch from 'fast-json-patch';
import { parseRun } from '../../engine/run-state.js';
import { itemHolder } from '../../lib/lock.js';
import { checkState, readState, STATE, throwFaults } from '../../store/item-json.js';
import { existingItem, readView, statusesOf } from '../../store/items.js';
import { now, storeWrite } from '../../store/write.js';
import LOG_ENTRY_SCHEMA from '../../store/schemas/log-entry.schema.json' with { type: 'json' };
import { ITEM_ID, yamlValue } from '../args.js';

const { applyOperation, getValueByPointer } = jsonPatch;

/**
 * The value of `text` as one YAML 1.2 scalar (`yamlValue`): a string, a
 * number, a boolean or `null`. A mapping or a sequence is an error that names
 * the text.
 * @param {string} text
 * @returns {string | number | boolean | null}
 */
function scalar(text) {
  const value = yamlValue(text);
  if (value !== null && typeof value === 'object') {
    throw new Error(`the value '${text}' is not one YAML scalar (a string, a number, a boolean or null)`);
  }
  return /** @type {string | number | boolean | null} */ (value);
}

/** @type {import('./index.js').Op} */
export const force = {
  args: {
    ...ITEM_ID,
    path: { help: 'the JSON Pointer into state.json, for example /status or /counters/<name>/threshold' },
    value: { help: 'one YAML scalar, for example done or 6; null deletes the value at the path' },
    note: { nargs: '?', help: 'why, in prose' },
  },
  schema: LOG_ENTRY_SCHEMA,
  run: async ({ id, path, value: text, note }, ctx) => {
    const view = readView(ctx);
    const item = existingItem(view, /** @type {string} */ (id));
    const to = scalar(/** @type {string} */ (text));
    const pointer = /** @type {string} */ (path);
    // The store write compares what the view read, so a state changed since fails it with ECHANGED.
    const state = /** @type {{ status: string, run: string }} */ (readState(view, item));
    // A status that the type does not give stops every other write to the item. Setting a status
    // of the type is then the first fix, so it is an edit: refused only for a definition fault that
    // it adds, unless it sets a closed status, which is refused for every fault.
    const unknownStatus = (/** @type {typeof ctx} */ at) =>
      pointer === '/status' && !statusesOf(at, item.type).all.includes(state?.status ?? '');
    const edit = unknownStatus(ctx);
    return await storeWrite({ ...view, edit }, { message: `${item.id}: force ${pointer} (bl force)` }, (w, locked) => {
      // Under the lock, by the configuration that the files hold now.
      if (unknownStatus(locked) !== edit) {
        throw new Error(`${item.id}: its type's statuses changed while bl force ran; run bl force again`);
      }
      const holder = itemHolder(ctx.backlogDir, item.id);
      const { kind, arg: box } = parseRun(state.run);
      if (kind === 'active' && holder !== null) {
        throw new Error(`${item.id}: process ${holder} runs ${box}; bl force changes no item while a step runs`);
      }
      const operation = to === null ? { op: 'remove', path: pointer } : { op: 'add', path: pointer, value: to };
      let patched;
      try {
        patched = applyOperation(state, /** @type {any} */ (operation), true, false).newDocument;
      } catch (e) {
        throw new Error(`${item.id}: bl force cannot ${operation.op} ${pointer}: ${/** @type {Error} */ (e).message}`);
      }
      throwFaults(`${item.path}/${STATE}`, checkState(patched));
      const { status } = patched;
      // The patch succeeded, so the parent of the path exists, and the read gives undefined only for a new value.
      const from = getValueByPointer(state, pointer);
      const entry = {
        at: now(),
        event: 'force',
        path: pointer,
        ...(from === undefined ? {} : { from }),
        to,
        status,
        by: 'operator',
        note: note ?? '',
      };
      w.state(item.id, patched);
      w.log(item.id, entry);
      return entry;
    });
  },
};
