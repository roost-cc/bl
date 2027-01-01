/**
 * new.js — `bl new <type> --title <t> [--parent <id>]… [--found-by <id>]
 * [--body-file <path>] [--<attribute> <value>]…`: a new item with its
 * attributes, its body and its parent edges, in one store write.
 *
 * The op's arguments come from the configuration (`configured`):
 * one action per item type that is not retired (`newTypes`), each with the
 * fixed options and one option per attribute of the type, `required` when the
 * attribute is. So `bl new --help` lists the types, `bl new <type> --help`
 * lists the type's options, and `bl-complete` offers them. `bl new` of a
 * retired type is the parser's error, which names the type; the store write
 * gives the same error when the type is retired while it waits for the lock.
 * An attribute whose option would be one of the
 * fixed options, `--json` or `--help` (`TAKEN`) gets no option, so the fixed
 * option keeps its meaning and the parser of every command builds; `bl new`
 * of its type is then an error that names the attribute and the type
 * (`refuseClash`). An attribute's value is read as YAML 1.2 (`yamlValue`), so `3` is a
 * number and `[bl, km]` a list; the store write checks it against its schema
 * (`checkAttributes`).
 *
 * The body file holds only level-2 sections of the type. Text before the first
 * section (frontmatter, a title, prose) and a section named twice are errors;
 * an unknown section is the section writer's error, which lists the type's
 * sections. A defined section that the body does not give keeps its
 * `initial` content. The op strips no HTML comments.
 *
 * The one store write makes the item at its type's `initial` status
 * (`statusesOf`), with a `created` entry that holds `found_by`, then sets
 * the body's sections, then attaches each parent (`attachEdge`). Any check
 * that fails refuses the whole write, so no id is used and no file is left.
 * Each `--parent` and `--found-by` id must name an item: the edge helpers
 * trust their ids.
 *
 * The `created` entry's `by` is `operator`, with no `box`. In an agent session
 * of an item, `BL_ITEM` and `BL_BOX` (`agentEnv`) give the item's id as
 * `by` and the session's box as `box`. The op takes the two only together, and
 * `BL_ITEM` must name an item, so a log never names a session by half or names
 * an id that is not there.
 */

import { readFileSync } from 'fs';
import { parseDocument } from '../../store/document.js';
import { slotFor } from '../../store/engines/containment.js';
import { attachEdge } from '../../store/graphs.js';
import { attributesOf, existingItem, isRetired, itemTypes, statusesOf } from '../../store/items.js';
import { storeWrite } from '../../store/write.js';
import { COMMAND_ARGS, addOpArgs, yamlValue } from '../args.js';
import { PROG } from '../dispatch.js';
import { Parser } from '../parser.js';

/**
 * The sections of the body file `path`, by name → content. Text before the
 * first level-2 heading, and a section named twice, are errors that name the
 * file.
 * @param {string} path
 * @returns {Array<[string, string]>}
 */
function bodySections(path) {
  // Leading byte-order marks are no text of the file: `parseDocument` counts its offsets without them.
  const text = readFileSync(path, 'utf8').replace(/^﻿+/, '');
  const { sections } = parseDocument(text);
  const before = text.slice(0, sections[0]?.heading.start ?? text.length);
  if (before.trim() !== '') {
    throw new Error(`the body file ${path} has text before its first section; it holds only level-2 sections`);
  }
  const seen = new Set();
  for (const { name } of sections) {
    if (seen.has(name)) throw new Error(`the body file ${path} names the section "${name}" twice`);
    seen.add(name);
  }
  return sections.map(({ name, text: content }) => [name, content]);
}

/**
 * The `dest` of the option of the attribute `name`. Its prefix keeps an
 * attribute such as `action` or `found_by` apart from the action's name and
 * the fixed options' values, whose option strings differ from it.
 * @param {string} name
 */
const attributeDest = (name) => `attribute:${name}`;

/** The fixed options of each action of `bl new`. */
const FIXED_ARGS = Object.freeze({
  '--title': { required: true, help: 'the title' },
  '--parent': { action: 'append', complete: 'item', help: 'a parent item; repeat it for more' },
  '--found-by': { complete: 'item', help: 'the item whose work found this one' },
  '--body-file': { help: "a Markdown file of the type's level-2 sections" },
});

/** The option strings that an action of `bl new` has before its attributes: no attribute takes one. */
const TAKEN = new Set([...Object.keys(FIXED_ARGS), ...Object.keys(COMMAND_ARGS), '--help']);

/**
 * Whether the option of the attribute `name` would be a taken option string (`TAKEN`).
 * @param {{ name: string }} attribute
 */
const clashes = ({ name }) => TAKEN.has(`--${name}`);

/**
 * Refuse a type whose attributes clash with a taken option (`clashes`), with
 * an error that names each such attribute and the type.
 * @param {import('../../store/items.js').StoreContext} ctx
 * @param {string} type
 */
function refuseClash(ctx, type) {
  const names = attributesOf(ctx, type)
    .filter(clashes)
    .map(({ name }) => name);
  if (names.length === 0) return;
  throw new Error(
    `the type ${type} has the attribute ${names.join(', ')}, whose option is an option of bl new itself; ` +
      `rename it in items/${type}.yaml`,
  );
}

/**
 * Refuse `--parent` options that give a slot of the new item `made` more parents
 * than its `max`, with an error that names the slot and those parents. The new
 * item has no edge yet, so only its own `--parent` options can fill a slot, and
 * the edge helper's advice to run `bl detach` on it does not fit.
 * @param {import('../../store/items.js').StoreContext} ctx
 * @param {string} made
 * @param {string} type
 * @param {string[]} parents  ids in their printed form
 */
function refuseOverfull(ctx, made, type, parents) {
  /** @type {Map<string, { max: number, ids: string[] }>} */
  const bySlot = new Map();
  for (const parent of new Set(parents)) {
    const { name, max } = slotFor(ctx, made, parent);
    const slot = bySlot.get(name) ?? { max, ids: [] };
    slot.ids.push(parent);
    bySlot.set(name, slot);
  }
  for (const [name, { max, ids }] of bySlot) {
    if (ids.length > max) {
      throw new Error(
        `the slot ${name} of a ${type} holds at most ${max}, and the --parent options give ${ids.join(', ')}`,
      );
    }
  }
}

/**
 * The item types that `bl new` makes: every item type that is not retired (`isRetired`), in the
 * order of `itemTypes`.
 * @param {import('../../store/items.js').StoreContext} ctx
 * @returns {string[]}
 */
const newTypes = (ctx) => itemTypes(ctx).filter((type) => !isRetired(ctx, type));

/**
 * Refuse the type `type` when the configuration `config` gives `bl new` no action for it
 * (`newTypes`), with the error of the parser that `dispatch` builds from `config`: its usage and
 * `argument action: invalid choice`, exit 2. The parser throws its exit (`ParserExit`).
 * @param {import('../../config/load.js').Configuration} config
 * @param {string} command  the name of the command that runs the op
 * @param {string} type
 */
function refuseUnmade(config, command, type) {
  if (newTypes({ config }).includes(type)) return;
  const parser = new Parser({ prog: `${PROG} ${command}` });
  addOpArgs(parser, newItem.configured(config));
  parser.parse_known_args([type]);
}

/** @type {import('./index.js').Op} */
export const newItem = {
  args: {},
  schema: {
    type: 'object',
    required: ['item_id'],
    properties: { item_id: { type: 'string', description: 'the new item' } },
    additionalProperties: false,
  },
  configured: (config) => ({
    ...newItem,
    actions: Object.fromEntries(
      newTypes({ config }).map((type) => [
        type,
        {
          help: `make a ${type}`,
          args: {
            ...FIXED_ARGS,
            ...Object.fromEntries(
              attributesOf({ config }, type)
                .filter((attribute) => !clashes(attribute))
                .map(({ name, schema, required }) => [
                  `--${name}`,
                  {
                    dest: attributeDest(name),
                    metavar: name.toUpperCase(),
                    required: required === true,
                    help:
                      `the attribute ${name}, a YAML value of the schema ${JSON.stringify(schema)}; ` +
                      `quote a string that reads as a number, a boolean, null, a list or a mapping, such as "'123'"`,
                  },
                ]),
            ),
          },
        },
      ]),
    ),
  }),
  run: async (args, ctx) => {
    const type = /** @type {string} */ (args.action);
    refuseClash(ctx, type);
    const title = /** @type {string} */ (args.title);
    const attributes = Object.fromEntries(
      attributesOf(ctx, type).flatMap(({ name }) => {
        const text = args[attributeDest(name)];
        return text === undefined ? [] : [[name, yamlValue(/** @type {string} */ (text))]];
      }),
    );
    const parents = /** @type {string[]} */ (args.parent ?? []).map((id) => existingItem(ctx, id).id);
    const foundBy =
      args.found_by === undefined ? undefined : existingItem(ctx, /** @type {string} */ (args.found_by)).id;
    const body = args.body_file === undefined ? [] : bodySections(/** @type {string} */ (args.body_file));
    // What an agent session made names the item and the box that the session works for (`agentEnv`).
    const { BL_ITEM: session, BL_BOX: box } = process.env;
    if ((session === undefined) !== (box === undefined)) {
      const [set, unset] = session === undefined ? ['BL_BOX', 'BL_ITEM'] : ['BL_ITEM', 'BL_BOX'];
      throw new Error(
        `${set} is set and ${unset} is not: an agent session of an item sets both, and no other bl new sets either`,
      );
    }
    const by = session === undefined ? 'operator' : existingItem(ctx, session).id;
    const id = await storeWrite(ctx, { message: (made) => `${made}: new ${type} (bl new)` }, (w, ctx) => {
      // Another process can retire the type or change its initial status while this one waits for
      // the lock, so the callback reads the configuration that the files hold under the lock. The
      // error of a retired type is then the parser's, as it would be had the process started after.
      refuseUnmade(ctx.config, /** @type {string} */ (ctx.command), type);
      const made = w.create(type, title, {
        state: { status: statusesOf(ctx, type).initial, run: 'idle' },
        attributes,
        by,
        ...(box === undefined ? {} : { box }),
        ...(foundBy === undefined ? {} : { items: { found_by: foundBy } }),
      });
      for (const [name, content] of body) w.set(made, name, content);
      refuseOverfull(ctx, made, type, parents);
      for (const parent of parents) attachEdge(ctx, w, made, parent);
      return made;
    });
    return { item_id: id };
  },
};
