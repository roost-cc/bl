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
 *     of the type (D-40);
 *   - an attribute's `schema` that the value checker does not compile inside
 *     the schema of `attributes.json` (`attributeFaults`; F-145 S-1902;
 *     items.md, D-610), such as a `#/…` `$ref`, or a `$id` that two
 *     attributes of the type give. The store would refuse every write of the
 *     type; the start check names it at load.
 *
 * `notStatus` is the message that the flow set's check (`engine/derive.js`,
 * `checkFlow`) and the store check (`store/write.js`) share.
 */

import { attribute, schemaErrors } from './check.js';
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
 * The faults of the statuses of every item definition, each at the JSON
 * pointer of the value in the file that writes it.
 * @param {Configuration} config  a configuration that has loaded, so each definition has its shape
 * @returns {Fault[]}
 */
export function itemStatusFaults(config) {
  const env = celEnvironment(config.celInputs);
  return config.names('items').flatMap((name) => {
    const type = name.replace(/\.yaml$/, '');
    const { initial, statuses, properties = {}, attributes = [] } = config.file('items', name);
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
      // A property that compares `status` with a literal that is not a status of the type (D-40), once per literal.
      ...Object.entries(/** @type {Record<string, string>} */ (properties)).flatMap(([name, expr]) =>
        [...new Set(statusLiterals(env.parse(expr).ast))]
          .filter((literal) => !all.has(literal))
          .map((literal) =>
            fault(`/properties/${pointerToken(name)}`, 'property', `compares status with ${notStatus(type, literal)}`),
          ),
      ),
      ...attributeFaults(attributes).map(({ path, message }) => fault(path, 'schema', message)),
    ];
  });
}

/**
 * The faults of a type's attribute schemas, at load, not at the first write: the value checker
 * compiles them as a write does, all in the schema of `attributes.json` (`attributesSchema`).
 * Each attribute whose schema does not compile in that schema alone is a fault at
 * `/attributes/<i>/schema`. When none is, and the whole schema does not compile (for example two
 * attributes give one `$id`), that is one fault at `/attributes`.
 * @param {Attribute[]} attributes
 * @returns {Array<{ path: string, message: string }>}
 */
function attributeFaults(attributes) {
  if (attributes.length === 0) return [];
  const [whole, ...each] = schemaErrors([
    attributesSchema(attributes),
    ...attributes.map((a) => attributesSchema([a])),
  ]);
  const faults = each.flatMap((message, i) =>
    message === undefined ? [] : [{ path: `/attributes/${i}/schema`, message }],
  );
  return faults.length > 0 || whole === undefined ? faults : [{ path: '/attributes', message: whole }];
}

/**
 * @typedef {{ name: string, schema: object, required?: boolean }} Attribute
 *   one attribute of an item definition
 */

/**
 * The schema of an `attributes.json` with `attributes` (items.md, D-610): an
 * object whose keys are the attributes, each with its `schema`, and whose
 * `required` attributes must be there. The store checks each item's file by
 * it (`checkAttributes`), and the start check compiles each attribute in it.
 * @param {Attribute[]} attributes
 */
export const attributesSchema = (attributes) => ({
  type: 'object',
  properties: Object.fromEntries(attributes.map((a) => [a.name, a.schema])),
  required: attributes.filter((a) => a.required === true).map((a) => a.name),
  additionalProperties: false,
});
