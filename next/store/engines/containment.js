/**
 * containment.js — the containment engine: the schema, the empty value, the
 * canonical form, the rules and the merge of its file. One rule reads
 * statuses: an open item names no closed parent. The file is keyed by child:
 * each child maps slot name → parent id, or → a list of parent ids for a slot
 * whose `max` is above 1. The child's item definition gives its slots
 * (`parents`), and a parent's gives its `child_limits`.
 *
 * A definition rule compares an entry with the configuration, here the item definitions of the
 * child and of its parents. So an entry that matched can break one after a change of a definition,
 * with no change of its own. `definitionRules` names them; the check runner (`graphs.js`) gives
 * their findings by the rules of `definition-rules.js`.
 */

import SCHEMA from '../schemas/graph-containment.schema.json' with { type: 'json' };
import { itemDefinition, printedType, statusesOf } from '../items.js';
import { byText, changedKeys, cycles, mergeByKey, sortedObject } from './keyed.js';

/**
 * @typedef {Record<string, Record<string, string|string[]>>} Containment
 * @typedef {import('../items.js').StoreContext} StoreContext
 * @typedef {StoreContext & { statusOf: import('../item-json.js').StatusOf,
 *   statusBefore: import('../item-json.js').StatusOf, created?: ReadonlySet<string> }} GraphContext
 *   the context of a graph check: a store context, the status of each item after the change
 *   (`statusOf`) and before it (`statusBefore`, none for an item that the change creates; the
 *   same as `statusOf` in a check of the files as they are), which the caller of `checkGraphs`
 *   gives; the store context's `asIs` for a check of the
 *   files as they are, which makes no rule on a change (`bl-validate`); and, for a check of a
 *   change, `created`, the printed ids of the items that the change creates, which had no graph
 *   entry before it
 * @typedef {{ item: string, rule: string, path: string, message: string }} Fault
 *   one broken rule; the check runner (`graphs.js`) adds the file
 */

/** The schema of the file. */
export const schema = SCHEMA;

/** The value of a missing file. */
export const empty = Object.freeze({});

/**
 * The definition rules of `check`: those that read the child's slots and the parent's child limits.
 * @type {ReadonlySet<string>}
 */
export const definitionRules = new Set(['slot', 'slot-shape', 'parent-type', 'slot-count', 'child-limit']);

/**
 * The canonical form: children and slot names sorted, each list slot
 * sorted with each repeat dropped, and each empty slot and each child with no
 * slot left dropped.
 * @param {Containment} value  a value that passes `schema`
 * @returns {Containment}
 */
export const canonical = (value) =>
  sortedObject(value, (slots) =>
    sortedObject(slots, (parents) => (typeof parents === 'string' ? parents : [...new Set(parents)].sort(byText))),
  );

/**
 * The keys whose entry changed, for the commit's trailers: each child whose slots differ.
 * @param {Containment} before  a value that passes `schema`
 * @param {Containment} after  a value that passes `schema`
 */
export const changed = (before, after) => changedKeys(canonical(before), canonical(after));

/**
 * The slots of the child `id`'s entry, or `{}` when it has none.
 * @param {Containment} value
 * @param {string} id
 */
const entryOf = (value, id) => (Object.hasOwn(value, id) ? value[id] : {});

/**
 * The parents of one slot of an entry, as a list.
 * @param {string|string[]} parents
 */
const listOf = (parents) => (typeof parents === 'string' ? [parents] : parents);

/**
 * The parents of the child `id`, in each slot, as one list.
 * @param {Containment} value
 * @param {string} id
 */
const parentsOf = (value, id) => Object.values(entryOf(value, id)).flatMap(listOf);

/**
 * The children of the item `parent`: each child whose entry names it in any
 * slot, in the order of the file's keys.
 * @param {Containment} value
 * @param {string} parent
 */
export const childrenOf = (value, parent) =>
  Object.keys(value).filter((child) => parentsOf(value, child).includes(parent));

/**
 * The ids that the entry of `id` names: the child and each
 * of its parents, or none when the file holds no entry for it.
 * @param {Containment} value  a value that passes `schema`
 * @param {string} id
 */
export const names = (value, id) => (Object.hasOwn(value, id) ? [id, ...parentsOf(value, id)] : []);

/**
 * @typedef {{ name: string, types: string[], min: number, max: number }} Slot
 *   one parent slot of an item definition's `parents`
 */

/**
 * The slot of the child's type that takes the parent: the first
 * of its type's `parents`, in their order, whose `types` holds the parent's
 * type. An id that is not in its printed form (`printedType`), and a type
 * with no such slot, are errors.
 * @param {StoreContext} ctx
 * @param {string} child  an id in its printed form
 * @param {string} parent  an id in its printed form
 * @returns {Slot}
 */
export function slotFor(ctx, child, parent) {
  const [type, parentType] = [child, parent].map((id) => {
    const found = printedType(ctx, id);
    if (found === undefined) throw new Error(`'${id}' is not an item id`);
    return found;
  });
  /** @type {Slot[]} */
  const slots = itemDefinition(ctx, type).parents ?? [];
  const slot = slots.find(({ types }) => types.includes(parentType));
  if (slot === undefined) throw new Error(`the type ${type} has no parent slot that takes a ${parentType}`);
  return slot;
}

/**
 * The name of the slot of the child's entry that holds `parent`, or
 * `undefined` when none does.
 * @param {Containment} value
 * @param {string} child
 * @param {string} parent
 */
export function slotHolding(value, child, parent) {
  const entry = entryOf(value, child);
  return Object.keys(entry).find((name) => listOf(entry[name]).includes(parent));
}

/**
 * The value with `parent` in the child's slot that takes it (`slotFor`): as
 * an id for a slot whose `max` is 1, and in a list otherwise. An edge that is
 * already there, in any slot of the child (`slotHolding`), gives the value
 * unchanged. A full slot is an error that names its holders and
 * `bl detach`. The value passed in does not
 * change.
 * @param {Containment} value
 * @param {string} child  an id in its printed form
 * @param {string} parent  an id in its printed form
 * @param {StoreContext} ctx
 * @returns {Containment}
 */
export function withEdge(value, child, parent, ctx) {
  if (slotHolding(value, child, parent) !== undefined) return value;
  const { name, max } = slotFor(ctx, child, parent);
  const entry = entryOf(value, child);
  const held = Object.hasOwn(entry, name) ? listOf(entry[name]) : [];
  if (held.length >= max) {
    throw new Error(`${child}'s slot ${name} holds ${held.join(', ')}; detach first: bl detach ${child} ${held[0]}`);
  }
  return { ...value, [child]: { ...entry, [name]: max <= 1 ? parent : [...held, parent] } };
}

/**
 * The value with `parent` taken out of whichever slot of the child holds it.
 * A slot left empty, and an entry left with no slot, go. A child whose slots
 * do not hold the parent is an error. The value passed in does not change.
 * @param {Containment} value
 * @param {string} child
 * @param {string} parent
 * @returns {Containment}
 */
export function withoutEdge(value, child, parent) {
  const name = slotHolding(value, child, parent);
  if (name === undefined) throw new Error(`${child} is not in ${parent}`);
  const { [name]: held, ...slots } = entryOf(value, child);
  const rest = listOf(held).filter((id) => id !== parent);
  // An id slot holds only the parent, so only a list slot keeps others.
  if (rest.length > 0) slots[name] = rest;
  const { [child]: _, ...others } = value;
  return Object.keys(slots).length === 0 ? others : { ...others, [child]: slots };
}

/**
 * The faults of the whole file by the kind rule: containment has no
 * cycle, so no item is its own ancestor (`cycles`, from child to parent).
 * @param {Containment} value  a value that passes `schema`
 * @returns {Fault[]}
 */
export const kind = (value) => cycles(value, (id) => parentsOf(value, id));

/**
 * The keys of a value for the merge: (child, slot) → parent for a slot
 * that holds an id, and (child, slot, parent) → `true` for a slot that holds
 * a list, so a list slot merges as a set. Each key is the JSON text of its
 * ids.
 * @param {Containment} value  a value that passes `schema`
 * @returns {Map<string, string|true>}
 */
const keysOf = (value) =>
  new Map(
    Object.entries(value).flatMap(([child, slots]) =>
      Object.entries(slots).flatMap(([slot, parents]) =>
        typeof parents === 'string'
          ? [/** @type {[string, string]} */ ([JSON.stringify([child, slot]), parents])]
          : parents.map((parent) => /** @type {[string, true]} */ ([JSON.stringify([child, slot, parent]), true])),
      ),
    ),
  );

/**
 * The three-way merge of the file: the keys of each value (`keysOf`)
 * merged by `mergeByKey`, then built back in canonical form. The value of the
 * file tells a list slot from an id slot, so the merge needs no item
 * definition. A conflict of a key, or a slot that the merge leaves holding an
 * id and a list, gives `null`.
 * @param {Containment} base  a value that passes `schema`
 * @param {Containment} ours  a value that passes `schema`
 * @param {Containment} theirs  a value that passes `schema`
 * @returns {Containment|null}
 */
export function merge(base, ours, theirs) {
  const merged = mergeByKey(keysOf(base), keysOf(ours), keysOf(theirs));
  if (merged === null) return null;
  /** @type {Containment} */
  const value = Object.create(null);
  for (const [key, parent] of merged) {
    const [child, slot, listed] = JSON.parse(key);
    const slots = (value[child] ??= Object.create(null));
    const held = slots[slot];
    if (listed === undefined ? held !== undefined : typeof held === 'string') return null;
    slots[slot] =
      listed === undefined ? /** @type {string} */ (parent) : [.../** @type {string[]} */ (held ?? []), listed];
  }
  return canonical(value);
}

/**
 * Whether an item is of a work type (`work_types` of `backlog.yaml`), by its id in its printed
 * form. An id of no item type is of none.
 * @param {StoreContext} ctx
 * @returns {(id: string) => boolean}
 */
export function ofWorkType(ctx) {
  /** @type {string[]} */
  const workTypes = ctx.config.scope(null).work_types ?? [];
  return (id) => workTypes.includes(printedType(ctx, id) ?? '');
}

/**
 * The parents of the item `id`, in the order of its type's slots and then of each slot's parents.
 * A slot of the entry that the type does not have gives none: the `slot` rule reports it.
 * @param {Containment} value
 * @param {string} id  an id in its printed form, of an item type
 * @param {StoreContext} ctx
 * @returns {string[]}
 */
function slotParents(value, id, ctx) {
  /** @type {Array<{ name: string }>} */
  const slots = itemDefinition(ctx, /** @type {string} */ (printedType(ctx, id))).parents ?? [];
  const entry = entryOf(value, id);
  return slots.flatMap(({ name }) => (Object.hasOwn(entry, name) ? listOf(entry[name]) : []));
}

/**
 * The work parent of the item `id`: its first parent of a work type (`ofWorkType`), in the order
 * of its type's slots and then of the slot's parents. `null` when it has none, and for an item
 * whose type is not a work type.
 * @param {Containment} value  a value that passes `schema`
 * @param {string} id  an id in its printed form
 * @param {StoreContext} ctx
 * @returns {string|null}
 */
export function workParent(value, id, ctx) {
  const isWork = ofWorkType(ctx);
  if (!isWork(id)) return null;
  return slotParents(value, id, ctx).find(isWork) ?? null;
}

/**
 * The nearest ancestor of each item type of the item `id`, as type → id. The walk goes up one
 * level at a time, through every slot, and reads each item's parents in slot order
 * (`slotParents`); of two ancestors of one type, the first that it meets is given. It reads each
 * item once, so a containment cycle (which the kind rule refuses) ends it, and the item is not
 * its own ancestor. A parent whose id is of no item type is left out: the check runner gives it
 * `no-item`.
 * @param {Containment} value  a value that passes `schema`
 * @param {string} id  an id in its printed form, of an item type
 * @param {StoreContext} ctx
 * @returns {Record<string, string>}
 */
export function ancestors(value, id, ctx) {
  // A Map, not a plain object: a type named `__proto__` would set the object's prototype.
  /** @type {Map<string, string>} */
  const found = new Map();
  const seen = new Set([id]);
  for (let level = [id]; level.length > 0;) {
    level = level.flatMap((item) =>
      slotParents(value, item, ctx).filter((parent) => {
        if (seen.has(parent) || printedType(ctx, parent) === undefined) return false;
        seen.add(parent);
        return true;
      }),
    );
    for (const item of level) {
      const type = /** @type {string} */ (printedType(ctx, item));
      if (!found.has(type)) found.set(type, item);
    }
  }
  return Object.fromEntries(found);
}

/**
 * The work unit of the item `id`: `null` for an item whose type is not in
 * `work_types`; the item's own id when it has no work parent (`workParent`);
 * else the work unit of its work parent. An item that the walk meets again (a
 * containment cycle, which the kind rule refuses) has no work unit, `null`.
 * @param {Containment} value  a value that passes `schema`
 * @param {string} id  an id in its printed form
 * @param {StoreContext} ctx
 * @returns {string|null}
 */
export function workUnit(value, id, ctx) {
  if (!ofWorkType(ctx)(id)) return null;
  /** @type {Set<string>} */
  const seen = new Set();
  // A loop, not a recursion, so a long chain of work parents cannot fill the call stack.
  for (let item = id; ;) {
    if (seen.has(item)) return null;
    seen.add(item);
    const parent = workParent(value, item, ctx);
    if (parent === null) return item;
    item = parent;
  }
}

/**
 * The work units of the item `id`: the item itself when it is its own work unit (`workUnit`), then
 * each work unit above it on any containment path, each once. So a story in two features has both,
 * and an item of no work type has the work units above it. The walk goes up one level at a time,
 * through every slot, in slot order (`slotParents`), and reads each item once, so a containment
 * cycle (which the kind rule refuses) ends it.
 * @param {Containment} value  a value that passes `schema`
 * @param {string} id  an id in its printed form, of an item type
 * @param {StoreContext} ctx
 * @returns {string[]}
 */
export function workUnits(value, id, ctx) {
  /** @type {string[]} */
  const found = [];
  const seen = new Set([id]);
  for (let level = [id]; level.length > 0;) {
    for (const item of level) if (workUnit(value, item, ctx) === item) found.push(item);
    level = level.flatMap((item) =>
      slotParents(value, item, ctx).filter((parent) => {
        if (seen.has(parent) || printedType(ctx, parent) === undefined) return false;
        seen.add(parent);
        return true;
      }),
    );
  }
  return found;
}

/**
 * The faults of the entries of `ids`, each an existing item of one of the
 * graph's node types, by the per-item rules: each slot of the entry is a
 * slot of the child's type (`slot`); a slot holds an id when its `max` is at
 * most 1 and a list when it is above 1 (`slot-shape`); each parent's
 * type is in its slot's `types` (`parent-type`); each slot of the child's type holds from `min` to
 * `max` parents (`slot-count`), so a child with no entry holds none; and each
 * parent holds no more children of the types of one of its `child_limits`
 * than its `max` (`child-limit`). An open item names no closed parent, a
 * closed item holds no open child, and a change adds no edge to a closed
 * parent (`closed-parent`, `closedParents`). A parent that is not an id in
 * its printed form gets no rule here: the check runner gives it `no-item`.
 * @param {Containment} value  a value that passes `schema`
 * @param {string[]} ids
 * @param {GraphContext} ctx
 * @param {unknown} _unitOf  the work unit of an item; the rank engine's rule reads it
 * @param {Containment} [before]  the value before the change (`checkGraphs`); `value` when absent
 * @returns {Fault[]}
 */
export function check(value, ids, ctx, _unitOf, before = value) {
  const typeOf = (/** @type {string} */ id) => printedType(ctx, id);
  const faults = ids.flatMap((child) => {
    const type = /** @type {string} */ (typeOf(child));
    /** @type {Array<{ name: string, types: string[], min: number, max: number }>} */
    const slots = itemDefinition(ctx, type).parents ?? [];
    const entry = entryOf(value, child);
    const fault = (/** @type {string} */ rule, /** @type {string} */ slot, /** @type {string} */ message) => ({
      item: child,
      rule,
      path: `/${child}/${slot}`,
      message,
    });
    const unknown = Object.keys(entry)
      .filter((name) => !slots.some((slot) => slot.name === name))
      .map((name) => fault('slot', name, `the type ${type} has no parent slot ${name}`));
    const bySlot = slots.flatMap(({ name, types, min, max }) => {
      const parents = Object.hasOwn(entry, name) ? listOf(entry[name]) : [];
      const shape =
        Object.hasOwn(entry, name) && (typeof entry[name] === 'string') !== max <= 1
          ? [
              fault(
                'slot-shape',
                name,
                max <= 1
                  ? `the slot ${name} takes at most 1 parent, so it holds an id, not a list`
                  : `the slot ${name} takes up to ${max} parents, so it holds a list, not an id`,
              ),
            ]
          : [];
      const wrongType = parents.flatMap((parent) => {
        const parentType = typeOf(parent);
        return parentType === undefined || types.includes(parentType)
          ? []
          : [fault('parent-type', name, `${parent} is a ${parentType}; the slot ${name} takes ${types.join(', ')}`)];
      });
      const count =
        parents.length < min || parents.length > max
          ? [fault('slot-count', name, `the slot ${name} holds ${parents.length} parents; it takes ${min} to ${max}`)]
          : [];
      return [...shape, ...wrongType, ...count];
    });
    const overLimit = [...new Set(parentsOf(value, child))].flatMap((parent) => {
      const parentType = typeOf(parent);
      if (parentType === undefined) return [];
      /** @type {Array<{ types: string[], max: number }>} */
      const limits = itemDefinition(ctx, parentType).child_limits ?? [];
      return limits
        .filter((limit) => limit.types.includes(type))
        .flatMap(({ types, max }) => {
          const children = childrenOf(value, parent).filter((other) => types.includes(typeOf(other) ?? '')).length;
          if (children <= max) return [];
          const slot = /** @type {string} */ (slotHolding(value, child, parent));
          return [
            fault('child-limit', slot, `${parent} holds ${children} children of ${types.join(', ')}; it takes ${max}`),
          ];
        });
    });
    return [...unknown, ...bySlot, ...overLimit];
  });
  return [...faults, ...closedParents(value, ids, ctx, before)];
}

/**
 * The `closed-parent` faults of the entries of `ids`, by the statuses that `ctx.statusOf` gives and the
 * `open` and `closed` lists of each type (`statusesOf`): each edge from an
 * open child to a closed parent, a rule on the state; and each edge to a
 * closed parent that `before` does not hold, whatever the child's status, a
 * rule on the change (a write adds or moves the edge). An edge between two
 * closed items that `before` holds is valid. Each edge gets one fault: from
 * the child when `ids` holds it, else from the parent, so the fault of a
 * write that closes a parent names each open child. An item whose status
 * `statusOf` does not give, or that is not one of its type's statuses, gets
 * no fault for its state here: the item checks report it.
 * @param {Containment} value  a value that passes `schema`
 * @param {string[]} ids
 * @param {GraphContext} ctx
 * @param {Containment} before  the value before the change; `value` for a check of a state
 * @returns {Fault[]}
 */
function closedParents(value, ids, ctx, before) {
  if (typeof ctx.statusOf !== 'function') {
    throw new Error("the graph check's context has no statusOf, the status of each item");
  }
  /** @type {Map<string, { status: string, open: boolean } | null>} */
  const states = new Map();
  /** The status of an item and whether it is open, or null when it is neither open nor closed. */
  const stateOf = (/** @type {string} */ id) => {
    if (!states.has(id)) {
      const type = printedType(ctx, id);
      const status = type === undefined ? undefined : ctx.statusOf(id);
      const lists = status === undefined ? null : statusesOf(ctx, /** @type {string} */ (type));
      const open = lists?.open.includes(/** @type {string} */ (status)) ?? false;
      const known = open || (lists?.closed.includes(/** @type {string} */ (status)) ?? false);
      states.set(id, known ? { status: /** @type {string} */ (status), open } : null);
    }
    return states.get(id) ?? null;
  };
  const named = new Set(ids);
  return Object.keys(value).flatMap((child) =>
    [...new Set(parentsOf(value, child))].flatMap((parent) => {
      const item = named.has(child) ? child : named.has(parent) ? parent : null;
      if (item === null) return [];
      // The parent first: a write touches few parents, and their children are read only when one is closed.
      const above = stateOf(parent);
      if (above === null || above.open) return [];
      const below = stateOf(child);
      const added = !parentsOf(before, child).includes(parent);
      if (!added && (below === null || !below.open)) return [];
      return [
        {
          item,
          rule: 'closed-parent',
          path: `/${child}/${slotHolding(value, child, parent)}`,
          message: below?.open
            ? `the open item ${child} (${below.status}) has the closed parent ${parent} (${above.status})`
            : `the edge from ${child} to the closed item ${parent} (${above.status}) is new; no edge may be added to a closed parent`,
        },
      ];
    }),
  );
}
