/**
 * dispatch.js — the parser and the run of one command (F-138 D3).
 *
 *   - `startFaults(config, ops)`: the start checks of the ops and the views.
 *   - `entryArgFaults(config, flowSet)`: the start check of the entry
 *     options, on the parser that `dispatch` builds (F-152 D6).
 *   - `dispatch(argv, { ops, ...ctx })`: one `argparse` parser with
 *     a subparser per `commands.yaml` line, typo suggestions, help, and the
 *     run of the command's op.
 *   - `runInProcess(line, context)`: a `{{#bl}}` command line, run through
 *     `dispatch` in this process, as its Markdown form (D7).
 *
 * All three take the ops map as an argument, so the tests pass fixture ops.
 */

import { parse } from 'shell-quote';
import { attribute, compileCel } from '../config/check.js';
import { pointerToken } from '../config/files.js';
import { itemStatusFaults } from '../config/item-statuses.js';
import { checkNotifications, pluginFaults, stageFaults } from '../engine/flow-set.js';
import { IdError } from '../store/ids.js';
import { idOf, prefixFaults } from '../store/items.js';
import { COMMAND_ARGS, addArgs, addOpArgs } from './args.js';
import { ENTRY_RECORD_SCHEMA, entryArgs, entryOp } from './entry.js';
import { commandView, markdownForm, matchOf } from './output.js';
import { Parser, ParserExit } from './parser.js';
import { colorScheme, refusedFormats } from './style.js';
import { setTabTitleFormat, updateTabTitle } from './tab-title.js';
import { didYouMean, suggest } from '../lib/suggest.js';
import { viewEnvironment } from './view-cel.js';

/** @typedef {import('../config/files.js').Fault} Fault */
/** @typedef {import('../config/load.js').Configuration} Configuration */
/** @typedef {import('./ops/index.js').Op} Op */
/** @typedef {import('../engine/flow-set.js').FlowSet} FlowSet */
/**
 * @typedef {import('./ops/index.js').OpContext & { ops: Readonly<Record<string, Op>> }} Context
 *   what a command runs with: the op's context and the op registry
 */

/** The program name in every message and in the help. */
export const PROG = 'bl-next';

/** @typedef {import('./parser.js').Exit} Exit */

/**
 * @typedef {object} Run  a command whose op ran
 * @property {string} name  the command
 * @property {Op} op
 * @property {Record<string, unknown>} args  the parsed arguments
 * @property {unknown} result  what the op's `run` gave, awaited
 */

/**
 * The lines of `commands.yaml`: command name → line. `bl-complete` reads them too (F-171 D4).
 * @param {Configuration} config
 * @returns {Record<string, Record<string, any>>}
 */
export const commandsOf = (config) => config.file('commands') ?? {};

/**
 * The CEL expressions of a view, each with its JSON pointer in `views.yaml`:
 * each column's `field`, `style` and `indent`, and the view's `style` and
 * `footer` (views.md D-468, D-476; commands.md D-445).
 * @param {string} at  the view's pointer
 * @param {Record<string, any>} view
 * @returns {{ path: string, expr: string }[]}
 */
function viewExpressions(at, view) {
  const found = (path, expr) => (expr === undefined ? [] : [{ path, expr }]);
  return [
    ...(view.columns ?? []).flatMap((column, i) =>
      ['field', 'style', 'indent'].flatMap((key) => found(`${at}/columns/${i}/${key}`, column[key])),
    ),
    ...found(`${at}/style`, view.style),
    ...found(`${at}/footer`, view.footer),
  ];
}

/**
 * The start checks (D3 step 1), each fault in the file that writes the path:
 *
 *   - each `op` of `commands.yaml` that `ops` does not hold, at `/<name>/op`;
 *   - each view key of `views.yaml` that names no command, at `/<name>`;
 *   - each view expression that does not compile in the view environment of
 *     its command's op (D5, Decision A5), at its path; for an entry command,
 *     in the environment of the entry record schema (F-152 D6);
 *   - the color scheme and its formats (`colorSchemeFaults`);
 *   - each plugin command that fills a name raw (`pluginFaults`, F-140
 *     Decision A5);
 *   - each `repo.` stage that a repo cannot resolve (F-205 D3), and each
 *     stage whose list names no shared definition, or whose definition holds
 *     no command under the stage's key (`stageFaults`, F-140 D4);
 *   - each route to a channel that no `notify.<channel>` stage defines, and
 *     a `language` with no template file (`checkNotifications`, F-140 D9);
 *   - each item definition's status in both lists, `initial` that is not
 *     open, and property that names a status the type does not have
 *     (`itemStatusFaults`, F-191 D1), and attribute schema that does not
 *     compile (F-145 S-1902);
 *   - each `id_prefixes` key that equals an earlier one when case is ignored,
 *     and each type of `id_prefixes` with no item definition (`prefixFaults`,
 *     D-601).
 * @param {Configuration} config
 * @param {Readonly<Record<string, Op>>} ops
 * @returns {Fault[]}
 */
export function startFaults(config, ops) {
  const commands = commandsOf(config);
  const commandLayers = config.layers('commands');
  const opFaults = Object.entries(commands).flatMap(([name, line]) =>
    line.op === undefined || Object.hasOwn(ops, line.op)
      ? []
      : [{ ...attribute(`/${pointerToken(name)}/op`, commandLayers), rule: 'op', message: `no op named '${line.op}'` }],
  );
  const viewLayers = config.layers('views');
  const viewFaults = Object.entries(config.file('views') ?? {}).flatMap(([name, view]) => {
    const at = `/${pointerToken(name)}`;
    if (!Object.hasOwn(commands, name)) {
      return [{ ...attribute(at, viewLayers), rule: 'view', message: `no command named '${name}'` }];
    }
    const line = commands[name];
    const schema = line.op === undefined ? ENTRY_RECORD_SCHEMA : ops[line.op]?.schema;
    if (schema === undefined) return [];
    const recorded = viewExpressions(at, view).map(({ path, expr }) => ({
      ...attribute(path, viewLayers),
      expr,
      type: /** @type {'dyn'} */ ('dyn'),
    }));
    return compileCel(recorded, viewEnvironment(schema));
  });
  return [
    ...opFaults,
    ...viewFaults,
    ...colorSchemeFaults(config),
    ...pluginFaults(config),
    ...stageFaults(config),
    ...checkNotifications(config),
    ...itemStatusFaults(config),
    ...prefixFaults(config),
  ];
}

/**
 * The start checks of the color scheme (D8): the scheme that `color_scheme`
 * names must be in a layer (D-473), at `/color_scheme`; each of its formats
 * must be one that `util.styleText` takes, at its path in the scheme.
 * @param {Configuration} config
 * @returns {Fault[]}
 */
function colorSchemeFaults(config) {
  const { name, file, scheme } = colorScheme(config);
  if (scheme === undefined) {
    return [
      {
        ...attribute('/color_scheme', config.layers('backlog')),
        rule: 'color_scheme',
        message: `no color scheme named '${name}'`,
      },
    ];
  }
  const schemeLayers = config.layers('color-schemes', file);
  return refusedFormats(scheme).map(({ path, format }) => ({
    ...attribute(path, schemeLayers),
    rule: 'format',
    message: `'${format}' is not a util.styleText format`,
  }));
}

/** @returns {Exit} */
const usageError = (text) => ({ status: 2, stdout: '', stderr: text });

/**
 * An op's refusal of its arguments that `argparse` cannot express, such as a
 * command that needs an id or a `--path` (F-153 D5). `dispatch` ends the
 * command with it as a usage error, exit 2.
 */
export class UsageError extends Error {}

/**
 * The op of a `commands.yaml` line: the op that an `op` line names, or the
 * entry op of an `entry` line (`entryOp`, F-152 D6). An op with `configured`
 * gives the op as the configuration shapes it (F-190 D2). `dispatch` and
 * `bl-complete` read the op here, so help, parsing and completion agree
 * (F-171 D4).
 * @param {Record<string, any>} line
 * @param {Pick<Context, 'ops' | 'flowSet' | 'config'>} ctx
 * @returns {Op}
 */
export function opOf(line, { ops, flowSet, config }) {
  if (line.op === undefined) return entryOp(line.entry, flowSet);
  const op = ops[line.op];
  return op.configured === undefined ? op : op.configured(config);
}

/**
 * The parser: one subparser per line, with its op's arguments and actions
 * (`addOpArgs`, D3 step 2, F-150 D2); an `entry` line's `args` are its
 * entry's options (F-152 D6).
 * @param {Record<string, any>} commands
 * @param {Pick<Context, 'ops' | 'flowSet' | 'config'>} ctx
 * @returns {{ root: Parser, parsers: Map<string, { parser: Parser } & ReturnType<typeof addOpArgs>> }}
 */
function buildParser(commands, ctx) {
  const root = new Parser({ prog: PROG });
  const sub = root.add_subparsers({ metavar: 'command', required: true });
  const parsers = new Map();
  for (const [name, line] of Object.entries(commands)) {
    const parser = sub.add_parser(name, { help: line.help, description: line.description });
    parsers.set(name, { parser, ...addOpArgs(parser, opOf(line, ctx)) });
  }
  return { root, parsers };
}

/**
 * The faults of the entry options (F-152 D6, D-424), from the parser of each
 * entry command as `buildParser` builds it: argparse's own `-h` and `--help`,
 * the `id` of `entryArgs`, `COMMAND_ARGS`, then each option of the entries of
 * that name in every flow, one at a time. An option faults when argparse
 * refuses it (another argument has its option string), or when argparse
 * stores its value under the name (`dest`) of an argument before it: one
 * that every entry command has, or another entry option, of any item type's
 * flow. One value would then set both. Each fault is at the option in each
 * flow that declares it.
 * @param {Configuration} config
 * @param {FlowSet} flowSet
 * @returns {Fault[]}
 */
export function entryArgFaults(config, flowSet) {
  const { flows } = flowSet;
  /** The flow file that defines the flow of `type`, as `buildFlowSet` found it. */
  const fileOf = (/** @type {string} */ type) =>
    config.names('flows').find((name) => Object.hasOwn(config.file('flows', name)?.flows ?? {}, type));
  const names = new Set(Object.values(flows).flatMap((flow) => Object.keys(flow.entries)));
  return [...names].flatMap((name) => {
    const { id, options } = entryArgs(name, flowSet);
    const parser = new Parser({ prog: PROG });
    /** @type {Map<string, string>} each `dest` of the parser → the argument that has it */
    const taken = new Map(
      Object.entries({ ...addArgs(parser, id), ...addArgs(parser, COMMAND_ARGS) }).map(([arg, dest]) => [dest, arg]),
    );
    return Object.entries(options).flatMap(([option, spec]) => {
      let problem;
      try {
        const dest = addArgs(parser, { [option]: spec })[option];
        if (taken.has(dest)) problem = `it stores its value under '${dest}', as ${taken.get(dest)} does`;
        else taken.set(dest, option);
      } catch (error) {
        problem = /** @type {Error} */ (error).message;
      }
      if (problem === undefined) return [];
      return Object.entries(flows)
        .filter(([, flow]) => Object.hasOwn(flow.entries, name) && Object.hasOwn(flow.entries[name].args ?? {}, option))
        .map(([type]) => ({
          ...attribute(
            `/flows/${pointerToken(type)}/entries/${pointerToken(name)}/args/${pointerToken(option)}`,
            /** @type {import('../config/layers.js').Layer[]} */ (config.layers('flows', fileOf(type))),
          ),
          rule: 'args',
          message: `the parser of the entry command '${name}' refuses '${option}': ${problem}`,
        }));
    });
  });
}

/**
 * Parse `argv` and run its command (D3 steps 2 to 6). A line's `args` go
 * before the caller's arguments, as a git alias does. A search pattern that
 * is not a valid RegExp (`matchOf`), or one given to a command whose view is
 * not a `columns` view, is a usage error, before the op runs. A `UsageError`
 * that the op throws is a usage error too. For the command of the process,
 * a line with a `title` sets the tab title before the op runs (S-2202).
 * @param {string[]} argv  the arguments after the program name
 * @param {Context} context
 *   `config` has passed `startFaults` with `ops`
 * @param {{ title?: boolean }} [options]  `title`: whether this call runs the command of the
 *   process, which sets the tab title; `main` passes `true`, and `runInProcess` leaves it out, so a
 *   `{{#bl}}` line sets none
 * @returns {Promise<Exit|Run>}
 */
export async function dispatch(argv, context, { title = false } = {}) {
  const { ops, ...ctx } = context;
  const { config } = ctx;
  const commands = commandsOf(config);
  const [name, ...rest] = argv;
  const named = name !== undefined && !name.startsWith('-');
  if (named && !Object.hasOwn(commands, name)) {
    return usageError(`${PROG}: '${name}' is not a command.${didYouMean(suggest(name, Object.keys(commands)))}\n`);
  }
  const { root, parsers } = buildParser(commands, context);
  let parsed;
  let extras;
  const commandArgv = named ? [...(commands[name].args ?? []), ...rest] : [];
  try {
    [parsed, extras] = root.parse_known_args(named ? [name, ...commandArgv] : argv);
  } catch (error) {
    if (error instanceof ParserExit) return error.exit;
    throw error;
  }
  // With no command, `argparse` has stopped above: help, or the command is required.
  const line = commands[name];
  const op = opOf(line, context);
  const unknownOptions = extras.filter((arg) => arg.startsWith('-'));
  const words = extras.filter((arg) => !arg.startsWith('-'));
  const args = { ...parsed };
  // An op's `rest` takes the words that `argparse` leaves over (F-157 D3).
  if (op.rest !== undefined) args[op.rest] = [...(args[op.rest] ?? []), ...words];
  const others = op.rest === undefined ? words : [];
  if (unknownOptions.length > 0 || others.length > 0) {
    // The action's parser left the last words over; the command's parser the others (F-150 D2).
    const { parser, actions } = parsers.get(name);
    const actionParser = actions.get(/** @type {string} */ (args.action))?.parser;
    const ownCount = extras.length - (actionParser?.leftOver.length ?? 0);
    const lines = [
      ...extras.flatMap((arg, i) => {
        if (!arg.startsWith('-')) return [];
        const options = Object.keys((i < ownCount ? parser : actionParser)._option_string_actions);
        return [`${PROG}: '${arg}' is not an option of '${name}'.${didYouMean(suggest(arg, options))}\n`];
      }),
      ...(others.length > 0 ? [`${PROG} ${name}: error: unrecognized arguments: ${others.join(' ')}\n`] : []),
    ];
    return usageError(lines.join(''));
  }
  let match;
  try {
    match = matchOf(op, args);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return usageError(`${PROG} ${name}: error: ${error.message}\n`);
  }
  // The pattern filters over the printed line of a `columns` view (F-150 D6), with `--json` too.
  if (match !== undefined && commandView(name, config)?.columns === undefined) {
    return usageError(`${PROG} ${name}: error: a search pattern needs a columns view, and '${name}' has none\n`);
  }
  if (title && line.title !== undefined) {
    setTabTitleFormat(line.title);
    updateTabTitle(titleFields(name, op, args, ctx, parsers.get(name)));
  }
  try {
    return { name, op, args, result: await op.run(args, { ...ctx, command: name }) };
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    return usageError(`${PROG} ${name}: error: ${error.message}\n`);
  }
}

/**
 * The fields of the tab title of the command `name` (S-2202): each parsed argument under the
 * name the parser stores it, and `status`, the command's name. The value of an argument that
 * the op, or the action that `args.action` names, declares with `complete: 'item'` is the id in
 * the form the backlog writes; a text that is no id stays as typed, and the op reports it. A
 * list, also a list of lists (`action: append` with `nargs`), is read item by item; a value
 * that is no text (an `int`, a `store_const`) stays as it is. `args` is not changed.
 * @param {string} name
 * @param {Op} op
 * @param {Record<string, unknown>} args  the parsed arguments
 * @param {import('../store/items.js').StoreContext} ctx
 * @param {ReturnType<typeof addOpArgs>} added  the `dest` of each argument, as `addOpArgs` gave it
 * @returns {Record<string, unknown>}
 */
function titleFields(name, op, args, ctx, { dests, actions }) {
  /** @type {(value: unknown) => unknown} */
  const written = (value) => {
    if (Array.isArray(value)) return value.map(written);
    if (typeof value !== 'string') return value;
    try {
      return idOf(ctx, value).id;
    } catch (error) {
      if (error instanceof IdError) return value;
      throw error;
    }
  };
  // The value of each argument is under its `dest`, the name that `argparse` gives it.
  const action = /** @type {string} */ (args.action);
  const declared = [
    { specs: op.args, destOf: dests },
    { specs: op.actions?.[action]?.args ?? {}, destOf: actions.get(action)?.dests ?? {} },
  ];
  const fields = { ...args };
  for (const { specs, destOf } of declared) {
    for (const [arg, { complete }] of Object.entries(specs)) {
      const value = args[destOf[arg]];
      if (complete !== 'item' || value == null) continue;
      fields[destOf[arg]] = written(value);
    }
  }
  return { ...fields, status: name };
}

/** A command inside a `{{#bl}}` lambda that ended with an error: the outer command ends with its exit. */
export class CommandFailed extends Error {
  /** @param {Exit} exit */
  constructor(exit) {
    super(exit.stderr.trimEnd());
    this.exit = exit;
  }
}

/**
 * The word `runInProcess` adds after a `{{#bl}}` line, and its text. `shell-quote`
 * gives no error for an unfinished quote or a trailing backslash: it drops the
 * character. With this word after the line, its quotes or the backslash join
 * the word to the line's last word, and the parse no longer ends with
 * `END_TEXT`. Each quote kind is in the word, so either kind of open quote
 * meets a closing one. So the check reads the library's own parse, with no
 * second parser.
 */
const END_WORD = `A'B'C"D"E`;
const END_TEXT = 'ABCDE';

/**
 * Run the command line of a `{{#bl}}` lambda in this process, and give its
 * Markdown form (D7, D-442). `shell-quote` splits the line as a shell does; a
 * shell operator such as `|` or `>` outside quotes, an unfinished quote and a
 * trailing backslash are errors, before the op runs. The parse and
 * the op are those of `dispatch`; `--help` gives the help text. A command
 * that is in `chain`, the commands whose view, op or step prompt runs this
 * line, is an error before its op runs, so no command runs itself. A command
 * whose op is a pass-through op is an error before its op runs too (F-206 D4).
 * @param {string} line
 * @param {Context} context
 * @param {string[]} [chain]  the commands whose views, ops or step prompts run this line, outermost first
 * @returns {Promise<string>}
 * @throws {CommandFailed} when the line has an operator, runs a command of `chain`, or the command ends with an error
 */
export async function runInProcess(line, context, chain = []) {
  // A `$name` stays as it is: the line is not a shell's, and has no variables.
  const parsed = parse(`${line} ${END_WORD}`, (name) => `$${name}`);
  const operator = parsed.find((word) => typeof word !== 'string');
  if (operator !== undefined) {
    const text = operator.pattern ?? operator.op ?? '#';
    throw new CommandFailed(usageError(`${PROG}: {{#bl}} ${line}: '${text}' is a shell operator\n`));
  }
  if (parsed.at(-1) !== END_TEXT) {
    throw new CommandFailed(usageError(`${PROG}: {{#bl}} ${line}: unfinished quote or trailing backslash\n`));
  }
  const words = parsed.slice(0, -1);
  const command = /** @type {string} */ (words[0]);
  if (chain.includes(command)) {
    const cycle = [...chain, command].join(' → ');
    throw new CommandFailed(usageError(`${PROG}: {{#bl}} ${line}: '${command}' runs itself: ${cycle}\n`));
  }
  // A pass-through op's program would write to bl's stdout, inside the page (F-206 D4).
  const commands = commandsOf(context.config);
  if (Object.hasOwn(commands, command) && opOf(commands[command], context).passthrough) {
    throw new CommandFailed(usageError(`${PROG}: {{#bl}} ${line}: '${command}' runs a program and gives no records\n`));
  }
  // The op's own `bl` carries the chain too, so a line that its op renders (`report`) is checked.
  const outcome = await dispatch(/** @type {string[]} */ (words), {
    ...context,
    bl: blIn(context, [...chain, command]),
  });
  if ('status' in outcome) {
    if (outcome.status === 0) return outcome.stdout;
    throw new CommandFailed(outcome);
  }
  const { name, op, args, result } = outcome;
  return markdownForm({ command: name, op, args, result, config: context.config, bl: blIn(context, [...chain, name]) });
}

/**
 * The `bl` of a template view, an op or a step prompt: it runs each
 * `{{#bl}}` line through `runInProcess` with `context`.
 * @param {Context} context
 * @param {string[]} [chain]  the commands whose views, ops or step prompts run the lines, outermost first
 * @returns {(line: string) => Promise<string>}
 */
export const blIn =
  (context, chain = []) =>
  async (line) =>
    runInProcess(line, context, chain);
