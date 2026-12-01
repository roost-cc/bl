/**
 * args.js — an `args` map to `add_argument` calls (F-138 D3).
 *
 * The one place that does this: for an op's declared arguments and actions
 * (`addOpArgs`, F-150 D2), and for a flow entry's `args:` (D-424, F-152 D6),
 * whose `sets` and `steps` are `bl`'s and not `add_argument`'s, so they are
 * removed first (F-152 D4).
 */

/** The arguments that every command has after its op's `args` (F-138 D3 step 2). */
export const COMMAND_ARGS = Object.freeze({ '--json': { action: 'store_true', help: 'print the records as JSON' } });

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
 * Add each argument of `args` to `parser`, and give the name under which
 * `argparse` stores each one's value (its `dest`).
 * @param {import('argparse').ArgumentParser} parser
 * @param {Record<string, Record<string, unknown>>} args  the option as it is
 *   typed (`--limit`, or a positional's name) → the options of `add_argument`,
 *   with an entry option's `sets` and `steps`
 * @returns {Record<string, string>} the option as it is typed → its `dest`
 */
export function addArgs(parser, args) {
  return Object.fromEntries(
    Object.entries(args).map(([name, { sets: _sets, steps: _steps, ...options }]) => [
      name,
      parser.add_argument(name, options).dest,
    ]),
  );
}

/**
 * Add an op's arguments to the parser of its command (F-150 D2): `op.args`,
 * then, for an op without `actions`, `COMMAND_ARGS`. For an op with `actions`,
 * a required nested subparser that stores the action's name under `action`,
 * with one parser per action that holds its `args` and `COMMAND_ARGS`, so
 * `<command> <action> --help` gives that action's help.
 * @param {import('argparse').ArgumentParser} parser
 * @param {import('./ops/index.js').Op} op
 * @returns {Map<string, import('argparse').ArgumentParser>} each action's name → its parser; empty
 *   for an op without `actions`
 */
export function addOpArgs(parser, op) {
  addArgs(parser, op.args);
  const actions = new Map();
  if (op.actions === undefined) {
    addArgs(parser, COMMAND_ARGS);
    return actions;
  }
  const sub = parser.add_subparsers({ dest: 'action', metavar: 'action', required: true });
  for (const [name, action] of Object.entries(op.actions)) {
    const actionParser = sub.add_parser(name, { help: action.help, description: action.help });
    addArgs(actionParser, action.args);
    addArgs(actionParser, COMMAND_ARGS);
    actions.set(name, actionParser);
  }
  return actions;
}
