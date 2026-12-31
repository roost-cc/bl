#!/usr/bin/env node
/**
 * migrate-parent-slot.js — a one-time migration of a backlog's containment graph from the parent
 * slots `unit`, `epic` and `theme` to the one slot `parent`.
 *
 *   node scripts/migrate-parent-slot.js --backlog <dir> [--check]
 *
 * Run it once, after `bl-reseed` brought the item definitions with the slot `parent` into the
 * backlog's `config/`, and while no `bl` run is active. It reads and writes only the file of the
 * graph whose engine is `containment` in `<dir>/backlog.yaml`, and it commits nothing.
 *
 * - Each entry that holds `unit`, `epic` or `theme` keeps one parent, the one at the lowest level,
 *   in the slot `parent`: the parent of `unit`, else of `epic`, else of `theme`. Every other slot
 *   of the entry, such as `component`, stays.
 * - Each entry that holds an `epic` and a `theme` names that theme for that epic, and the epic's
 *   own entry gets the theme in `parent`. So an item keeps its theme through its epic.
 * - It writes nothing, names each case on stderr and exits 1 when: the children of an epic name
 *   two themes; no child of an epic names a theme and the epic holds no parent; the slot parent of
 *   an epic holds another parent than the theme of its children, or a list; an entry holds
 *   `parent` and an old slot; an old slot holds a list. One run names every case.
 * - It prints one line for each old slot that it gave up and that the result does not imply
 *   through the chain of parents, for example the epic of a story that also has a `unit`.
 * - It writes the file in the form that `bl` writes, and only when the text changes. So a second
 *   run changes nothing. It reads the configuration and the graph file as `bl` reads them, and
 *   writes as `bl` writes: under the backlog lock, which every `bl` store write takes, and by a
 *   replacement of the whole file, which fails and keeps the file when another writer changed it
 *   after the script read it. A graph file that leaves the backlog through a link is an error.
 *
 * `--check` writes nothing to the backlog and takes no lock. It prints one line for each entry
 * that still holds `unit`, `epic` or `theme`.
 *
 * Exit codes: 0 done (with `--check`: no entry holds an old slot); 1 a case stopped the migration,
 * the configuration or the graph file has a fault or cannot be read, the backlog lock cannot be
 * taken, another writer changed the graph file, or (with `--check`) an entry holds an old slot;
 * 2 bad arguments, such as a `<dir>` that holds no file `backlog.yaml`.
 */

import { statSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { MARKER, operatorDir } from '../next/config/files.js';
import { KINDS } from '../next/config/kinds.js';
import { loadConfiguration } from '../next/config/load.js';
import { atomicWriteFile } from '../next/lib/atomic-write.js';
import { withLock } from '../next/lib/lock.js';
import { descendantsIn, graphOfEngine, parseGraph } from '../next/store/graphs.js';
import { jsonText } from '../next/store/item-json.js';
import { backlogText } from '../next/store/items.js';

/**
 * @typedef {import('../next/store/engines/containment.js').Containment} Containment
 * @typedef {import('../next/store/graphs.js').Graph} Graph
 */

/** The old parent slots, from the lowest level to the highest. */
const OLD_SLOTS = Object.freeze(['unit', 'epic', 'theme']);

/** The one parent slot. */
const PARENT = 'parent';

const USAGE = 'usage: migrate-parent-slot.js --backlog <dir> [--check]';

/**
 * The old slots that an entry holds, from the lowest level to the highest.
 * @param {Containment[string]} slots  the entry's slots
 */
const oldSlots = (slots) => OLD_SLOTS.filter((slot) => Object.hasOwn(slots, slot));

/**
 * Each child that holds an old slot, with the names of those slots.
 * @param {Containment} value
 * @returns {Array<{ child: string, slots: string[] }>}
 */
export const leftovers = (value) =>
  Object.entries(value).flatMap(([child, slots]) => {
    const old = oldSlots(slots);
    return old.length === 0 ? [] : [{ child, slots: old }];
  });

/**
 * @typedef {{ child: string, slot: string, parent: string }} Edge
 *   one edge of the graph: the child names the parent in the slot
 */

/**
 * The graph `value` with every old slot moved to `parent`, and each epic given the theme of its
 * children; `value` itself stays as it is.
 * @param {Containment} value
 * @returns {{ value: Containment, moved: number, themed: number, dropped: Edge[] }}
 *   the new graph, the number of entries that moved, the number of epics that got a theme, and
 *   each edge of `value` that the new graph neither holds nor implies
 * @throws {Error} one error that names each case that stops the migration
 */
export function migrate(value) {
  /** @type {string[]} */
  const cases = [];
  /** @type {Containment} */
  const result = structuredClone(value);
  /** Each epic → the themes that its children name, each with the first child that names it. */
  /** @type {Map<string, Map<string, string>>} */
  const themesOf = new Map();
  /** Each old slot that a moved entry gave up for a lower one: an edge that the result may drop. */
  /** @type {Edge[]} */
  const displaced = [];
  let moved = 0;

  for (const [child, slots] of Object.entries(value)) {
    const old = oldSlots(slots);
    if (old.length === 0) continue;
    const lists = old.filter((slot) => typeof slots[slot] !== 'string');
    for (const slot of lists) cases.push(`${child}: the old slot ${slot} holds a list`);
    const mixed = Object.hasOwn(slots, PARENT);
    if (mixed) cases.push(`${child}: holds the slot parent and the old slot ${old.join(', ')}`);
    // The epic and the theme of a child are evidence for the epic's theme, also when another slot
    // of the child stops the migration: so one run names every case. A theme that holds a list is
    // no evidence, but the epic is still checked.
    const { epic, theme } = slots;
    if (typeof epic === 'string') {
      if (!themesOf.has(epic)) themesOf.set(epic, new Map());
      const themes = /** @type {Map<string, string>} */ (themesOf.get(epic));
      if (typeof theme === 'string' && !themes.has(theme)) themes.set(theme, child);
    }
    if (lists.length > 0 || mixed) continue;
    const entry = result[child];
    const [kept, ...rest] = old.map((slot) => ({ child, slot, parent: /** @type {string} */ (slots[slot]) }));
    for (const slot of old) delete entry[slot];
    entry[PARENT] = /** @type {Edge} */ (kept).parent;
    displaced.push(...rest);
    moved++;
  }

  let themed = 0;
  for (const [epic, themes] of themesOf) {
    // Only the epic's own slot parent holds its theme; any other slot is no theme. An epic whose
    // entry a case stopped still holds its slots as they were.
    const held = Object.hasOwn(result, epic) ? result[epic][PARENT] : undefined;
    const named = [...themes].map(([theme, child]) => `${theme} (${child})`).join(', ');
    if (themes.size > 1) cases.push(`${epic}: its children name two themes: ${named}`);
    if (held !== undefined && typeof held !== 'string') cases.push(`${epic}: the slot parent holds a list`);
    else if (held !== undefined && themes.size > 0 && !themes.has(held)) {
      cases.push(`${epic}: holds the parent ${held}, but its children name ${named}`);
    } else if (held === undefined && themes.size === 0) cases.push(`${epic}: no child names a theme`);
    else if (held === undefined && themes.size === 1) {
      const [theme] = themes.keys();
      // An own key, also for an id such as `__proto__`, which an assignment would take as the
      // object's prototype.
      const slots = { ...(Object.hasOwn(result, epic) ? result[epic] : {}), [PARENT]: /** @type {string} */ (theme) };
      Object.defineProperty(result, epic, { value: slots, enumerable: true, writable: true, configurable: true });
      themed++;
    }
  }

  if (cases.length > 0) throw new Error(['the containment graph cannot be migrated:', ...cases].join('\n  '));
  return { value: result, moved, themed, dropped: droppedEdges(displaced, result) };
}

/**
 * Each edge of `edges` that `after` does not imply: its parent is not an ancestor of its child in
 * `after`, through any slot.
 * @param {Edge[]} edges  the old slots that the migration gave up
 * @param {Containment} after
 * @returns {Edge[]}
 */
const droppedEdges = (edges, after) =>
  edges.filter(({ child, parent }) => !descendantsIn(after, parent).includes(child));

/**
 * The migration's command line: reads `--backlog <dir>` and `--check`, and gives the exit code.
 * @param {string[]} argv  the arguments after the script's path
 * @param {{ out: (line: string) => void, err: (line: string) => void }} io  write one line to
 *   stdout or to stderr
 * @param {{ operator?: string }} [options]  `operator` the operator's configuration directory
 * @returns {Promise<number>} the exit code
 */
export async function main(argv, { out, err }, { operator = operatorDir() } = {}) {
  /** @type {{ backlog?: string, check?: boolean }} */
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: { backlog: { type: 'string' }, check: { type: 'boolean' } } }));
  } catch (e) {
    err(`${/** @type {Error} */ (e).message}\n${USAGE}`);
    return 2;
  }
  // An empty value would make `join` read the backlog of the current directory.
  if (!values.backlog) {
    err(USAGE);
    return 2;
  }
  const dir = values.backlog;
  // Each failure of the file system, such as a link loop or a lock path that is no directory, and
  // each fault of the configuration is one line on stderr and exit 1.
  try {
    if (!statSync(join(dir, MARKER), { throwIfNoEntry: false })?.isFile()) {
      err(`${dir}: no ${MARKER} file\n${USAGE}`);
      return 2;
    }
    // The configuration and the graph as bl reads them: the schema of each file, one graph of each
    // engine and of each name (`graphs`), and a graph file inside the backlog (`backlogText`).
    /** @type {import('../next/store/items.js').StoreContext} */
    const ctx = {
      backlogDir: dir,
      config: loadConfiguration({ backlogDir: dir, operatorDir: operator, kinds: KINDS }),
    };
    const graph = graphOfEngine(ctx, 'containment');
    if (graph === null) {
      err(`${join(dir, MARKER)}: no graph has the engine containment`);
      return 1;
    }
    const check = values.check === true;
    const run = () => migrateFile(ctx, graph, check, { out, err });
    // `--check` only reads, so it takes no lock and writes nothing, also to a read-only backlog. The
    // migration runs under the backlog lock, which every bl store write takes: no bl writer changes
    // the graph file between the read and the write.
    return check ? run() : await withLock(dir, run);
  } catch (e) {
    err(/** @type {Error} */ (e).message);
    return 1;
  }
}

/**
 * Read the graph file of `graph`, and print its leftovers (`check`) or migrate it.
 * @param {import('../next/store/items.js').StoreContext} ctx
 * @param {Graph} graph
 * @param {boolean} check
 * @param {{ out: (line: string) => void, err: (line: string) => void }} io
 * @returns {number} the exit code
 */
function migrateFile(ctx, graph, check, { out, err }) {
  /** @type {string|null} */
  let text;
  /** @type {Containment} */
  let value;
  try {
    try {
      text = backlogText(ctx, graph.path);
    } catch (e) {
      // The error of a read, such as EISDIR, does not name the file; the store's own errors do.
      const error = /** @type {NodeJS.ErrnoException} */ (e);
      throw error.code === undefined ? error : new Error(`${graph.path}: ${error.message}`);
    }
    value = parseGraph(graph, text);
  } catch (e) {
    err(/** @type {Error} */ (e).message);
    return 1;
  }

  if (check) {
    const left = leftovers(value);
    for (const { child, slots } of left) out(`${child}: ${slots.join(', ')}`);
    return left.length > 0 ? 1 : 0;
  }

  let migrated;
  try {
    migrated = migrate(value);
  } catch (e) {
    err(/** @type {Error} */ (e).message);
    return 1;
  }
  for (const { child, slot, parent } of migrated.dropped) out(`dropped: ${child} ${slot} ${parent}`);
  const after = jsonText(graph.module.canonical(migrated.value));
  // With no file, the graph is empty and so is its migration: there is nothing to write.
  // As bl writes a backlog file: a crash leaves the old file whole, and an edit that another
  // writer made after the read fails the write (ECHANGED) and stays.
  if (text !== null && after !== text) {
    try {
      atomicWriteFile(ctx.backlogDir, join(ctx.backlogDir, graph.path), after, { preserve: true, unchanged: text });
    } catch (e) {
      err(/** @type {Error} */ (e).message);
      return 1;
    }
  }
  out(
    `${graph.path}: moved ${migrated.moved} entries, gave ${migrated.themed} epics a theme, dropped ${migrated.dropped.length} edges`,
  );
  return 0;
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2), {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  });
}
