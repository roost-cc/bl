/**
 * graphs-step.js — the migration step that converts today's `blockers.json`
 * and `priority.yaml` into the dependency and rank graphs (F-146 D4, D7,
 * Decision A6; S-2096). It runs last, after `items.js` gave each item its new
 * id and status and wrote the containment graph.
 *
 * 1. `graphs/dependency.json` holds an entry for each hold of `blockers.json`
 *    on an open item (`dependency.js`), and the step prints how many holds of
 *    each kind it dropped.
 * 2. `graphs/rank.json` is `priority.yaml`'s ids in their order, without the
 *    closed items (`rank.js`).
 * 3. `.gitattributes` names the merge driver of each graph (`gitattributes`,
 *    `store/graphs.js`), and no longer today's `bl-blockers` driver.
 * 4. `blockers.json` and `priority.yaml` are deleted.
 */

import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { addDependency, GITATTRIBUTES, gitattributes, graphOfEngine, graphText } from '../store/graphs.js';
import { idPrefixes, statusesOf } from '../store/items.js';
import { dependencyEntries } from './dependency.js';
import { newIds } from './ids.js';
import { graphStage, storeContext } from './items.js';
import { rankChain } from './rank.js';
import { stateOf } from './state.js';

/** Today's file of holds between work units. */
export const BLOCKERS = 'blockers.json';

/** Today's ranked list of work units. */
export const PRIORITY = 'priority.yaml';

/** A `.gitattributes` line that names today's merge driver of `blockers.json`. */
const OLD_DRIVER = /\smerge=bl-blockers(\s|$)/;

/** @type {import('./txn.js').MigrationStep} */
export const GRAPHS = Object.freeze({
  name: 'graphs',
  run({ root, items, ops }) {
    const ctx = storeContext(root);
    const ids = newIds(items, idPrefixes(ctx));
    /** @type {Map<string, import('./dependency.js').Node>} each new id → its node */
    const nodes = new Map(
      items.map((item) => {
        const statuses = statusesOf(ctx, item.type);
        const { id } = ids.item(item);
        return [id, { id, closed: statuses.closed.includes(stateOf(item, statuses).status), statuses }];
      }),
    );
    const node = (/** @type {string} */ oldId) =>
      /** @type {import('./dependency.js').Node} */ (nodes.get(ids.of(oldId)));
    const read = (/** @type {string} */ path) =>
      existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : null;

    const blockers = read(BLOCKERS);
    if (blockers !== null) {
      const { entries, dropped } = dependencyEntries(JSON.parse(blockers).edges, node);
      const { w, write } = graphStage(ctx, root, ops);
      for (const e of entries) addDependency(ctx, w, e.gated, e.status, e.item, e.expression);
      write('dependency');
      console.log(`${BLOCKERS}: ${entries.length} holds became dependency entries`);
      console.log(`${BLOCKERS}: ${dropped.closed} holds on closed items dropped (Decision A6)`);
      console.log(`${BLOCKERS}: ${dropped.merge} merge holds dropped (Decision A6)`);
      console.log(`${BLOCKERS}: ${dropped.wildcard} '*' holds dropped (D-608)`);
      ops.remove(join(root, BLOCKERS));
    }

    const priority = read(PRIORITY);
    if (priority !== null) {
      const { chain, closed, repeated } = rankChain(priority, node);
      const rank = /** @type {import('../store/graphs.js').Graph} */ (graphOfEngine(ctx, 'rank'));
      ops.write(join(root, rank.path), graphText(rank, chain));
      console.log(`${PRIORITY}: ${closed} closed items left out of the rank chain`);
      if (repeated > 0) {
        console.log(`${PRIORITY}: ${repeated} repeated entries left out, each item keeps its first place`);
      }
      ops.remove(join(root, PRIORITY));
    }

    const { base, text } = gitattributes(ctx);
    const after = text
      .split('\n')
      .filter((line) => !OLD_DRIVER.test(line))
      .join('\n');
    if (after !== base) ops.write(join(root, GITATTRIBUTES), after);
  },
});
