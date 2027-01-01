/**
 * outcome.js — `bl outcome <id> <outcome> [<note>]`: an outcome recorded by
 * hand.
 *
 * The op refuses a closed item with `closedRefusal`'s message. It
 * reads the item's run state as `bl` reads it (`readRunState`). It
 * must be `active`, `interrupted` or `waiting`, at a box.
 * The op then appends `{ at, event: 'outcome', box, outcome, note, by:
 * 'operator' }` (`recordOutcome`) to the item's log in one store write, with the `Bl-Flow` and
 * `Bl-Step` trailers of the box (`flowWrite`), and gives that entry as its
 * record. It writes nothing in `.bl/`. The op reads through a read view
 * (`readView`), and its store write compares each file that the view read
 * under the backlog lock: when a store write of this process or another one
 * changed one in between, the store write fails with `ECHANGED`, which
 * names the file, and writes nothing. The op holds no lock of its own. The
 * store write starts the detached push of its commit, which holds neither
 * lock while it pushes.
 *
 * The commit changes the `HEAD` reflog, so a process suspended at a `wait`
 * box wakes and follows the outcome's arrow. A process whose step
 * runs reads the entry when the step returns, and the entry wins over the
 * step's outcome (`runner.js`). With no process, `bl resume` reads it.
 */

import { closedRefusal } from '../../engine/conditions.js';
import { OUTCOMES } from '../../engine/flow-set.js';
import { recordOutcome } from '../../engine/outcome.js';
import { parseRun, readRunState } from '../../engine/run-state.js';
import { flowWrite } from '../../engine/runner.js';
import { readState } from '../../store/item-json.js';
import { existingItem, readView } from '../../store/items.js';
import LOG_ENTRY_SCHEMA from '../../store/schemas/log-entry.schema.json' with { type: 'json' };
import { ITEM_ID } from '../args.js';

/** The run states, as `readRunState` gives them, that have a box an outcome is for. */
const AT_A_BOX = ['active', 'interrupted', 'waiting'];

/** @type {import('./index.js').Op} */
export const outcome = {
  args: {
    ...ITEM_ID,
    outcome: { choices: [...OUTCOMES], help: 'the outcome of the box in its run state' },
    note: { nargs: '?', help: 'why, in prose' },
  },
  schema: LOG_ENTRY_SCHEMA,
  run: async ({ id, outcome: name, note }, ctx) => {
    const view = readView(ctx);
    const item = existingItem(view, /** @type {string} */ (id));
    const state = /** @type {import('../../engine/run-state.js').State} */ (readState(view, item));
    const closed = closedRefusal(view, item.id, item.type, state.status);
    if (closed !== undefined) throw new Error(closed);
    const run = readRunState(view, item.id, state);
    const { kind, arg: box } = parseRun(run);
    if (!AT_A_BOX.includes(kind)) {
      throw new Error(
        `${item.id}: the run state is ${run}; an outcome is for a box that is active, interrupted or waiting`,
      );
    }
    // The store write compares what the view read, so a run state changed since fails it with ECHANGED.
    return await flowWrite(view, item.type, `${item.id}: ${box} ${name} (bl outcome)`, box, (w) =>
      recordOutcome(w, item.id, box, /** @type {string} */ (name), /** @type {string|null} */ (note)),
    );
  },
};
