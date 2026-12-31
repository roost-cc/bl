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
 *   two themes; no child of an epic names a theme and the epic holds no parent; an epic already
 *   holds another parent; an entry holds `parent` and an old slot; an old slot holds a list.
 * - It prints one line for each edge that the result neither holds nor implies through the chain
 *   of parents, for example the epic of a story that also has a `unit`.
 * - It writes the file in the form that `bl` writes, and only when the text changes. So a second
 *   run changes nothing.
 *
 * `--check` writes nothing. It prints one line for each entry that still holds `unit`, `epic` or
 * `theme`.
 *
 * Exit codes: 0 done (with `--check`: no entry holds an old slot); 1 a case stopped the migration,
 * `backlog.yaml` or the graph file has a fault, or (with `--check`) an entry holds an old slot;
 * 2 bad arguments, such as a `<dir>` that holds no `backlog.yaml`.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { MARKER, readYaml } from '../next/config/files.js';
import { configuredGraph, parseGraph } from '../next/store/graphs.js';
import { faultsText, jsonText } from '../next/store/item-json.js';

/** @typedef {import('../next/store/engines/containment.js').Containment} Containment */

/** The old parent slots, from the lowest level to the highest. */
const OLD_SLOTS = Object.freeze(['unit', 'epic', 'theme']);

/** The one parent slot. */
const PARENT = 'parent';

const USAGE = 'usage: migrate-parent-slot.js --backlog <dir> [--check]';

/**
 * Each child that holds an old slot, with the names of those slots.
 * @param {Containment} value
 * @returns {Array<{ child: string, slots: string[] }>}
 */
export const leftovers = (value) =>
  Object.entries(value).flatMap(([child, slots]) => {
    const old = OLD_SLOTS.filter((slot) => Object.hasOwn(slots, slot));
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
  let moved = 0;

  for (const [child, slots] of Object.entries(value)) {
    const old = OLD_SLOTS.filter((slot) => Object.hasOwn(slots, slot));
    if (old.length === 0) continue;
    const lists = old.filter((slot) => typeof slots[slot] !== 'string');
    for (const slot of lists) cases.push(`${child}: the old slot ${slot} holds a list`);
    if (Object.hasOwn(slots, PARENT)) cases.push(`${child}: holds the slot parent and the old slot ${old.join(', ')}`);
    if (lists.length > 0) continue;
    const { epic, theme } = /** @type {Record<string, string>} */ (slots);
    if (epic !== undefined) {
      if (!themesOf.has(epic)) themesOf.set(epic, new Map());
      const themes = /** @type {Map<string, string>} */ (themesOf.get(epic));
      if (theme !== undefined && !themes.has(theme)) themes.set(theme, child);
    }
    const entry = result[child];
    const kept = /** @type {string} */ (entry[/** @type {string} */ (old[0])]);
    for (const slot of old) delete entry[slot];
    entry[PARENT] = kept;
    moved++;
  }

  let themed = 0;
  for (const [epic, themes] of themesOf) {
    const held = Object.hasOwn(result, epic) ? Object.values(result[epic]).flat() : [];
    const named = [...themes].map(([theme, child]) => `${theme} (${child})`).join(', ');
    if (themes.size > 1) cases.push(`${epic}: its children name two themes: ${named}`);
    else if (themes.size === 0) {
      if (held.length === 0) cases.push(`${epic}: no child names a theme`);
    } else {
      const [theme] = themes.keys();
      const other = held.filter((parent) => parent !== theme);
      if (other.length > 0) cases.push(`${epic}: holds the parent ${other.join(', ')}, but its children name ${named}`);
      else if (held.length === 0) {
        result[epic] = { ...result[epic], [PARENT]: /** @type {string} */ (theme) };
        themed++;
      }
    }
  }

  if (cases.length > 0) throw new Error(['the containment graph cannot be migrated:', ...cases].join('\n  '));
  return { value: result, moved, themed, dropped: droppedEdges(value, result) };
}

/**
 * Each edge of `before` that `after` neither holds nor implies: the parent is not an ancestor of
 * the child in `after`, through any slot.
 * @param {Containment} before
 * @param {Containment} after
 * @returns {Edge[]}
 */
function droppedEdges(before, after) {
  /** @param {string} id */
  const parentsOf = (id) => (Object.hasOwn(after, id) ? Object.values(after[id]).flat() : []);
  /** @param {string} id */
  const ancestorsOf = (id) => {
    const seen = new Set();
    const queue = parentsOf(id);
    while (queue.length > 0) {
      const next = /** @type {string} */ (queue.shift());
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(...parentsOf(next));
    }
    return seen;
  };
  return Object.entries(before).flatMap(([child, slots]) => {
    const kept = ancestorsOf(child);
    return Object.entries(slots).flatMap(([slot, parents]) =>
      [parents]
        .flat()
        .filter((parent) => !kept.has(parent))
        .map((parent) => ({ child, slot, parent })),
    );
  });
}

/**
 * The migration's command line: reads `--backlog <dir>` and `--check`, and gives the exit code.
 * @param {string[]} argv  the arguments after the script's path
 * @param {{ out: (line: string) => void, err: (line: string) => void }} io  write one line to
 *   stdout or to stderr
 * @returns {number} the exit code
 */
export function main(argv, { out, err }) {
  /** @type {{ backlog?: string, check?: boolean }} */
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: { backlog: { type: 'string' }, check: { type: 'boolean' } } }));
  } catch (e) {
    err(`${/** @type {Error} */ (e).message}\n${USAGE}`);
    return 2;
  }
  // An empty value would make `join` read the backlog of the current directory.
  if (!values.backlog || !existsSync(join(values.backlog, MARKER))) {
    err(`${values.backlog ? `${values.backlog}: no ${MARKER}\n` : ''}${USAGE}`);
    return 2;
  }
  const dir = values.backlog;
  const config = join(dir, MARKER);
  const read = readYaml(config);
  if ('faults' in read) {
    err(faultsText(config, read.faults));
    return 1;
  }
  const configured = read.value.graphs ?? [];
  if (!Array.isArray(configured)) {
    err(`${config}: graphs is not a list`);
    return 1;
  }
  /** @type {import('../next/store/graphs.js').ConfiguredGraph | undefined} */
  const entry = configured.find((graph) => graph?.engine === 'containment');
  if (entry === undefined) {
    err(`${config}: no graph has the engine containment`);
    return 1;
  }
  const graph = configuredGraph(entry);
  const path = join(dir, graph.path);
  const text = existsSync(path) ? readFileSync(path, 'utf8') : null;
  /** @type {Containment} */
  let value;
  try {
    value = parseGraph(graph, text);
  } catch (e) {
    err(/** @type {Error} */ (e).message);
    return 1;
  }

  if (values.check) {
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
  if (text !== null && after !== text) writeFileSync(path, after);
  out(
    `${graph.path}: moved ${migrated.moved} entries, gave ${migrated.themed} epics a theme, dropped ${migrated.dropped.length} edges`,
  );
  return 0;
}

if (import.meta.main) {
  process.exitCode = main(process.argv.slice(2), {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  });
}
