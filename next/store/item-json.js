/**
 * item-json.js — an item's `state.json` and `attributes.json`: read and check.
 *
 * `state.json` is checked against `config/schemas/state.schema.json`.
 * `checkAttributes` checks `attributes.json` against a schema made from the
 * attributes of the item's type: each key must be an attribute that the type
 * declares, each value must pass that attribute's `schema`, and each
 * `required` attribute must be there. Both checks run on `checkValue` of
 * `config/check.js`, and give its faults, whose `file` the caller names.
 *
 * A read of `attributes.json` (`readAttributes`) checks only that the file
 * holds a JSON object. An item definition can change after the item was
 * written, so the read gives what the file holds: only a write and the
 * validation compare the attributes with the definition.
 */

import { checkValue } from '../config/check.js';
import { attributesSchema } from '../config/item-statuses.js';
import STATE_SCHEMA from '../config/schemas/state.schema.json' with { type: 'json' };
import { backlogText } from './items.js';

/**
 * @typedef {import('../config/files.js').Fault} Fault
 * @typedef {import('./items.js').StoreContext} StoreContext
 * @typedef {import('./items.js').Item} Item
 */

/** The file names of the two item JSON files. */
export const STATE = 'state.json';
export const ATTRIBUTES = 'attributes.json';

/**
 * The text of an item JSON file as the store writes it: two spaces of indent
 * and one newline at the end.
 * @param {unknown} value
 */
export const jsonText = (value) => `${JSON.stringify(value, null, 2)}\n`;

/**
 * The value of a JSON file's text, or the fault of a text that is not JSON.
 * @param {string} text
 * @returns {{ value: unknown } | { fault: Fault }}
 */
export function parseJson(text) {
  try {
    return { value: JSON.parse(text) };
  } catch (e) {
    return { fault: { file: '', path: '', rule: 'json', message: /** @type {Error} */ (e).message } };
  }
}

/**
 * A JSON file's text checked by `check`: its faults, a `json` fault when it
 * is not JSON, and its value when it has none. The store write and the reads
 * of the item JSON files share it.
 * @param {string} text
 * @param {(value: any) => Fault[]} check
 * @returns {{ faults: Fault[], value: unknown }}
 */
export function jsonFile(text, check) {
  const parsed = parseJson(text);
  const faults = 'fault' in parsed ? [parsed.fault] : check(parsed.value);
  return { faults, value: faults.length === 0 ? /** @type {{ value: unknown }} */ (parsed).value : undefined };
}

/**
 * The text of one fault after the file that holds it: ` line <n>` in a JSON
 * Lines file, then `: <rule>`, ` (<section>)`, ` at <path>` and `: <message>`
 * where the fault has them. The store write's findings and the errors of
 * the reads share it.
 * @param {{ rule: string, line?: number, section?: string|null, path?: string, message?: string }} fault
 */
export const faultText = (fault) =>
  `${fault.line === undefined ? '' : ` line ${fault.line}`}: ${fault.rule}` +
  `${fault.section == null ? '' : ` (${fault.section})`}${fault.path ? ` at ${fault.path}` : ''}` +
  `${fault.message === undefined ? '' : `: ${fault.message}`}`;

/**
 * The text of the error of `throwFaults`: the backlog file `path` and each of
 * `faults` on a line of its own.
 * @param {string} path
 * @param {Array<Fault & { line?: number }>} faults
 */
export const faultsText = (path, faults) => faults.map((fault) => `${path}${faultText(fault)}`).join('\n');

/**
 * Throw an error that names the backlog file `path` and gives each of
 * `faults` on a line of its own, when there is any.
 * @param {string} path
 * @param {Array<Fault & { line?: number }>} faults
 */
export function throwFaults(path, faults) {
  if (faults.length > 0) throw new Error(faultsText(path, faults));
}

/**
 * The value of the item's JSON file `file`, checked by `check`, or `null`
 * when it is not there. A file that is not JSON or fails `check` is an error
 * that names it and each fault. The reads of `findings.json` share it
 * (`findings.js`).
 * @param {StoreContext} ctx
 * @param {Item} item
 * @param {string} file
 * @param {(value: any) => Fault[]} check
 */
export function readJson(ctx, item, file, check) {
  const path = `${item.path}/${file}`;
  const text = backlogText(ctx, path);
  if (text === null) return null;
  const { faults, value } = jsonFile(text, check);
  throwFaults(path, faults);
  return value;
}

/**
 * The item's `state.json`, checked against the state schema, or `null` when
 * it has none.
 * @param {StoreContext} ctx
 * @param {Item} item
 */
export const readState = (ctx, item) => readJson(ctx, item, STATE, checkState);

/**
 * @typedef {(id: string) => string|undefined} StatusOf
 *   the status of the item with this printed id, as a graph check reads it
 */

/**
 * The status reader of a graph check (`containment.check`): the
 * `status` of the item's `state.json`, the item found by `find` and the file's
 * text read by `read`. It gives undefined for an id that `find` gives no item
 * for, and for a `state.json` that is missing, is not JSON or holds no text
 * `status`: the item checks report those faults.
 * @param {(id: string) => Item|null} find
 * @param {(path: string) => string|null} read
 * @returns {StatusOf}
 */
export function statusReader(find, read) {
  return (id) => {
    const item = find(id);
    const text = item === null ? null : read(`${item.path}/${STATE}`);
    const parsed = text === null ? null : parseJson(text);
    const status = parsed !== null && 'value' in parsed ? /** @type {any} */ (parsed.value)?.status : undefined;
    return typeof status === 'string' ? status : undefined;
  };
}

/** The schema that a read of `attributes.json` checks: a JSON object. */
const OBJECT = { type: 'object' };

/**
 * The item's `attributes.json` as the file holds it, or `null` when it has
 * none. A file that is not JSON or holds no JSON object is an error that
 * names it. The read does not compare the value with the attributes of the
 * item's type (`checkAttributes`): an item may differ from a definition that
 * changed after it was written.
 * @param {StoreContext} ctx
 * @param {Item} item
 */
export const readAttributes = (ctx, item) => readJson(ctx, item, ATTRIBUTES, (value) => checkValue(OBJECT, value));

/**
 * The faults of a `state.json` value by the state schema, and, for a value
 * that passes it, a `session` whose `box` is not the box of `active: <box>`,
 * `waiting: <box>` or `gated before: <box>`, or with `idle` the box `next`,
 * and an `applied` whose `box` is not the box of `active: <box>`: a schema
 * cannot compare two fields.
 * @param {unknown} state
 * @returns {Fault[]}
 */
export function checkState(state) {
  const faults = checkValue(STATE_SCHEMA, state);
  if (faults.length > 0) return faults;
  const { run, session, applied, next } =
    /** @type {{ run: string, session?: { box: string }, applied?: { box: string }, next?: string }} */ (state);
  // With `idle`, the session is the one of the box `next`.
  const ofRun =
    run === 'idle'
      ? next === session?.box
      : ['active', 'waiting', 'gated before'].map((kind) => `${kind}: ${session?.box}`).includes(run);
  if (session !== undefined && !ofRun) {
    faults.push({
      file: '',
      path: '/session/box',
      rule: 'session',
      message:
        run === 'idle'
          ? "the session's box must be the box of 'next'"
          : `the session's box must be the box of '${run}'`,
    });
  }
  if (applied !== undefined && run !== `active: ${applied.box}`) {
    faults.push({
      file: '',
      path: '/applied/box',
      rule: 'applied',
      message: `the applied box must be the box of '${run}'`,
    });
  }
  return faults;
}

/** The schema of each item definition's `attributes.json`, made once. */
const attributeSchemas = new WeakMap();

/**
 * The schema of `attributes.json` for an item definition
 * (`attributesSchema` of its `attributes`), made once.
 * @param {Record<string, any>} definition
 */
function attributesSchemaOf(definition) {
  let schema = attributeSchemas.get(definition);
  if (schema === undefined) {
    schema = attributesSchema(definition.attributes ?? []);
    attributeSchemas.set(definition, schema);
  }
  return schema;
}

/**
 * The faults of an `attributes.json` value by the attributes of the item's
 * type: one for each undeclared key (`additionalProperties`), each value that
 * fails its attribute's `schema`, and each missing `required` attribute.
 * @param {unknown} attributes
 * @param {Record<string, any>} definition  the item definition
 * @returns {Fault[]}
 */
export const checkAttributes = (attributes, definition) => checkValue(attributesSchemaOf(definition), attributes);
