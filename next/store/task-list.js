/**
 * task-list.js — a section's task list, read from the one parse of the item
 * document (F-144 D1; tasks.md "The `run_task_list` step", D-90).
 *
 * The section holds an optional setup block (a fenced `sh` code block), then
 * exactly one `-` list, and nothing else. Every item of the list has a checkbox and one
 * of three shapes: inline code alone (`command`), a label with one code block
 * under it (`script`), or a label alone (`label`). `taskList` gives the parts
 * and one fault for each break of these rules. The store write and the
 * `run_task_list` step both call it.
 */

import { toString } from 'mdast-util-to-string';

/**
 * @typedef {import('./document.js').Section} Section
 *
 * @typedef {object} TaskItem
 * @property {number|null} n  the item's checkbox number in the section, from 1, the number
 *   `w.check` takes; null when the item has no checkbox
 * @property {boolean|null} checked  null when the item has no checkbox
 * @property {'command'|'script'|'label'} shape
 * @property {string} label  the command for a `command` item, else the text of its paragraph
 * @property {string|null} script  the command or the code block's value; null for a `label` item
 *
 * @typedef {{ message: string }} TaskListFault
 *
 * @typedef {object} TaskList
 * @property {string|null} setup  the value of the setup block, or null
 * @property {TaskItem[]} items  in file order
 * @property {TaskListFault[]} faults  empty when the list is well formed
 */

/** How a fault message names a node, with its article. */
const NAMES = /** @type {Record<string, string>} */ ({
  code: 'a code block',
  list: 'a list',
  paragraph: 'a paragraph',
  heading: 'a heading',
  html: 'an HTML block',
  blockquote: 'a block quote',
  thematicBreak: 'a thematic break',
  table: 'a table',
  definition: 'a link definition',
});

/** @param {any} node */
const named = (node) => NAMES[node.type] ?? `a ${node.type} node`;

/**
 * Read one list item.
 *
 * @param {Section} section
 * @param {any} node  a `listItem`
 * @param {number} i  its position among the items, from 1
 * @param {TaskListFault[]} faults  the item's faults are added here
 * @returns {TaskItem}
 */
function readItem(section, node, i, faults) {
  /** @param {string} message */
  const fault = (message) => faults.push({ message: `item ${i}: ${message}` });
  if (node.marker !== '-') fault(`starts with ${/[.)]/.test(node.marker) ? 'a number' : `"${node.marker}"`}, not "-"`);
  const checked = typeof node.checked === 'boolean' ? node.checked : null;
  if (checked === null) fault('has no checkbox');
  const n = checked === null ? null : section.checkboxes.findIndex((c) => c.start === node.checkRange.start) + 1;

  const [first, ...rest] = node.children;
  const paragraph = first?.type === 'paragraph' ? first : null;
  let code = null;
  for (const child of paragraph ? rest : node.children) {
    if (child.type === 'list') fault('has a nested list');
    else if (child.type !== 'code') fault(`has ${named(child)}`);
    else if (!child.fenced) fault('has a code block that is not fenced');
    else if (!paragraph) fault('has a code block without a label');
    else if (code) fault('has a second code block');
    else code = child;
  }

  const inline = paragraph?.children.length === 1 && paragraph.children[0].type === 'inlineCode';
  const label = paragraph ? (inline ? paragraph.children[0].value : toString(paragraph)) : '';
  // `sh -e -c ''` exits 0, so an item with no code would be ticked having run nothing.
  const script = code ? code.value : inline ? label : null;
  if (script !== null && script.trim() === '') fault('has no code');
  if (code) return { n, checked, shape: 'script', label, script: code.value };
  if (inline) return { n, checked, shape: 'command', label, script: label };
  return { n, checked, shape: 'label', label, script: null };
}

/**
 * Read a section's task list.
 *
 * @param {Section} section
 * @returns {TaskList}
 */
export function taskList(section) {
  /** @type {TaskListFault[]} */
  const faults = [];
  /** @type {string|null} */
  let setup = null;
  /** @type {any} */
  let list = null;
  for (const node of section.nodes) {
    if (list !== null)
      faults.push({ message: node.type === 'list' ? 'a second list' : `${named(node)} after the list` });
    else if (node.type === 'list') list = node;
    else if (node.type !== 'code') faults.push({ message: `${named(node)} before the list` });
    else if (!node.fenced) faults.push({ message: 'a code block before the list is not fenced' });
    else if (node.lang !== 'sh')
      faults.push({ message: `a code block before the list is "${node.lang ?? ''}", not "sh"` });
    else if (setup !== null) faults.push({ message: 'a second setup block' });
    else setup = node.value;
  }
  if (list === null) {
    faults.push({ message: 'the section has no list' });
    return { setup, items: [], faults };
  }
  const items = list.children.map((/** @type {any} */ node, /** @type {number} */ index) =>
    readItem(section, node, index + 1, faults),
  );
  return { setup, items, faults };
}
