/**
 * rank.js — `bl rank <unit>… --top|--bottom|--before <unit>|--after <unit>|--remove`:
 * one move of one or more work units in the rank chain.
 *
 * The op checks every id with `existingItem`, then makes one store write: it
 * applies `moveInRank` to the graph whose engine is `rank` (`graphOfEngine`),
 * under the backlog lock, as the `rank` step writes it, and commits. The work
 * units move together, in the order given. The store write starts the detached
 * push of its commit. The op gives every id the rank engine's own
 * check (`not-work-unit`) under the lock, also an id whose entry does not
 * change and the anchor of `--before` or `--after`, and refuses the whole call
 * if one of them is no work unit. Before that, under the same lock, it refuses
 * the call when a unit that it moves has a fault that `bl-validate <id>`
 * reports (`refuseWork`); an anchor and a neighbour are not checked. It does not check
 * `BL_HEADLESS`, so a headless agent may change the ranking. The result is
 * one record for each id, in the order given, `{ item_id, rank }`: the work
 * unit's new place from 1, or `null` after `--remove`.
 */

import { check, moveInRank } from '../../store/engines/rank.js';
import { graphOfEngine, graphValues, workUnit } from '../../store/graphs.js';
import { existingItem } from '../../store/items.js';
import { refuseWork } from '../../store/validate.js';
import { StoreCheckError, storeWrite } from '../../store/write.js';

/** The engine of the rank chain. */
const RANK = 'rank';

/** The record: the unit and its new place. */
const SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'rank-record.schema.json',
  type: 'object',
  additionalProperties: false,
  required: ['item_id', 'rank'],
  properties: {
    item_id: { type: 'string' },
    rank: { type: ['integer', 'null'], minimum: 1 },
  },
});

/** The arguments: the work units, and the five options. */
const ARGS = Object.freeze({
  ids: { nargs: '+', help: 'the work units to move, in the order to give them', complete: 'item' },
  '--top': { action: 'store_true', help: 'put the work units first' },
  '--bottom': { action: 'store_true', help: 'put the work units last' },
  '--before': { help: 'put the work units right before this work unit', complete: 'item' },
  '--after': { help: 'put the work units right after this work unit', complete: 'item' },
  '--remove': { action: 'store_true', help: 'take the work units out of the rank chain' },
});

/** The five options of `ARGS`, without `--`, of which a call gives exactly one. */
const OPTIONS = Object.keys(ARGS)
  .filter((name) => name.startsWith('--'))
  .map((name) => name.slice(2));

/** @type {import('./index.js').Op} */
export const rank = {
  args: ARGS,
  schema: SCHEMA,
  run: async (args, ctx) => {
    // A store_true option not given is false, and a value option not given is undefined.
    const given = OPTIONS.filter((name) => args[name] != null && args[name] !== false);
    if (given.length !== 1) {
      throw new Error(`give exactly one of ${OPTIONS.map((name) => `--${name}`).join(', ')}`);
    }
    const [option] = given;
    const ids = /** @type {string[]} */ (args.ids).map((id) => existingItem(ctx, id).id);
    /** @type {import('../../store/engines/rank.js').Place} */
    let place;
    // The ids that the call names: the work units to move and the anchor of --before or --after.
    let named = ids;
    if (option === 'top' || option === 'bottom') place = { at: option };
    else if (option === 'remove') place = { remove: true };
    else {
      const anchor = existingItem(ctx, /** @type {string} */ (args[option])).id;
      place = option === 'before' ? { before: anchor } : { after: anchor };
      named = [...ids, anchor];
    }
    const g = graphOfEngine(ctx, RANK);
    if (g === null) throw new Error(`bl rank needs the graph of the engine ${RANK}, and backlog.yaml gives none`);
    return await storeWrite(ctx, { message: `${ids.join(', ')}: rank --${option} (bl rank)` }, (w, locked) => {
      /** @type {string[]} */
      let chain = [];
      // A unit that the call moves is worked on, so it must have no fault; its neighbours are not. The
      // check reads the configuration that the files hold under the lock.
      refuseWork(locked, ids, `${ids.join(', ')}: bl rank moves no item that has these faults:`);
      w.graph(g.name, (/** @type {string[]} */ value) => {
        chain = moveInRank(value, ids, place);
        // The store write checks only the entries that change, so it would pass an id that keeps its
        // predecessor, an anchor, or an id that --remove takes out: the op gives every named id the
        // engine's rule itself.
        const valueOf = graphValues(ctx);
        const faults = check(option === 'remove' ? value : chain, named, ctx, (id) => workUnit(ctx, valueOf, id));
        if (faults.length > 0) throw new StoreCheckError(faults.map((fault) => ({ ...fault, file: g.path })));
        return chain;
      });
      return ids.map((id) => ({ item_id: id, rank: option === 'remove' ? null : chain.indexOf(id) + 1 }));
    });
  },
};
