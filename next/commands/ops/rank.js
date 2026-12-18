/**
 * rank.js — `bl rank <unit> --top|--bottom|--before <unit>|--after <unit>|--remove`:
 * one move of a work unit in the rank chain (F-171 D2, Decision A2;
 * commands.md, D-446).
 *
 * The op checks both ids with `existingItem`, then makes one store write: it
 * applies `moveInRank` to the graph whose engine is `rank` (`graphOfEngine`),
 * under the backlog lock, as the `rank` step writes it, and commits. The store
 * write starts the detached push of its commit (F-227 L3). A unit that is no work unit
 * is refused by the rank engine's own check (`not-work-unit`) in the write.
 * It does not check `BL_HEADLESS`, so a headless agent may change the ranking
 * (D2, operator 2026-12-01). The record is `{ item_id, rank }`: the unit's
 * new place from 1, or `null` after `--remove`.
 */

import { moveInRank } from '../../store/engines/rank.js';
import { graphOfEngine } from '../../store/graphs.js';
import { existingItem } from '../../store/items.js';
import { storeWrite } from '../../store/write.js';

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

/** The arguments: the unit, and the five options. */
const ARGS = Object.freeze({
  id: { help: 'the work unit to move', complete: 'item' },
  '--top': { action: 'store_true', help: 'put the unit first' },
  '--bottom': { action: 'store_true', help: 'put the unit last' },
  '--before': { help: 'put the unit right before this unit', complete: 'item' },
  '--after': { help: 'put the unit right after this unit', complete: 'item' },
  '--remove': { action: 'store_true', help: 'take the unit out of the rank chain' },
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
    const id = existingItem(ctx, /** @type {string} */ (args.id)).id;
    /** @type {import('../../store/engines/rank.js').Place} */
    let place;
    if (option === 'top' || option === 'bottom') place = { at: option };
    else if (option === 'remove') place = { remove: true };
    else {
      const anchor = existingItem(ctx, /** @type {string} */ (args[option])).id;
      place = option === 'before' ? { before: anchor } : { after: anchor };
    }
    const g = graphOfEngine(ctx, RANK);
    if (g === null) throw new Error(`bl rank needs the graph of the engine ${RANK}, and backlog.yaml gives none`);
    return await storeWrite(ctx, { message: `${id}: rank --${option} (bl rank)` }, (w) => {
      /** @type {string[]} */
      let chain = [];
      w.graph(g.name, (/** @type {string[]} */ value) => (chain = moveInRank(value, id, place)));
      return { item_id: id, rank: option === 'remove' ? null : chain.indexOf(id) + 1 };
    });
  },
};
