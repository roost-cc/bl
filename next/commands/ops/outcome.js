/**
 * outcome.js — `bl outcome <id> <outcome> [<note>]`: an outcome recorded by
 * hand (F-152 D7; flows.md, "Recording an outcome by hand", D-9).
 *
 * The op refuses a closed item with `closedRefusal`'s message (D-768). It
 * reads the item's run state as `bl` reads it (`readRunState`). It
 * must be `active`, `interrupted` or `waiting`, at a box.
 * The op then appends `{ at, event: 'outcome', box, outcome, note, by:
 * 'operator' }` (`recordOutcome`) to the item's log in one store write, with the `Bl-Flow` and
 * `Bl-Step` trailers of the box (`flowWrite`), and gives that entry as its
 * record (D-462). It writes nothing in `.bl/`. The store write reads the run
 * state again under the backlog lock: when a store write of this process or
 * another one changed the run state in between, the op refuses and writes
 * nothing. The op holds no lock of its own. The store write starts the
 * detached push of its commit, which holds neither lock while it pushes
 * (F-227 L3).
 *
 * The commit changes the `HEAD` reflog, so a process suspended at a `wait`
 * box wakes and follows the outcome's arrow (F-152 D5). A process whose step
 * runs reads the entry when the step returns, and the entry wins over the
 * step's outcome (`runner.js`). With no process, `bl resume` reads it (D-51).
 */

import { closedRefusal } from '../../engine/conditions.js';
import { OUTCOMES } from '../../engine/flow-set.js';
import { recordOutcome } from '../../engine/outcome.js';
import { parseRun, readRunState } from '../../engine/run-state.js';
import { flowWrite } from '../../engine/runner.js';
import { readState } from '../../store/item-json.js';
import { existingItem } from '../../store/items.js';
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
    const item = existingItem(ctx, /** @type {string} */ (id));
    /** The item's run state and its box; an error when the run state is at no box. */
    const atBox = () => {
      const state = /** @type {import('../../engine/run-state.js').State} */ (readState(ctx, item));
      const closed = closedRefusal(ctx, item.id, item.type, state.status);
      if (closed !== undefined) throw new Error(closed);
      const run = readRunState(ctx, item.id, state);
      const { kind, arg: box } = parseRun(run);
      if (!AT_A_BOX.includes(kind)) {
        throw new Error(
          `${item.id}: the run state is ${run}; an outcome is for a box that is active, interrupted or waiting`,
        );
      }
      return { run, box };
    };
    // The commit message and trailer name the box, so the box is read before the store write.
    const { run, box } = atBox();
    return await flowWrite(ctx, item.type, `${item.id}: ${box} ${name} (bl outcome)`, box, (w) => {
      // A store write of this process or another one may have changed the run state since.
      const again = atBox().run;
      if (again !== run) throw new Error(`${item.id}: the run state changed to ${again}; no outcome is recorded`);
      return recordOutcome(w, item.id, box, /** @type {string} */ (name), /** @type {string|null} */ (note));
    });
  },
};
