/**
 * document.js — an item document (`index.md`) read with mdast, and checked
 * against its type's sections (F-137 D4; items.md "Parser", D-764).
 *
 * The parse is `mdast-util-from-markdown` with the GFM task list extension.
 * It is the only Markdown parse of the store: the section writes, the store
 * write's checks and the record all read its result. Every range is a pair of
 * offsets into the text as given, so a write can replace one range and keep
 * every other character.
 *
 * The outline of a parse (`outlineOf`) is the part of it that is plain JSON: the title and the
 * ranges, without the mdast nodes and without the texts. `fromOutline` gives the parse back from
 * the document's text and its outline. The parse cache (`parse-cache.js`, S-2172) keeps outlines,
 * so a read over many items parses only the documents whose text changed.
 */

import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmTaskListItemFromMarkdown } from 'mdast-util-gfm-task-list-item';
import { toString } from 'mdast-util-to-string';
import { gfmTaskListItem } from 'micromark-extension-gfm-task-list-item';

/** The file name of the item document in an item directory. */
export const DOCUMENT = 'index.md';

/**
 * The backlog path of the item's `index.md`: the record's `path`, and the file of its `body`.
 * @param {import('./items.js').Item} item
 */
export const documentPath = (item) => `${item.path}/${DOCUMENT}`;

/**
 * @typedef {{ start: number, end: number }} Range  offsets into the text; `end` is exclusive
 *
 * @typedef {object} Checkbox
 * @property {boolean} checked
 * @property {string} text  the source text of the item's first paragraph, after the `[ ]` or `[x]`
 * @property {number} start  the offset of the `[` of the box
 * @property {number} end    the offset after its `]`
 * @property {number} textEnd  the offset after the item's first paragraph, where `text` ends
 *
 * @typedef {object} Section
 * @property {string} name     the level-2 heading's text, as `mdast-util-to-string` reads it
 * @property {Range} heading   the heading's source
 * @property {Range} content   from the heading's end to the next level-2 heading, or to the end of the text
 * @property {string} text     the content without its leading blank lines and its trailing white space
 * @property {Checkbox[]} checkboxes  the section's task list items at any depth, in file order
 * @property {any[]} nodes  the section's top-level mdast nodes, in file order; a task list item
 *   with a checkbox also has `checkRange`, the `Range` of its `[ ]` or `[x]`; every list item has
 *   `marker` (`sourceForms`), and a fenced code node has `fenced: true`
 *
 * @typedef {object} ParsedDocument
 * @property {string|null} title
 * @property {Section[]} sections
 * @property {any[]} nodes  the document's top-level mdast nodes, in file order
 */

/**
 * Records the source range of each task list item's `[ ]`/`[x]` on its list
 * item node. The check token is read inside the item's first paragraph, so
 * the list item is the node under the top of the stack, as in
 * `mdast-util-gfm-task-list-item` itself.
 */
const checkRange = {
  exit: {
    /** @this {any} @param {any} token */
    taskListCheck(token) {
      this.stack[this.stack.length - 2].checkRange = { start: token.start.offset, end: token.end.offset };
    },
  },
};

/**
 * Records two source forms that mdast drops and the task-list shape rules
 * need (F-144 D1, D-90): the marker of each list item (`-`, `*`, `+`, or `.`
 * or `)` after a number) as `marker` on the list item node, and
 * `fenced: true` on a code node with a fence (a code node without it is an
 * indented code block). The list item and the code node are the top of the
 * stack when their marker or opening fence sequence is read; at the closing
 * fence the top is a buffer that mdast drops.
 */
const sourceForms = {
  enter: {
    /** @this {any} */
    codeFencedFenceSequence() {
      this.stack[this.stack.length - 1].fenced = true;
    },
  },
  exit: {
    /** @this {any} @param {any} token */
    listItemMarker(token) {
      this.stack[this.stack.length - 1].marker = this.sliceSerialize(token);
    },
  },
};

/**
 * A section's content as `Section.text` holds it: without its leading blank
 * lines and its trailing white space.
 *
 * @param {string} content
 */
export const contentText = (content) => content.replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd();

/**
 * A checkbox's text as `Checkbox.text` holds it: from the box's end to `textEnd`, without its
 * leading spaces and tabs.
 *
 * @param {string} text  the document's text
 * @param {{ end: number, textEnd: number }} box
 */
const checkboxText = (text, { end, textEnd }) => text.slice(end, textEnd).replace(/^[ \t]+/, '');

/** @param {any} node @param {(node: any) => void} visit */
function walk(node, visit) {
  visit(node);
  for (const child of node.children ?? []) walk(child, visit);
}

/**
 * Parse an item document.
 *
 * @param {string} text
 * @returns {ParsedDocument}  `title` is the text of the first level-1 heading, or null
 */
export function parseDocument(text) {
  const tree = fromMarkdown(text, {
    extensions: [gfmTaskListItem()],
    mdastExtensions: [gfmTaskListItemFromMarkdown(), checkRange, sourceForms],
  });
  const top = tree.children;
  const titleNode = top.find((n) => n.type === 'heading' && n.depth === 1);
  const headings = top.filter((n) => n.type === 'heading' && n.depth === 2);

  const sections = headings.map((heading, i) => {
    const start = heading.position.end.offset;
    const end = i + 1 < headings.length ? headings[i + 1].position.start.offset : text.length;
    const nodes = top.filter((node) => node.position.start.offset >= start && node.position.end.offset <= end);
    /** @type {Checkbox[]} */
    const checkboxes = [];
    for (const node of nodes) {
      walk(node, (n) => {
        if (n.type !== 'listItem' || typeof n.checked !== 'boolean') return;
        const box = n.checkRange;
        const range = { start: box.start, end: box.end, textEnd: n.children[0].position.end.offset };
        checkboxes.push({ checked: n.checked, text: checkboxText(text, range), ...range });
      });
    }
    return {
      name: toString(heading),
      heading: { start: heading.position.start.offset, end: start },
      content: { start, end },
      text: contentText(text.slice(start, end)),
      checkboxes,
      nodes,
    };
  });

  return { title: titleNode ? toString(titleNode) : null, sections, nodes: top };
}

/**
 * @typedef {object} Outline  a parse without its mdast nodes and without the texts that are parts
 *   of the document's text: plain JSON, which the parse cache keeps (`parse-cache.js`)
 * @property {string|null} title
 * @property {Array<{ name: string, heading: Range, content: Range,
 *   checkboxes: Array<{ checked: boolean, start: number, end: number, textEnd: number }> }>} sections
 */

/**
 * The outline of a parsed document.
 *
 * @param {Pick<ParsedDocument, 'title' | 'sections'>} parsed
 * @returns {Outline}
 */
export const outlineOf = ({ title, sections }) => ({
  title,
  sections: sections.map(({ name, heading, content, checkboxes }) => ({
    name,
    heading,
    content,
    checkboxes: checkboxes.map(({ checked, start, end, textEnd }) => ({ checked, start, end, textEnd })),
  })),
});

/**
 * The parse of `text` from its outline, without the mdast nodes: the title, and each section with
 * its `text` and each checkbox with its `text`, as `parseDocument` gives them.
 *
 * @param {string} text  the document's text, the one that the outline is of
 * @param {Outline} outline
 * @returns {{ title: string|null, sections: Array<Omit<Section, 'nodes'>> }}
 */
export const fromOutline = (text, { title, sections }) => ({
  title,
  sections: sections.map((section) => ({
    ...section,
    text: contentText(text.slice(section.content.start, section.content.end)),
    checkboxes: section.checkboxes.map((box) => ({ ...box, text: checkboxText(text, box) })),
  })),
});

/**
 * @typedef {'no-title'|'unknown-section'|'missing-section'|'duplicate-section'|'section-order'} DocumentRule
 * @typedef {{ rule: DocumentRule, section: string|null }} DocumentFinding
 */

/**
 * Check a parsed document against its type's definition (D-764). The
 * findings are, in this order: `no-title` (section null) when there is no
 * level-1 heading or its text is empty or blank; `unknown-section`
 * for each section the type does not define; `duplicate-section` for each
 * repeat of a defined section; `section-order` for each defined section that
 * comes after a section defined later than it; `missing-section` for each
 * required section the document does not have.
 *
 * @param {ParsedDocument} parsed
 * @param {{ sections?: Array<{ name: string, required?: boolean }> }} definition  the type's
 *   item definition; a type with no `sections` defines none
 * @returns {DocumentFinding[]}  empty when the document matches
 */
export function checkDocument(parsed, definition) {
  /** @type {DocumentFinding[]} */
  const findings = [];
  if ((parsed.title ?? '').trim() === '') findings.push({ rule: 'no-title', section: null });
  const defined = definition.sections ?? [];
  const order = new Map(defined.map((s, i) => [s.name, i]));
  const seen = new Set();
  let latest = -1;
  for (const { name } of parsed.sections) {
    const index = order.get(name);
    if (index === undefined) findings.push({ rule: 'unknown-section', section: name });
    else if (seen.has(name)) findings.push({ rule: 'duplicate-section', section: name });
    else {
      seen.add(name);
      if (index < latest) findings.push({ rule: 'section-order', section: name });
      latest = Math.max(latest, index);
    }
  }
  for (const { name, required } of defined)
    if (required && !seen.has(name)) findings.push({ rule: 'missing-section', section: name });
  return findings;
}
