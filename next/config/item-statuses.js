/**
 * item-statuses.js — the start check of the statuses of each item definition
 * (F-191 D1; items.md, "Statuses of an item type", D-767 to D-769).
 *
 * The schema (`schemas/items.schema.json`) checks each key of `initial`,
 * `statuses` and `properties` alone. It cannot see across them, so
 * `itemStatusFaults(config)` does, and `startFaults` (`commands/dispatch.js`)
 * adds its faults:
 *
 *   - a status in both the `open` and the `closed` list;
 *   - an `initial` that is not in the `open` list;
 *   - a property that compares `status` with a literal that is not a status
 *     of the type (D-40).
 *
 * `notStatus` and `propertyFaults` are the message and the property check
 * that the flow set's own check (`engine/derive.js`, `checkFlow`) shares.
 */

import { attribute } from './check.js';
import { celEnvironment, statusLiterals } from './cel.js';
import { pointerToken } from './files.js';

/** @typedef {import('./files.js').Fault} Fault */
/** @typedef {import('./load.js').Configuration} Configuration */

/**
 * The message for a status that the item type `type` does not have.
 * @param {string} type
 * @param {string} status
 */
export const notStatus = (type, status) => `'${status}' is not a status of the item type '${type}'`;

/**
 * Each property of `properties` that compares `status` with a literal that is
 * not a status of the item type `type` (D-40): its name and the message, once
 * per literal.
 * @param {string} type
 * @param {Record<string, string>} properties  property name → its CEL condition
 * @param {(status: string) => boolean} hasStatus
 * @param {import('@marcbachmann/cel-js').Environment} env  the environment that parses the conditions
 * @returns {{ name: string, message: string }[]}
 */
export function propertyFaults(type, properties, hasStatus, env) {
  return Object.entries(properties).flatMap(([name, expr]) =>
    [...new Set(statusLiterals(env.parse(expr).ast))]
      .filter((literal) => !hasStatus(literal))
      .map((literal) => ({ name, message: `compares status with ${notStatus(type, literal)}` })),
  );
}

/**
 * The faults of the statuses of every item definition, each at the JSON
 * pointer of the value in the file that writes it.
 * @param {Configuration} config  a configuration that has loaded, so each definition has its shape
 * @returns {Fault[]}
 */
export function itemStatusFaults(config) {
  const env = celEnvironment(config.celInputs);
  return config.names('items').flatMap((name) => {
    const type = name.replace(/\.yaml$/, '');
    const { initial, statuses, properties = {} } = config.file('items', name);
    const layers = /** @type {import('./layers.js').Layer[]} */ (config.layers('items', name));
    /** @type {(path: string, rule: string, message: string) => Fault} */
    const fault = (path, rule, message) => ({ ...attribute(path, layers), rule, message });
    const all = new Set([...statuses.open, ...statuses.closed]);
    return [
      ...statuses.closed.flatMap((status, i) =>
        statuses.open.includes(status)
          ? [fault(`/statuses/closed/${i}`, 'status', `'${status}' is in both the open and the closed list`)]
          : [],
      ),
      ...(statuses.open.includes(initial)
        ? []
        : [fault('/initial', 'initial', `initial '${initial}' is not an open status of the item type '${type}'`)]),
      ...propertyFaults(type, properties, (status) => all.has(status), env).map((f) =>
        fault(`/properties/${pointerToken(f.name)}`, 'property', f.message),
      ),
    ];
  });
}
