/**
 * conditions.js — the record that conditions read, and the CEL environment
 * bound for one item (F-139 D7, Decision A5).
 *
 *   - `engineRecord(ctx, record)` adds to F-148's record (`store/record.js`)
 *     the two fields that need the item definition or the item lock:
 *     `closed`, true when the status is in the type's `closed` list
 *     (`statusesOf`, D-767), and `run` as `readRunState` reads it, so a
 *     crashed item reads `interrupted: <box>` (D-50). Every record that a
 *     condition reads comes through it, so the rule is in one place.
 *   - `statusHas(ctx, record, property)` is the one reader of a status
 *     property (D-64; F-174 D4): `closed` as `engineRecord` reads it, any
 *     other property by the item definition's `properties` (D-769).
 *   - `bindConditions(ctx, id)` evaluates CEL for the item `id`: `item(id)`
 *     and `children(type)` give records through `engineRecord`, the item
 *     whose flow runs as its current record (`itemRecord`), and
 *     `has_terminal()` is true when the process can open `/dev/tty` (D-30).
 *     `worktree_clean()` is true when no repo context has an uncommitted
 *     change, and `worktree_unchanged()` when no repo changed since the
 *     snapshot before the step (`steps/worktrees.js`, F-141 D6); with no
 *     snapshot, as in a gate, `worktree_unchanged()` throws.
 *     `conflict_free()` is true when no repo context has a merge in progress,
 *     an unmerged entry or a conflict marker added since the base tip that
 *     `join` recorded in the item's `state.json` (`joined`, F-183); a repo
 *     with no `joined` entry throws.
 *     `has_capacity()` is true when an entry of the box's `agents` has
 *     capacity (`firstWithCapacity`, F-141 D7); outside an agent box it throws.
 *     `signed(section, principal)` takes the pair's newest `signature` entry
 *     of the item's log (`newestSignatures`, F-155 D6): with none, or one that
 *     is not current for the document's text now (`currentText`, D-16), it is
 *     false and runs no `ssh-keygen`. Otherwise it throws when the backlog has
 *     no `config/allowed_signers` (Decision A4, D-496), and else is the result
 *     of `ssh-keygen -Y verify` (`verify`), which reads that file anew, while
 *     the entry is still the pair's newest and current when `verify` returns.
 *     A shop predicate runs its top-level plugin with `runPredicate`, in the
 *     backlog root, with the item's command view plus `args`: `0`, `1`, … to
 *     the call's arguments as plain JSON (`fromCelValue`; F-140 D7, Decision
 *     A6). `item_valid()` is true when `bl-validate`'s pass over the item
 *     finds nothing (`itemFindings`), and `graph_valid()` when its pass over
 *     the graphs finds nothing (`graphFindings`; F-145). A function that no
 *     feature binds yet throws `not bound: <name>` (`UNBOUND`).
 *
 * An evaluation that throws is an error whose message names the expression
 * (D-496): an absent key or an unbound function never counts as false.
 * `evaluate` gives a promise, because an adapter's capacity call is
 * asynchronous (F-141 D7).
 */

import { closeSync, openSync } from 'fs';
import { bindCel, fromCelValue, UNBOUND } from '../config/cel.js';
import { ALLOWED_SIGNERS, hasAllowedSigners, verify } from '../lib/ssh-signature.js';
import { firstWithCapacity } from '../steps/capacity.js';
import { runPredicate } from '../steps/plugin.js';
import { commandView } from '../steps/view.js';
import { changed, clean, conflictFree } from '../steps/worktrees.js';
import { DOCUMENT } from '../store/document.js';
import { childrenOf, graphValues } from '../store/graphs.js';
import { readState } from '../store/item-json.js';
import { backlogText, existingItem, itemDefinition, itemDir, printedType, statusesOf } from '../store/items.js';
import { LOG, readJsonl } from '../store/jsonl.js';
import { itemState, recordReader } from '../store/record.js';
import { currentText, newestSignatures } from '../store/signatures.js';
import { graphFindings, itemFindings } from '../store/validate.js';
import { readRunState } from './run-state.js';

/**
 * @typedef {import('../store/record.js').ItemRecord} ItemRecord
 * @typedef {import('./flow-set.js').FlowSet} FlowSet
 * @typedef {import('../steps/worktrees.js').RepoContext} RepoContext
 * @typedef {import('../steps/worktrees.js').RepoSnapshot} RepoSnapshot
 * @typedef {import('../store/items.js').StoreContext & { flowSet: FlowSet, bl?: (line: string) => Promise<string> }} EngineContext
 *   a store context with the flow set (the op context, `OpContext`, is one),
 *   and the op context's `{{#bl}}` runner (`blIn`), which the runner gives steps
 */

/**
 * Whether the record's status is in its type's `closed` list (`statusesOf`;
 * D-767): the record's `closed`, for a type with a flow and for one without.
 * @param {import('../store/items.js').StoreContext} ctx
 * @param {{ type: string, status: string }} record
 * @returns {boolean}
 */
const isClosed = (ctx, { type, status }) => statusesOf(ctx, type).closed.includes(status);

/**
 * Whether the item is closed, from its `state.json` alone (S-2108): the `closed` of its engine
 * record (`engineRecord`), for a caller that filters items before it builds their records.
 * @param {import('../store/items.js').StoreContext} ctx
 * @param {import('../store/items.js').Item} item
 * @returns {boolean}
 */
export const itemClosed = (ctx, item) => isClosed(ctx, { type: item.type, status: itemState(ctx, item).status });

/**
 * Why no flow runs on the item `id` (D-768; F-191 D4): the one message of `bl resume`, `bl outcome`
 * and a resumed invocation for a closed item, or undefined when its status is open. An entry needs
 * no such check: the load keeps closed statuses out of every `from`.
 * @param {import('../store/items.js').StoreContext} ctx
 * @param {string} id
 * @param {string} type
 * @param {string} status
 * @returns {string|undefined}
 */
export function closedRefusal(ctx, id, type, status) {
  if (!isClosed(ctx, { type, status })) return undefined;
  return `${id} is closed (status ${status}); no flow runs on a closed item; bl force ${id} /status <open status> reopens it`;
}

/**
 * F-148's record of an item with `closed` and the run state as `bl` reads it
 * (Decision A5).
 * @param {import('../store/items.js').StoreContext} ctx
 * @param {ItemRecord} record  a record of `recordReader`
 * @returns {ItemRecord}
 */
export function engineRecord(ctx, record) {
  // The record does not hold the run state's host, which readRunState needs.
  const state = /** @type {import('./run-state.js').State} */ (
    readState(ctx, /** @type {import('../store/items.js').Item} */ (itemDir(ctx, record.item_id)))
  );
  return {
    ...record,
    run: readRunState(ctx, record.item_id, state),
    closed: isClosed(ctx, record),
  };
}

/**
 * Whether the record's status has the status property `property` (D-64; F-174 D4): the one reader
 * of a status property. `closed` is true when the status is in the type's `closed` list, as
 * `engineRecord` reads it (D-767). Any other property is the item definition's
 * `properties[property]` (D-769) over the record, true only for the value `true`, for a type with
 * a flow and for one without. A property that the definition leaves out matches no status. The
 * expression reads the record through `engineRecord`, so `closed` is read from the given status,
 * and `item(item_id)` reads that record too. A shop predicate's command view is the item's
 * `state.json` (D-95) with only `{{status}}` replaced by the given status. `run` and `counters`
 * stay current, as do the record's fields with no logged history (`attributes`, …). An evaluation
 * that throws is an error that names the item and the expression.
 * @param {EngineContext} ctx
 * @param {ItemRecord} record  a record of `recordReader` or `engineRecord`; its `status` is the one read
 * @param {string} property  for example `closed` or `started`
 * @returns {Promise<boolean>}
 */
export async function statusHas(ctx, record, property) {
  if (property === 'closed') return isClosed(ctx, record);
  const { properties = {} } = itemDefinition(ctx, record.type);
  if (!Object.hasOwn(properties, property)) return false;
  const current = engineRecord(ctx, record);
  try {
    return (
      (await bindConditions(ctx, record.item_id, { current, asOf: current.status }).evaluate(
        properties[property],
        current,
      )) === true
    );
  } catch (error) {
    // The caller reads a property over many items: the error names the item (D-496).
    throw new Error(`${record.item_id}: ${/** @type {Error} */ (error).message}`, { cause: error });
  }
}

/**
 * The record of the item `other` as conditions read it: `current` when
 * `other` is the item of `current`, so that every lookup of the item whose
 * flow runs sees the status the invocation reached; otherwise
 * `engineRecord` of its record in `ctx`: the committed one, or in a box's
 * post-conditions and status gates the staged view (`stagedView`, F-182).
 * @param {EngineContext} ctx
 * @param {string} other  an item id
 * @param {ItemRecord} [current]  the record of the item whose flow runs
 * @returns {ItemRecord}
 */
export function itemRecord(ctx, other, current) {
  if (current !== undefined && itemDir(ctx, other)?.id === current.item_id) return current;
  return engineRecord(ctx, recordReader(ctx)(other));
}

/**
 * Whether the process has a terminal: it can open `tty` for reading (D-30).
 * `has_terminal()` and the runner's check of an interactive step call it
 * (F-141 D9). `null` is no terminal: a `bl-child` process has none, because
 * the children of a parent share the operator's terminal (F-184 D1).
 * @param {string|null} [tty]  the terminal, `/dev/tty`; `null` for none; a test seam
 */
export function hasTerminal(tty = '/dev/tty') {
  if (tty === null) return false;
  try {
    closeSync(openSync(tty, 'r'));
    return true;
  } catch {
    return false;
  }
}

/**
 * The CEL environment of the item `id` (D7), from `bindCel` with the
 * handlers of this feature over `UNBOUND`. Each call of `evaluate` reads the
 * records it needs anew.
 * @param {EngineContext} ctx
 * @param {string} id  the item's id in its printed form
 * @param {{ tty?: string|null, current?: ItemRecord, asOf?: string, repos?: readonly RepoContext[],
 *   snapshot?: readonly RepoSnapshot[], agents?: readonly string[] }} [options]
 *   `tty`: the file `has_terminal()` opens, a test seam; `current`: the record of the item
 *   whose flow runs, which `item()` and `children()` give for that item (`itemRecord`); `asOf`: the
 *   status that a shop predicate's command view reads as `{{status}}` in place of `state.json`'s,
 *   which `statusHas` gives;
 *   `repos`: the repo contexts that `worktree_clean()` and `conflict_free()` read; `snapshot`:
 *   the snapshot of `repos` before the step, which `worktree_unchanged()` compares with, given only to
 *   post-conditions (F-141 D6); `agents`: the `agents` list of the box, which
 *   `has_capacity()` reads (F-141 D7)
 * @returns {{ evaluate: (expr: string, record: ItemRecord) => Promise<unknown> }}
 */
export function bindConditions(ctx, id, { tty, current, asOf, repos = [], snapshot, agents } = {}) {
  const bound = bindCel(ctx.config.celInputs, {
    ...UNBOUND,
    has_capacity: async () => {
      if (agents === undefined) throw new Error('has_capacity() needs an agent box');
      return (await firstWithCapacity(ctx, agents)).name !== null;
    },
    worktree_clean: () => clean(repos),
    conflict_free: () => {
      const { joined = {} } = /** @type {{ joined?: Record<string, string> }} */ (
        readState(ctx, existingItem(ctx, id))
      );
      return conflictFree(repos, joined);
    },
    worktree_unchanged: () => {
      if (snapshot === undefined) throw new Error('worktree_unchanged() is a post-condition');
      return !changed(snapshot, repos);
    },
    item: (other) => itemRecord(ctx, other, current),
    children: (type) =>
      childrenOf(graphValues(ctx), id)
        .filter((child) => printedType(ctx, child) === type)
        .map((child) => itemRecord(ctx, child, current)),
    has_terminal: () => hasTerminal(tty),
    item_valid: () => itemFindings(ctx, [id]).length === 0,
    graph_valid: () => graphFindings(ctx).length === 0,
    signed: (section, principal) => {
      const item = existingItem(ctx, id);
      // The pair's newest signature entry (undefined for none) and its current text (null when it is not current).
      const read = () => {
        const newest = newestSignatures(readJsonl(ctx, item, LOG)).find(
          (signature) => signature.section === section && signature.principal === principal,
        );
        const text = newest && currentText(newest, backlogText(ctx, `${item.path}/${DOCUMENT}`) ?? '');
        return { entry: newest, signed: text ?? null };
      };
      const { entry, signed } = read();
      if (entry === undefined || signed === null) return false;
      if (!hasAllowedSigners(ctx.backlogDir)) throw new Error(`signed(): no ${ALLOWED_SIGNERS} in the backlog`);
      if (!verify(ctx.backlogDir, String(entry.sig), ALLOWED_SIGNERS, principal, signed)) return false;
      // A commit that ends while ssh-keygen runs (a section edit, a newer signature) can make the result stale:
      // read again, and keep it only for the same signature of the same text.
      const after = read();
      return after.entry?.sig === entry.sig && after.signed === signed;
    },
    predicate: (name, args) => {
      const itemCtx = { ...ctx, id, record: itemRecord(ctx, id, current) };
      const plugin = ctx.config.scope(null).plugin_registry.predicates[name];
      const status = asOf === undefined ? {} : { status: asOf };
      return runPredicate(itemCtx, plugin, commandView(itemCtx, { ...status, args: { ...args.map(fromCelValue) } }));
    },
  });
  return {
    async evaluate(expr, record) {
      try {
        return await bound.evaluate(expr, record);
      } catch (error) {
        throw new Error(`${expr}: ${String(/** @type {Error} */ (error).message).split('\n')[0]}`, { cause: error });
      }
    },
  };
}
