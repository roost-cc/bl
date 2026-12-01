/**
 * item.js — `bl item`: read and write the sections of an item document
 * (F-150 D7; items.md, "Operations" and "Calling the writer"; commands.md
 * D-459). Nine actions, each with a parser of its own (D2).
 *
 * - The five writes, `set`, `append`, `reset`, `check` and `uncheck`, are one
 *   `storeWrite` each, with the message `<id>: item <action> <section>`, which
 *   calls the `Writer` operation of the same name (`sections.js`). `set` and
 *   `append` read the text from stdin to its end when it is not given. A
 *   write gives no record.
 * - The four reads, `describe`, `sections`, `get` and `search`, give records
 *   whose `text` is the line or lines for people, so one view,
 *   `item: { template: "{{text}}" }`, prints only what was asked for.
 */

import { text as streamText } from 'stream/consumers';
import { DOCUMENT, contentText, parseDocument } from '../../store/document.js';
import { readState } from '../../store/item-json.js';
import { backlogText, existingItem, itemDefinition, itemType, listItems } from '../../store/items.js';
import { checkbox, defined } from '../../store/sections.js';
import { storeWrite } from '../../store/write.js';

/** The record of every action (D-461): `text` and the fields of the action that gives it. */
const SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'item-record.schema.json',
  type: 'object',
  additionalProperties: false,
  required: ['text'],
  properties: {
    text: { type: 'string', description: 'the line or lines for people' },
    item_id: { type: 'string', description: 'the item (sections, get, search)' },
    type: { type: 'string', description: 'the item type (describe)' },
    name: { type: 'string', description: 'the section (describe, sections)' },
    purpose: { type: 'string', description: "the section definition's purpose (describe)" },
    required: { type: 'boolean', description: 'whether the type requires the section (describe)' },
    initial: { type: 'string', description: "the section's initial content (describe)" },
    section: { type: 'string', description: 'the section (get, search)' },
    line: { type: 'string', description: 'the matching line (search)' },
  },
});

const ID = { id: { help: 'the item' } };
const SECTION = { section: { help: 'the section' } };
const TEXT = { text: { nargs: '?', help: 'the text; read from stdin when not given' } };
const N = { N: { type: 'int', help: 'the checkbox, from 1' } };

/**
 * One write: the `Writer` operation `action` on the section, in one store
 * write. `set` and `append` take `text`, or stdin to its end.
 * @param {'set'|'append'|'reset'|'check'|'uncheck'} action
 * @param {Record<string, any>} args
 * @param {import('./index.js').OpContext} ctx
 */
async function writeSection(action, { id, section, text, N: n }, ctx) {
  const item = existingItem(ctx, id).id;
  const operands =
    action === 'reset'
      ? []
      : action === 'check' || action === 'uncheck'
        ? [n]
        : [text ?? (await streamText(ctx.stdin ?? process.stdin))];
  await storeWrite(ctx, { message: `${item}: item ${action} ${section}` }, (w) =>
    /** @type {any} */ (w)[action](item, section, ...operands),
  );
  return [];
}

/**
 * The item `id`, its definition and its parsed document.
 * @param {import('./index.js').OpContext} ctx
 * @param {string} id
 */
function readItem(ctx, id) {
  const item = existingItem(ctx, id);
  const text = backlogText(ctx, `${item.path}/${DOCUMENT}`) ?? '';
  return { item, text, definition: itemDefinition(ctx, item.type), parsed: parseDocument(text) };
}

/**
 * The offset of the start of the line that holds `at`.
 * @param {string} text
 * @param {number} at
 */
const lineStart = (text, at) => text.lastIndexOf('\n', at - 1) + 1;

/**
 * The text of `get` (D7, D-760): the section's content with each checkbox
 * line prefixed `[<n>] `, from 1 in file order; with `n`, that checkbox's line
 * only; with `raw`, the content as the parser bounds it.
 * @param {string} text  the document
 * @param {import('../../store/document.js').Section} section
 * @param {number|null} n
 * @param {boolean} raw
 */
function sectionText(text, section, n, raw) {
  const { start, end } = section.content;
  if (raw) return text.slice(start, end);
  if (n !== null) {
    const box = checkbox(section.checkboxes, section.name, n);
    const from = lineStart(text, box.start);
    const to = text.indexOf('\n', box.start);
    return text.slice(from, to < 0 ? end : to).trimEnd();
  }
  let out = '';
  let at = start;
  for (const [i, box] of section.checkboxes.entries()) {
    const from = lineStart(text, box.start);
    out += `${text.slice(at, from)}[${i + 1}] `;
    at = from;
  }
  return contentText(out + text.slice(at, end));
}

/**
 * The regex of `search`, as a JavaScript RegExp. A value that does not compile
 * is an error that names `search`.
 * @param {string} value
 */
function searchRegex(value) {
  try {
    return new RegExp(value);
  } catch (e) {
    throw new Error(`search: ${/** @type {Error} */ (e).message}`);
  }
}

/** @type {import('./index.js').Op} */
export const item = {
  args: {},
  actions: {
    set: { help: "replace a section's content", args: { ...ID, ...SECTION, ...TEXT } },
    append: { help: 'add text at the end of a section', args: { ...ID, ...SECTION, ...TEXT } },
    reset: { help: 'set a section back to its initial content', args: { ...ID, ...SECTION } },
    check: { help: 'tick the Nth checkbox of a section', args: { ...ID, ...SECTION, ...N } },
    uncheck: { help: 'clear the Nth checkbox of a section', args: { ...ID, ...SECTION, ...N } },
    describe: { help: "the type's section definitions", args: { type: { help: 'the item type' } } },
    sections: { help: "the item's sections, in order", args: { ...ID } },
    get: {
      help: 'a section with numbered checkboxes, or only its Nth checkbox',
      args: {
        ...ID,
        ...SECTION,
        N: { nargs: '?', type: 'int', help: 'only this checkbox, from 1' },
        '--raw': { action: 'store_true', help: 'the content as the parser bounds it, with no numbers' },
      },
    },
    search: {
      help: 'one line per line of a section that matches',
      args: {
        regex: { help: 'a JavaScript regex' },
        '--type': { help: 'only items of this type' },
        '--section': { help: 'only this section' },
        '--status': { help: 'only items with this status' },
      },
    },
  },
  schema: SCHEMA,
  run: async (args, ctx) => {
    const { action } = args;
    switch (action) {
      case 'set':
      case 'append':
      case 'reset':
      case 'check':
      case 'uncheck':
        return writeSection(action, args, ctx);
      case 'describe': {
        const type = itemType(ctx, /** @type {string} */ (args.type));
        return (itemDefinition(ctx, type).sections ?? []).map(
          (/** @type {Record<string, any>} */ { name, purpose, required, initial }) => ({
            type,
            name,
            ...(purpose === undefined ? {} : { purpose }),
            ...(required === undefined ? {} : { required }),
            ...(initial === undefined ? {} : { initial }),
            text: name,
          }),
        );
      }
      case 'sections': {
        const { item: found, parsed } = readItem(ctx, /** @type {string} */ (args.id));
        return parsed.sections.map(({ name }) => ({ item_id: found.id, name, text: name }));
      }
      case 'get': {
        const { item: found, text, definition, parsed } = readItem(ctx, /** @type {string} */ (args.id));
        const name = /** @type {string} */ (args.section);
        defined(definition, name);
        const n = /** @type {number|null} */ (args.N ?? null);
        const section = parsed.sections.find((s) => s.name === name);
        // A defined section that the document lacks is empty, with no checkbox.
        if (section === undefined && n !== null) checkbox([], name, n);
        const content = section === undefined ? '' : sectionText(text, section, n, Boolean(args.raw));
        return { item_id: found.id, section: name, text: content };
      }
      case 'search': {
        const regex = searchRegex(/** @type {string} */ (args.regex));
        const type = args.type == null ? null : itemType(ctx, /** @type {string} */ (args.type));
        const records = [];
        for (const found of listItems(ctx)) {
          if (type !== null && found.type !== type) continue;
          if (args.status != null && readState(ctx, found)?.status !== args.status) continue;
          const text = backlogText(ctx, `${found.path}/${DOCUMENT}`) ?? '';
          for (const section of parseDocument(text).sections) {
            if (args.section != null && section.name !== args.section) continue;
            for (const line of section.text.split(/\r?\n/)) {
              if (!regex.test(line)) continue;
              records.push({
                item_id: found.id,
                section: section.name,
                line,
                text: `${found.id}  ${section.name}  ${line}`,
              });
            }
          }
        }
        return records;
      }
    }
  },
};
