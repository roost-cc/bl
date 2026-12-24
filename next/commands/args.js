/**
 * args.js — an `args` map to `add_argument` calls (F-138 D3).
 *
 * The one place that does this: for an op's declared arguments and actions
 * (`addOpArgs`, F-150 D2), and for a flow entry's `args:` (D-424, F-152 D6),
 * whose `sets` and `steps` are `bl`'s and not `add_argument`'s, so they are
 * removed first (F-152 D4). `complete` is `bl-complete`'s (F-171 D4):
 * `complete: 'item'` marks an argument whose value is an item id, and
 * `complete: 'variable'` one whose value is a CEL expression over a selected
 * record (S-2193). `addArgs` removes both.
 */

import { isDeepStrictEqual } from 'util';
import { parse } from 'yaml';

/** The arguments that every command has after its op's `args` (F-138 D3 step 2). */
export const COMMAND_ARGS = Object.freeze({ '--json': { action: 'store_true', help: 'print the records as JSON' } });

/** The positional `id` of an op that acts on one item, whose value `bl-complete` completes (F-171 D4). */
export const ITEM_ID = Object.freeze({ id: Object.freeze({ help: 'the item', complete: 'item' }) });

/**
 * The value of the argument `option` as a JavaScript RegExp with `flags`
 * (`list --grep`, `item search`). A value that does not compile is an error
 * that names `option`.
 * @param {string} option
 * @param {string} value
 * @param {string} [flags]
 * @returns {RegExp}
 */
export function regexArg(option, value, flags) {
  try {
    return new RegExp(value, flags);
  } catch (e) {
    throw new Error(`${option}: ${/** @type {Error} */ (e).message}`);
  }
}

/**
 * The value of an argument's `text` read as YAML 1.2 with the `yaml` library,
 * so `3` is a number, `[bl, km]` a list and `done` a string (`bl force`'s
 * value, `bl new`'s attributes; F-190 D3). A text that is not YAML, and a
 * value that JSON cannot hold (an alias that holds itself, `&a [*a]`, or
 * `.inf` and `.nan`, which JSON writes as `null`), are errors that name the
 * text: the store writes the value as JSON.
 * @param {string} text
 * @returns {unknown}
 */
export function yamlValue(text) {
  let value;
  try {
    value = parse(text);
  } catch (e) {
    throw new Error(`the value '${text}' is not YAML: ${/** @type {Error} */ (e).message}`);
  }
  let json;
  try {
    json = JSON.stringify(value);
  } catch (e) {
    throw new Error(`the value '${text}' has no JSON form: ${/** @type {Error} */ (e).message}`);
  }
  if (!isDeepStrictEqual(JSON.parse(json), value)) {
    throw new Error(`the value '${text}' has no JSON form: JSON writes it as ${json}`);
  }
  return value;
}

/**
 * Add each argument of `args` to `parser`, and give the name under which
 * `argparse` stores each one's value (its `dest`).
 * @param {import('argparse').ArgumentParser} parser
 * @param {Record<string, Record<string, unknown>>} args  the option as it is
 *   typed (`--limit`, or a positional's name) → the options of `add_argument`,
 *   with an entry option's `sets` and `steps`, and `complete`
 * @returns {Record<string, string>} the option as it is typed → its `dest`
 */
export function addArgs(parser, args) {
  return Object.fromEntries(
    Object.entries(args).map(([name, { sets: _sets, steps: _steps, complete: _complete, ...options }]) => [
      name,
      parser.add_argument(name, options).dest,
    ]),
  );
}

/**
 * Add an op's arguments to the parser of its command (F-150 D2): `op.args`,
 * then, for an op without `actions`, `COMMAND_ARGS`. A pass-through op prints
 * no records, so it gets no `COMMAND_ARGS` (F-206 D4). For an op with `actions`,
 * a required nested subparser that stores the action's name under `action`,
 * with one parser per action that holds its `args` and `COMMAND_ARGS`, so
 * `<command> <action> --help` gives that action's help.
 * @param {import('argparse').ArgumentParser} parser
 * @param {import('./ops/index.js').Op} op
 * @returns {{ dests: Record<string, string>, actions: Map<string, { parser: import('argparse').ArgumentParser, dests: Record<string, string> }> }}
 *   `dests`: the `dest` of each argument of `op.args` (`addArgs`); `actions`: each action's
 *   name → its parser and the `dest` of each of its `args`, empty for an op without `actions`
 */
export function addOpArgs(parser, op) {
  const dests = addArgs(parser, op.args);
  const actions = new Map();
  if (op.actions === undefined) {
    if (!op.passthrough) addArgs(parser, COMMAND_ARGS);
    return { dests, actions };
  }
  const sub = parser.add_subparsers({ dest: 'action', metavar: 'action', required: true });
  for (const [name, action] of Object.entries(op.actions)) {
    const actionParser = sub.add_parser(name, { help: action.help, description: action.help });
    const actionDests = addArgs(actionParser, action.args);
    addArgs(actionParser, COMMAND_ARGS);
    actions.set(name, { parser: actionParser, dests: actionDests });
  }
  return { dests, actions };
}
