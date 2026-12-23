/**
 * complete.js — `bl-complete`, the candidates of the shell's completion (F-171 D4, Decision A1).
 *
 * The shell calls `bl-complete [--describe] -- <words before the cursor> <current word>`, and
 * `complete-main.js` parses the call. `candidates` walks the argument declarations (D-424) over
 * the words before the cursor, as `dispatch` builds its parser from them, and gives the
 * candidates at the cursor: the commands, the options, the `choices`, the actions of an op, and
 * the item ids of an argument with `complete: 'item'`, and the variable names of a selected record
 * (`VARIABLES` in `select.js`) at the start of an argument with `complete: 'variable'`. An item's
 * description is its title, which comes through the parse cache (`parse-cache.js`, S-2172): a
 * document whose text the cache holds is not parsed. A variable has no description. `complete` starts as `bl-next` does (`start.js`) and prints them, one per line,
 * or as `word:description` pairs in zsh's `_describe` form. On any error it prints nothing and
 * exits 1, because a message on the terminal would break the line being typed.
 */

import { documentPath } from '../store/document.js';
import { backlogText, listItems } from '../store/items.js';
import { keptParses, parsedDocument, writeParses } from '../store/parse-cache.js';
import { COMMAND_ARGS } from './args.js';
import { commandsOf, opOf } from './dispatch.js';
import { OPS } from './ops/index.js';
import { VARIABLES } from './select.js';
import { start } from './start.js';

/** @typedef {import('./ops/index.js').Op} Op */
/** @typedef {Record<string, Record<string, any>>} Declarations  an `args` map, as `Op.args` */
/** @typedef {{ word: string, description: string }} Candidate */

/** `-h` and `--help`, which `argparse` adds to every parser. */
const HELP = { action: 'help', help: 'show this help message and exit' };
const HELP_ARGS = Object.freeze({ '-h': HELP, '--help': HELP });

/** The actions of an option that takes no value. */
const NO_VALUE = new Set(['store_true', 'store_false', 'store_const', 'append_const', 'count', 'help']);

/** The pseudo-declaration of the action position of an op with `actions`. */
const ACTION = Symbol('action');

/**
 * @typedef {object} Slot  the argument that the next words fill
 * @property {string|typeof ACTION} name  the argument as it is typed, or `ACTION`
 * @property {Record<string, any>} declaration
 * @property {number} left  how many more words it takes
 * @property {boolean} stops  a word that starts with `-` ends it, while the options have not ended
 */

/**
 * The slot of the argument `name` by its `nargs` (D4 step 3): a number takes that many words,
 * `'?'` one, `'*'` and `'+'` any number, each of these three up to a word that starts with
 * `-`; `'...'` (`argparse`'s `REMAINDER`) every word, and never stops (F-206 D4); no `nargs` takes
 * one word.
 * @param {string|typeof ACTION} name
 * @param {Record<string, any>} declaration
 * @returns {Slot}
 */
function slotOf(name, declaration) {
  const { nargs } = declaration;
  if (typeof nargs === 'number') return { name, declaration, left: nargs, stops: false };
  if (nargs === '...') return { name, declaration, left: Infinity, stops: false };
  if (nargs === '?') return { name, declaration, left: 1, stops: true };
  if (nargs === '*' || nargs === '+') return { name, declaration, left: Infinity, stops: true };
  return { name, declaration, left: 1, stops: false };
}

/**
 * `slot` after it took one word: itself, or `null` when it takes no more.
 * @param {Slot} slot
 * @returns {Slot|null}
 */
function take(slot) {
  slot.left -= 1;
  return slot.left === 0 ? null : slot;
}

/** The positionals of `declarations`, in order: the keys that do not start with `-`. */
const positionalsOf = (/** @type {Declarations} */ declarations) =>
  Object.keys(declarations).filter((name) => !name.startsWith('-'));

/**
 * Every item id, closed items too, in `listItems` order, that starts with `prefix`, each
 * described by its title. The titles come through a parse cache of the call's own
 * (`parsedDocument`), and the call puts the outlines that it made in the cache (`writeParses`).
 * @param {import('../store/items.js').StoreContext} ctx
 * @param {string} prefix
 * @returns {Candidate[]}
 */
function itemCandidates(ctx, prefix) {
  const view = { ...ctx, parses: keptParses() };
  const candidates = listItems(view)
    .filter(({ id }) => id.startsWith(prefix))
    .map((item) => {
      const path = documentPath(item);
      return { word: item.id, description: parsedDocument(view, path, backlogText(view, path) ?? '').title ?? '' };
    });
  writeParses(view);
  return candidates;
}

/** The candidates of `list` whose word starts with `prefix`. */
const startingWith = (/** @type {Candidate[]} */ list, /** @type {string} */ prefix) =>
  list.filter(({ word }) => word.startsWith(prefix));

/**
 * The values of an argument whose word starts with `prefix`: its `choices`, or the item ids of
 * `complete: 'item'`, or the variable names of a selected record (`VARIABLES` in `select.js`) of
 * `complete: 'variable'`, or none.
 * @param {Record<string, any>} declaration
 * @param {string} prefix
 * @param {import('../store/items.js').StoreContext} ctx
 * @returns {Candidate[]}
 */
function valueCandidates({ choices, complete }, prefix, ctx) {
  if (choices !== undefined) {
    return startingWith(
      choices.map((word) => ({ word: String(word), description: '' })),
      prefix,
    );
  }
  if (complete === 'item') return itemCandidates(ctx, prefix);
  if (complete === 'variable') {
    return startingWith(
      VARIABLES.map((word) => ({ word, description: '' })),
      prefix,
    );
  }
  return [];
}

/**
 * The candidates at the cursor whose word starts with `current` (F-171 D4, the walk).
 * @param {string[]} words  the words before the cursor, the command first
 * @param {string} current  the word at the cursor, maybe empty
 * @param {import('./dispatch.js').Context} ctx
 * @returns {Candidate[]}
 */
export function candidates(words, current, ctx) {
  const commands = commandsOf(ctx.config);
  const fitting = (/** @type {Candidate[]} */ list) => startingWith(list, current);
  if (words.length === 0) {
    return fitting(Object.entries(commands).map(([word, line]) => ({ word, description: line.help ?? '' })));
  }
  const [name, ...typed] = words;
  if (!Object.hasOwn(commands, name)) return [];
  const line = commands[name];
  const op = opOf(line, ctx);

  /** The declarations of the parser that reads the next word: the command's, then its action's. */
  let declarations = {
    ...op.args,
    ...(op.actions === undefined && !op.passthrough ? COMMAND_ARGS : {}),
    ...HELP_ARGS,
  };
  let positionals = positionalsOf(op.args);
  let actionTaken = op.actions === undefined;
  /** @type {Set<string>} */
  let given = new Set();
  let optionsEnded = false;
  /** @type {Slot|null} */
  let slot = null;

  /** The slot of the next positional, or of the action, or `null` when none is left. */
  const nextPositional = () => {
    const positional = positionals.shift();
    if (positional !== undefined) return slotOf(positional, declarations[positional]);
    return actionTaken ? null : slotOf(ACTION, {});
  };
  /** Whether a `REMAINDER` positional takes the next word, options too, as `argparse` gives it. */
  const remainderNext = () => (slot === null ? declarations[positionals[0]] : slot.declaration)?.nargs === '...';

  // The line's `args` go before the typed words, as `dispatch` puts them (D4 step 2).
  for (const word of [...(line.args ?? []), ...typed]) {
    const dash = !optionsEnded && word.startsWith('-') && !remainderNext();
    if (slot !== null && !(slot.stops && dash)) {
      slot = take(slot);
      continue;
    }
    slot = null;
    if (dash && word === '--') {
      optionsEnded = true;
    } else if (dash && word !== '-') {
      const option = word.split('=', 1)[0];
      given.add(option);
      const declaration = declarations[option];
      if (declaration !== undefined && !word.includes('=') && !NO_VALUE.has(declaration.action)) {
        slot = slotOf(option, declaration);
      }
    } else {
      slot = nextPositional();
      if (slot?.name === ACTION) {
        const action = op.actions?.[word];
        if (action === undefined) return [];
        declarations = { ...action.args, ...COMMAND_ARGS, ...HELP_ARGS };
        positionals = positionalsOf(action.args);
        actionTaken = true;
        given = new Set();
        slot = null;
      } else if (slot !== null) {
        slot = take(slot);
      }
    }
  }

  // The current word (D4 step 4).
  if (!optionsEnded && current.startsWith('-') && !remainderNext()) {
    // `--option=<prefix>` gives the option's values as `--option=<value>`. argparse takes one
    // value after `=`, so an option with a number `nargs` other than 1 gets none.
    const equals = current.indexOf('=');
    if (equals !== -1) {
      const option = current.slice(0, equals);
      const declaration = declarations[option];
      const { nargs } = declaration ?? {};
      if (declaration === undefined || NO_VALUE.has(declaration.action) || (typeof nargs === 'number' && nargs !== 1)) {
        return [];
      }
      return valueCandidates(declaration, current.slice(equals + 1), ctx).map(({ word, description }) => ({
        word: `${option}=${word}`,
        description,
      }));
    }
    return fitting(
      Object.entries(declarations)
        .filter(([option, { action }]) => option.startsWith('-') && (!given.has(option) || action === 'append'))
        .map(([word, { help }]) => ({ word, description: help ?? '' })),
    );
  }
  const at = slot ?? nextPositional();
  if (at === null || at.name === op.rest) return [];
  if (at.name === ACTION) {
    return fitting(Object.entries(op.actions ?? {}).map(([word, { help }]) => ({ word, description: help })));
  }
  return valueCandidates(at.declaration, current, ctx);
}

/**
 * One output line of a candidate: its word, or with `describe` the word, `:` and the
 * description in zsh's `_describe` form, where a `:` in the word is `\:` and a newline in the
 * description is a space.
 * @param {Candidate} candidate
 * @param {boolean} describe
 */
export function candidateLine({ word, description }, describe) {
  if (!describe) return word;
  const escaped = word.replaceAll(':', '\\:');
  return description === '' ? escaped : `${escaped}:${description.replace(/\r?\n/g, ' ')}`;
}

/**
 * Print the candidates of a call of `bl-complete`, which `complete-main.js` has parsed.
 * @param {{ describe: boolean, words: string[] }} call  `words` are the words before the
 *   cursor, then the current word
 * @param {{ ops?: Readonly<Record<string, Op>>, steps?: Readonly<Record<string, import('../engine/flow-set.js').Step>> }} [options]
 *   as `main`'s; a test passes fixture ops and steps
 * @returns {number} the exit code: 0, or 1 on any error, with nothing printed
 */
export function complete({ describe, words }, { ops = OPS, steps } = {}) {
  let out;
  try {
    const found = candidates(words.slice(0, -1), words.at(-1) ?? '', { ...start({ ops, steps }), ops });
    out = found.map((candidate) => `${candidateLine(candidate, describe)}\n`).join('');
  } catch {
    return 1;
  }
  process.stdout.write(out);
  return 0;
}
