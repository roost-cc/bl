/**
 * items.js — the migration step that converts each of today's items (F-146
 * D5, Decisions A3, A5 and A8; S-2094). It runs third, after
 * `shop-files.js` brought in the seed's configuration, whose item
 * definitions and `backlog.yaml` it reads.
 *
 * For each item, in its new directory (`ids.js`):
 *
 * - `index.md` is the body without the frontmatter, with `# <title>` from the
 *   frontmatter at the top when the body has no level-1 heading (Decision
 *   A5); a heading that exists is kept. The sections are the next step's.
 * - `state.json` (`state.js`), `attributes.json` (`attributes.js`),
 *   `log.jsonl` (`log.js`), and `usage.jsonl` when it has an entry
 *   (`usage.js`).
 *
 * Every other file of an item directory moves with it unchanged. Then
 * `graphs/containment.json` holds each item's `component`, `feature`,
 * `batch`, `unit`, `epic` and `theme` by its new id, each in the slot of its
 * type that takes the parent's type (`attachEdge`). An epic's `theme` is
 * dropped: every feature names its theme (F-193 Decision A6). An open item
 * never names a closed parent (D-624), so an open item under a closed one
 * (today, an open operator task of a done feature) gets no edge: its
 * `created` entry names the parent, and the step prints a line for it.
 *
 * A frontmatter field that no rule here or in a later step names for the
 * item's type stops the step (`unmappedFields`), so the migration never drops
 * a field nobody looked at. A field of `REFUSED` stops it too, and names what
 * to do first. Until F-223 deleted today's test suites (Decision A6),
 * `test/unit/migration-fields.test.js` checked that each field today's
 * `bl validate` allows has a rule (`FIELDS`, `DROPPED` or `REFUSED`), and that
 * `FIELDS` names no other field: next/ may not import src/.
 */

import { dirname, join } from 'path';
import { operatorDir } from '../config/files.js';
import { KINDS } from '../config/kinds.js';
import { loadConfiguration } from '../config/load.js';
import { DOCUMENT, parseDocument } from '../store/document.js';
import { attachEdge, graph, graphOfEngine, graphText } from '../store/graphs.js';
import { ATTRIBUTES, jsonText, STATE } from '../store/item-json.js';
import { idPrefixes, itemDefinition, statusesOf } from '../store/items.js';
import { LOG, USAGE } from '../store/jsonl.js';
import { attributesOf } from './attributes.js';
import { newIds } from './ids.js';
import { jsonlText, logOf } from './log.js';
import { stateOf } from './state.js';
import { TOKEN_FIELDS, usageOf } from './usage.js';

/** Today's frontmatter fields that name a parent: the containment graph's (D-604). */
const SLOTS = Object.freeze(['component', 'feature', 'batch', 'unit', 'epic', 'theme']);

/** Today's fields of a story, a feature and a batch that the log, the state and the usage log read. */
const WORK = Object.freeze([
  'title',
  'transitions',
  'added',
  'completed',
  'commit',
  'review_rounds_max',
  ...TOKEN_FIELDS,
]);

/**
 * Today's frontmatter fields of each type, besides `<type>_id`, that a rule
 * of the migration reads (migration.md, "Where today's frontmatter goes"),
 * as today's `bl validate` allows them per type (`src/validate.js`
 * `VALID_<TYPE>_KEYS`): `type` of a story is its category; `repo`, `home`,
 * `paths`, `repos` and `brief` are the sections step's (Decision A4). A field
 * of another type has no rule for this one.
 */
export const FIELDS = Object.freeze({
  story: new Set([
    ...WORK,
    'component',
    'feature',
    'batch',
    'type',
    'points',
    'effort',
    'status',
    'superseded_by',
    'found_by',
    'parent',
  ]),
  feature: new Set([...WORK, 'theme', 'epic', 'status', 'approved']),
  batch: new Set(WORK),
  epic: new Set(['title', 'theme']),
  component: new Set(['title', 'repo', 'home', 'paths']),
  theme: new Set(['title', 'repos', 'brief']),
  task: new Set(['title', 'unit', 'owner', 'status', 'transitions', 'added', 'done', 'note']),
});

/** `plugins` and `plugins-<stage>`, which go (migration.md). */
const PLUGINS = /^plugins(-.+)?$/;

/**
 * The field families each type drops: `plugins`; a story's `update_*`,
 * removed with `bl updates`; and a story's `review`, the opt-in of a story
 * that a `plugins-implement` script implements to `bl review` (F-71 D3), which
 * goes with the plugins.
 */
export const DROPPED = Object.freeze({
  story: /^(plugins(-.+)?|update_.+|review)$/,
  feature: PLUGINS,
  batch: PLUGINS,
  component: PLUGINS,
});

/**
 * Today's fields that the migration refuses, each with what to do before a
 * rerun. A story's `depends_on` is the old form of its holds and orders:
 * today's `scripts/migrate-depends-on.js` moves it into `blockers.json`, which
 * the graphs step converts (F-111 D5).
 * @type {Readonly<Record<string, Readonly<Record<string, string>>>>}
 */
export const REFUSED = Object.freeze({
  story: Object.freeze({
    depends_on: "move it into blockers.json with today's scripts/migrate-depends-on.js, then rerun",
  }),
});

/**
 * The fields of `item`'s frontmatter that no rule names for its type.
 * @param {import('./old-items.js').OldItem} item
 * @returns {string[]}
 */
export function unmappedFields(item) {
  const fields = FIELDS[/** @type {keyof typeof FIELDS} */ (item.type)];
  const dropped = DROPPED[/** @type {keyof typeof DROPPED} */ (item.type)];
  return Object.keys(item.frontmatter).filter(
    (key) => key !== `${item.type}_id` && !fields.has(key) && !dropped?.test(key),
  );
}

/**
 * The text of an item's `index.md`: its body without leading blank lines,
 * under `# <title>` when it has no level-1 heading (Decision A5).
 * @param {import('./old-items.js').OldItem} item
 */
export function documentText(item) {
  const body = item.body.replace(/^(?:[ \t]*\n)+/, '');
  return parseDocument(body).title === null ? `# ${item.frontmatter.title}\n\n${body}` : body;
}

/**
 * The store context of the backlog at `root` as the earlier steps left it:
 * the seed's configuration, with no flow set (the steps write no document
 * through a store write). The sections step reads it too.
 * @param {string} root
 * @returns {import('../store/items.js').StoreContext}
 */
export function storeContext(root) {
  const config = loadConfiguration({ backlogDir: root, operatorDir: operatorDir(), kinds: KINDS });
  return { backlogDir: root, config, taskLists: {} };
}

/**
 * The graph changes of a step, kept in memory: `w` takes what the store's
 * graph helpers stage in a store write (`attachEdge`, `addDependency`), each
 * graph starting from its engine's `empty`, and `write(engine)` writes the
 * file of the graph of `engine` as the store writes it (`graphText`). The
 * graphs step uses it too.
 * @param {import('../store/items.js').StoreContext} ctx
 * @param {string} root
 * @param {import('./txn.js').MigrationOps} ops
 */
export function graphStage(ctx, root, ops) {
  /** @type {Map<string, any>} each graph name → its value so far */
  const values = new Map();
  const w = /** @type {import('../store/write.js').Writer} */ (
    /** @type {unknown} */ ({
      graph: (/** @type {string} */ name, /** @type {(value: any) => any} */ edit) =>
        values.set(name, edit(values.get(name) ?? structuredClone(graph(ctx, name).module.empty))),
    })
  );
  return {
    w,
    write(/** @type {string} */ engine) {
      const g = /** @type {import('../store/graphs.js').Graph} */ (graphOfEngine(ctx, engine));
      ops.write(join(root, g.path), graphText(g, values.get(g.name) ?? g.module.empty));
    },
  };
}

/** @type {import('./txn.js').MigrationStep} */
export const ITEMS = Object.freeze({
  name: 'items',
  run({ root, items, ops }) {
    for (const item of items) {
      for (const [field, todo] of Object.entries(REFUSED[item.type] ?? {})) {
        if (field in item.frontmatter) throw new Error(`${item.path}: the migration refuses ${field}: ${todo}`);
      }
      const unknown = unmappedFields(item);
      if (unknown.length > 0) {
        throw new Error(`${item.path}: no migration rule names the field ${unknown.join(', ')} of a ${item.type}`);
      }
    }
    const ctx = storeContext(root);
    const ids = newIds(items, idPrefixes(ctx));
    /** @type {Map<string, string>} each component's new id → its repo */
    const repos = new Map(
      items.filter((item) => item.type === 'component').map((item) => [ids.item(item).id, item.frontmatter.repo]),
    );
    const { w, write } = graphStage(ctx, root, ops);

    // First each item's new place, state and parents: an edge needs the state of both ends.
    const migrated = items.map((item) => {
      const to = ids.item(item);
      const statuses = statusesOf(ctx, item.type);
      /** @type {Record<string, string>} each slot field that names a parent → the parent's new id */
      const parents = {};
      for (const slot of SLOTS) {
        const parent = item.frontmatter[slot];
        if (!parent || (item.type === 'epic' && slot === 'theme')) continue;
        const id = ids.find(parent);
        if (id === null) throw new Error(`${item.path}: ${slot} '${parent}' names no item of the backlog`);
        parents[slot] = id;
      }
      return { item, to, statuses, state: stateOf(item, statuses), parents };
    });
    const closed = new Set(
      migrated.filter(({ statuses, state }) => statuses.closed.includes(state.status)).map(({ to }) => to.id),
    );

    for (const { item, to, statuses, state, parents } of migrated) {
      const dir = join(root, to.path);
      if (item.type === 'task') ops.move(join(root, item.path), join(dir, DOCUMENT));
      else if (dirname(item.path) !== to.path) ops.move(join(root, dirname(item.path)), dir);

      // An open item never names a closed parent (D-624): such a parent goes in its created entry.
      /** @type {Record<string, string>} */
      const detached = {};
      for (const [slot, parent] of Object.entries(parents)) {
        if (closed.has(to.id) || !closed.has(parent)) attachEdge(ctx, w, to.id, parent);
        else {
          detached[slot] = parent;
          console.log(
            `${to.id} ${slot} ${parent}: no containment edge, an open item under a closed parent (D-624); its created log entry names it`,
          );
        }
      }
      const repo = item.type === 'story' && parents.component ? (repos.get(parents.component) ?? null) : null;
      const log = logOf(item, { initial: statuses.initial, status: state.status, find: ids.find, repo, detached });
      const usage = usageOf(item);
      ops.write(join(dir, DOCUMENT), documentText(item));
      ops.write(join(dir, STATE), jsonText(state));
      ops.write(join(dir, ATTRIBUTES), jsonText(attributesOf(item, repo, itemDefinition(ctx, item.type))));
      ops.write(join(dir, LOG), jsonlText(log.entries));
      if (usage.length > 0) ops.write(join(dir, USAGE), jsonlText(usage));
    }
    write('containment');
  },
});
