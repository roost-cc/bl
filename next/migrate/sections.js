/**
 * sections.js — an item document brought in line with its type's sections,
 * every word kept (F-146 D6: D-765, Decisions A4, A5 and A7; S-2095;
 * migration.md, "Sections of every item").
 *
 * `migrateSections` reads the document with `parseDocument`, so a `##` inside
 * a fenced code block is no section, and rebuilds it from the source ranges:
 *
 * 1. The level-1 heading stays first, as it is.
 * 2. The defined sections follow in their defined sequence (a feature's Goal
 *    comes before its Premise: Decision A7). A section that the step does not
 *    change keeps every byte, from its heading to the next section.
 * 3. A section that the type does not define, and a repeat of a defined one,
 *    becomes a `###` subsection with the same heading, in its old sequence, at
 *    the end of the destination section: `## Notes` when the type defines
 *    it, else the type's first required section (a component's Boundary, an
 *    epic's Outcome, a theme's Overview). Its own headings go one level down.
 *    A setext heading (`Title` over `---`) that moves becomes an ATX heading
 *    (`### Title`) with the same text.
 * 4. The text between the level-1 heading and the first section is a task's
 *    `## Why`, before the text of a Why that exists; in any other type it is a
 *    `### Introduction` subsection, placed as in 3.
 * 5. A missing required section gets the type's `initial`, else
 *    `Not recorded before the migration.` A task's missing `## Task List` gets
 *    `- [x] The steps in Notes.`, ticked only when the task is closed.
 * 6. A component's Boundary starts with `Repo:`, `Home component of the
 *    repo.` and `Paths:` lines, and a theme's Overview ends, before any moved
 *    subsection, with `Repos:` and `Read first:` lines, each only when today's
 *    field is set (Decision A4).
 */

import { checkDocument, contentText, parseDocument } from '../store/document.js';

/** The text of a missing required section whose type gives no `initial` (Decision A5). */
export const NOT_RECORDED = 'Not recorded before the migration.';

/** The section that takes the moved subsections, when the type defines it. */
const NOTES = 'Notes';

/**
 * Today's item, as the sections step needs it.
 * @typedef {object} SectionItem
 * @property {string} type
 * @property {Record<string, any>} frontmatter  today's, every scalar a string
 * @property {boolean} closed  whether its new status is a closed status of its type
 */

/**
 * The item document `text` brought in line with `definition`. Throws when the
 * document has no level-1 heading, or when the result still fails
 * `checkDocument`.
 * @param {string} text  the item's `index.md`, with its level-1 heading first
 * @param {{ sections?: Array<{ name: string, required?: boolean, initial?: string }> }} definition
 * @param {SectionItem} item
 * @returns {string}
 */
export function migrateSections(text, definition, item) {
  const parsed = parseDocument(text);
  const defined = definition.sections ?? [];
  const title = parsed.nodes.find((n) => n.type === 'heading' && n.depth === 1);
  if (!title) throw new Error('the document has no level-1 heading');
  const titleEnd = title.position.end.offset;
  const first = parsed.sections[0]?.heading.start ?? text.length;
  const introduction = text.slice(titleEnd, first).trim() === '' ? null : { start: titleEnd, end: first };

  /** @type {Map<string, import('../store/document.js').Section>} each defined section's first occurrence */
  const kept = new Map();
  /** @type {string[]} the subsections for the destination section, in their old sequence */
  const moved = [];
  /** @type {Record<string, string[]>} text before a section's own text */
  const leads = {};
  /** @type {Record<string, string[]>} text after a section's own text, before the subsections */
  const tails = {};

  if (introduction && item.type === 'task') leads.Why = [movedDown(text, introduction, parsed.nodes, 2)];
  else if (introduction) moved.push(`### Introduction\n\n${movedDown(text, introduction, parsed.nodes, 3)}`);
  for (const section of parsed.sections) {
    if (defined.some((d) => d.name === section.name) && !kept.has(section.name)) {
      kept.set(section.name, section);
      continue;
    }
    const node = parsed.nodes.find((n) => n.position.start.offset === section.heading.start);
    const heading = movedHeading(text, node, 3);
    const content = movedDown(text, section.content, section.nodes, 3);
    moved.push(content === '' ? heading : `${heading}\n\n${content}`);
  }
  if (item.type === 'component') leads.Boundary = componentLines(item.frontmatter);
  if (item.type === 'theme') tails.Overview = themeLines(item.frontmatter);

  const destination = defined.some((d) => d.name === NOTES) ? NOTES : defined.find((d) => d.required)?.name;
  if (moved.length > 0 && destination === undefined) {
    throw new Error('the type defines neither Notes nor a required section to take the moved sections');
  }

  const pieces = [text.slice(0, introduction ? titleEnd : first)];
  for (const d of defined) {
    const section = kept.get(d.name);
    const blocks = d.name === destination ? moved : [];
    const lead = leads[d.name] ?? [];
    const tail = tails[d.name] ?? [];
    if (section && lead.length + tail.length + blocks.length === 0) {
      pieces.push(text.slice(section.heading.start, section.content.end));
      continue;
    }
    const own = section ? [section.text] : lead.length + tail.length === 0 && d.required ? [missing(d, item)] : [];
    const parts = [...lead, ...own, ...tail].filter((part) => part !== '');
    if (!section && parts.length + blocks.length === 0) continue;
    const heading = section ? text.slice(section.heading.start, section.heading.end) : `## ${d.name}`;
    pieces.push([heading, ...parts, ...blocks].join('\n\n'));
  }

  let out = pieces[0];
  for (const piece of pieces.slice(1)) out += (out.endsWith('\n\n') ? '' : out.endsWith('\n') ? '\n' : '\n\n') + piece;
  if (out === text) return text;
  out = `${out.trimEnd()}\n`;
  const faults = checkDocument(parseDocument(out), definition);
  if (faults.length > 0) {
    throw new Error(`the sections still fail: ${faults.map((f) => `${f.rule} ${f.section ?? ''}`.trim()).join(', ')}`);
  }
  return out;
}

/**
 * The text of a missing required section: a task's Task List item, else the
 * section's `initial`, else `NOT_RECORDED`.
 * @param {{ name: string, initial?: string }} d
 * @param {SectionItem} item
 */
function missing(d, item) {
  if (item.type === 'task' && d.name === 'Task List') return `- [${item.closed ? 'x' : ' '}] The steps in Notes.`;
  return d.initial ?? NOT_RECORDED;
}

/**
 * The text of `range`, without its leading blank lines and trailing white
 * space, with each heading among the top-level `nodes` inside it one level
 * down, and never at or above `level`, the level of the heading it now sits
 * under (a heading cannot go below level 6).
 * @param {string} text
 * @param {{ start: number, end: number }} range
 * @param {any[]} nodes  top-level mdast nodes; those outside `range` are ignored
 * @param {number} level
 */
function movedDown(text, range, nodes, level) {
  let out = '';
  let at = range.start;
  for (const node of nodes) {
    const { offset } = node.position.start;
    if (node.type !== 'heading' || offset < range.start || node.position.end.offset > range.end) continue;
    out += `${text.slice(at, offset)}${movedHeading(text, node, Math.min(6, Math.max(node.depth + 1, level + 1)))}`;
    at = node.position.end.offset;
  }
  return contentText(out + text.slice(at, range.end));
}

/**
 * The heading `node` at `depth`: an ATX heading (`## Title`) keeps its text
 * after the `#`s; a setext heading (`Title` over `---`) becomes an ATX heading
 * with its text, the lines of a heading of several lines joined by a space.
 * @param {string} text
 * @param {any} node  an mdast heading
 * @param {number} depth
 */
function movedHeading(text, node, depth) {
  const start = node.position.start.offset;
  // An ATX heading's `#`s end at a space, a tab or the line end; a setext heading's text may start with `#1`.
  if (new RegExp(`^#{${node.depth}}(?![^ \\t\\r\\n])`).test(text.slice(start))) {
    return `${'#'.repeat(depth)}${text.slice(start + node.depth, node.position.end.offset)}`;
  }
  const inline = text.slice(node.children[0].position.start.offset, node.children.at(-1).position.end.offset);
  return `${'#'.repeat(depth)} ${inline
    .split('\n')
    .map((line) => line.trim())
    .join(' ')}`;
}

/** A list of today's frontmatter (`["a", "b"]`, or one string) as its entries. */
const entries = (/** @type {unknown} */ value) => (value === undefined || value === '' ? [] : [value].flat());

/** A path or glob as inline code, so `*` reads as no emphasis. */
const code = (/** @type {string} */ path) => `\`${path}\``;

/**
 * A component's `repo`, `home` and `paths` as text (Decision A4, item 1).
 * @param {Record<string, any>} fm
 */
function componentLines(fm) {
  const paths = entries(fm.paths);
  return [
    ...(fm.repo ? [`Repo: ${fm.repo}`] : []),
    ...(fm.home === 'true' ? ['Home component of the repo.'] : []),
    ...(paths.length > 0 ? [`Paths: ${paths.map(code).join(', ')}`] : []),
  ];
}

/**
 * A theme's `repos` and `brief` as text (Decision A4, item 3).
 * @param {Record<string, any>} fm
 */
function themeLines(fm) {
  const repos = entries(fm.repos);
  const brief = entries(fm.brief);
  return [
    ...(repos.length > 0 ? [`Repos: ${repos.join(', ')}`] : []),
    ...(brief.length > 0 ? [`Read first: ${brief.map(code).join(', ')}`] : []),
  ];
}
