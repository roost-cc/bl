/**
 * sections.js — the section writes of an item document (F-137 D5; items.md
 * "Operations"): `set`, `append`, `reset`, `check` and `uncheck`, and
 * `checkboxText` (F-142 D1).
 *
 * Each write is a function from the document's text to its new text, on the
 * ranges of `parseDocument`. It replaces only the section's content range, so
 * every character outside that range stays as it was. A write to a defined
 * section that the document lacks first creates the section in its defined
 * place. The store write calls these functions; they write no file.
 */

import { contentText, parseDocument } from './document.js';

/**
 * @typedef {{ name: string, initial?: string }} SectionDefinition
 * @typedef {{ sections?: SectionDefinition[] }} ItemDefinition  the type's item definition;
 *   a type with no `sections` defines none
 * @typedef {import('./document.js').Section} Section
 */

/**
 * The definition of section `name`. An unknown name is an error that lists
 * the type's sections.
 *
 * @param {ItemDefinition} definition
 * @param {string} name
 * @returns {SectionDefinition}
 */
export function defined(definition, name) {
  const found = definition.sections?.find((s) => s.name === name);
  if (found) return found;
  const names = (definition.sections ?? []).map((s) => s.name).join(', ');
  throw new Error(`unknown section "${name}": the type's sections are ${names}`);
}

/**
 * The text with an empty section `name` inserted when the document lacks
 * it: after the nearest section defined before it that the document has; if
 * none, before the first level-2 heading, or at the end.
 *
 * @param {string} text
 * @param {ItemDefinition} definition
 * @param {string} name  a defined section
 */
function ensure(text, definition, name) {
  const { sections } = parseDocument(text);
  if (sections.some((s) => s.name === name)) return text;
  const index = definition.sections.findIndex((s) => s.name === name);
  const before = new Set(definition.sections.slice(0, index).map((s) => s.name));
  const after = sections.findLast((s) => before.has(s.name)) ?? null;
  const at = after ? after.content.end : (sections[0]?.heading.start ?? text.length);
  if (at < text.length) return `${text.slice(0, at)}## ${name}\n\n${text.slice(at)}`;
  const gap = text === '' || text.endsWith('\n\n') ? '' : text.endsWith('\n') ? '\n' : '\n\n';
  return `${text}${gap}## ${name}\n`;
}

/**
 * The section `name`, created first when it is defined and missing.
 *
 * @param {string} text
 * @param {ItemDefinition} definition
 * @param {string} name
 * @returns {{ text: string, section: Section }}
 */
function locate(text, definition, name) {
  defined(definition, name);
  const out = ensure(text, definition, name);
  const section = /** @type {Section} */ (parseDocument(out).sections.find((s) => s.name === name));
  return { text: out, section };
}

/**
 * The text with the section's content range replaced by `content` in D5's
 * layout: one blank line after the heading, the content with one trailing
 * newline, and one blank line before the next heading. The last section ends
 * with one newline.
 *
 * @param {string} text
 * @param {Section} section
 * @param {string} content
 */
function replace(text, section, content) {
  const { start, end } = section.content;
  const body = contentText(content);
  const last = end === text.length;
  const written = (body ? `\n\n${body}\n` : '\n') + (last ? '' : '\n');
  return text.slice(0, start) + written + text.slice(end);
}

/**
 * Replace a section's content.
 *
 * @param {string} text  the document
 * @param {ItemDefinition} definition
 * @param {string} name  the section
 * @param {string} content
 * @returns {string}
 */
export function set(text, definition, name, content) {
  const found = locate(text, definition, name);
  return replace(found.text, found.section, content);
}

/**
 * Add `content` at the end of a section, on the line after its last line.
 * When the section's content is still its `initial` (empty when none),
 * `content` replaces it.
 *
 * @param {string} text  the document
 * @param {ItemDefinition} definition
 * @param {string} name  the section
 * @param {string} content
 * @returns {string}
 */
export function append(text, definition, name, content) {
  const found = locate(text, definition, name);
  const initial = (defined(definition, name).initial ?? '').trim();
  const current = found.section.text;
  const added = contentText(content);
  return replace(found.text, found.section, current === initial ? added : `${current}\n${added}`);
}

/**
 * Set a section's content to its `initial`, or to empty when the definition
 * gives none.
 *
 * @param {string} text  the document
 * @param {ItemDefinition} definition
 * @param {string} name  the section
 * @returns {string}
 */
export function reset(text, definition, name) {
  return set(text, definition, name, defined(definition, name).initial ?? '');
}

/**
 * The Nth checkbox of section `name`, from 1, of its `checkboxes`. A number
 * past the last checkbox is an error that gives the count.
 *
 * @param {import('./document.js').Checkbox[]} boxes  the section's checkboxes
 * @param {string} name  the section
 * @param {number} n
 * @returns {import('./document.js').Checkbox}
 */
export function checkbox(boxes, name, n) {
  if (!(Number.isInteger(n) && n >= 1 && n <= boxes.length))
    throw new Error(`no checkbox ${n} in section "${name}": it has ${boxes.length} checkbox(es)`);
  return boxes[n - 1];
}

/**
 * The text with the Nth checkbox's mark of a section set to `mark`
 * (`checkbox`).
 *
 * @param {string} text
 * @param {ItemDefinition} definition
 * @param {string} name
 * @param {number} n  from 1
 * @param {'[x]'|'[ ]'} value
 */
function mark(text, definition, name, n, value) {
  const found = locate(text, definition, name);
  const box = checkbox(found.section.checkboxes, name, n);
  return found.text.slice(0, box.start) + value + found.text.slice(box.end);
}

/**
 * Tick the Nth checkbox of a section (from 1).
 *
 * @param {string} text  the document
 * @param {ItemDefinition} definition
 * @param {string} name  the section
 * @param {number} n
 * @returns {string}
 */
export function check(text, definition, name, n) {
  return mark(text, definition, name, n, '[x]');
}

/**
 * Set the text of the Nth checkbox of a section (from 1): the source text of
 * its first paragraph after the mark and its spaces (`Checkbox.text`) becomes
 * `content`. The mark, the spaces and every other character stay as they were.
 * Triage records there what it did with a Deferred bullet (F-142 D4). With
 * `was`, a box that is ticked, or whose text is not `was`, is an error: the
 * section changed after the caller read the box.
 *
 * @param {string} text  the document
 * @param {ItemDefinition} definition
 * @param {string} name  the section
 * @param {number} n
 * @param {string} content
 * @param {string} [was]  the text of the open box that the caller read
 * @returns {string}
 */
export function checkboxText(text, definition, name, n, content, was) {
  const found = locate(text, definition, name);
  const box = checkbox(found.section.checkboxes, name, n);
  if (was !== undefined && (box.checked || box.text !== was)) {
    throw new Error(`checkbox ${n} in section "${name}" is no longer the open "${was}": the section changed`);
  }
  const start = box.end + found.text.slice(box.end).search(/[^ \t]|$/);
  return found.text.slice(0, start) + content + found.text.slice(start + box.text.length);
}

/**
 * Clear the Nth checkbox of a section (from 1).
 *
 * @param {string} text  the document
 * @param {ItemDefinition} definition
 * @param {string} name  the section
 * @param {number} n
 * @returns {string}
 */
export function uncheck(text, definition, name, n) {
  return mark(text, definition, name, n, '[ ]');
}
