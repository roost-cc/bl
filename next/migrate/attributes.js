/**
 * attributes.js — the `attributes.json` of each migrated item (F-146 D5,
 * S-2094; migration.md, "Where today's frontmatter goes").
 *
 * - A story: `points`; `effort` when it is not empty; `category` from
 *   today's `type` (items.md, "Story category", D-611); and `repos`, its
 *   component's `repo` (F-143 Decision A1). The attribute `points` is
 *   required, so a story with none (a few superseded stories of the first
 *   backlog) gets 0.
 * - A task: `owner`.
 * - Every other type declares no attribute: `{}`.
 */

import { checkAttributes } from '../store/item-json.js';
import { wholeNumber } from './old-items.js';

/** Today's story `type` → its `category` (D-611). A story with no `type` is a feature. */
export const CATEGORY = Object.freeze({
  feature: 'feature',
  bug: 'bug',
  fix: 'bug',
  refactor: 'chore',
  docs: 'chore',
  chore: 'chore',
});

/**
 * The attributes of one of today's items. Throws, naming the item, on a
 * story `type` with no category, and when the result fails the attributes of
 * its type.
 * @param {import('./old-items.js').OldItem} item
 * @param {string|null} repo  a story's component's repo, or null
 * @param {Record<string, any>} definition  the item definition of its type
 * @returns {Record<string, unknown>}
 */
export function attributesOf(item, repo, definition) {
  const fm = item.frontmatter;
  /** @type {Record<string, unknown>} */
  let value = {};
  if (item.type === 'story') {
    const type = fm.type ?? 'feature';
    if (!Object.hasOwn(CATEGORY, type)) throw new Error(`${item.path}: type '${type}' has no category (D-611)`);
    value = {
      points: fm.points === undefined ? 0 : wholeNumber(fm.points, `${item.path}: points`),
      ...(fm.effort ? { effort: fm.effort } : {}),
      category: CATEGORY[type],
      ...(repo === null ? {} : { repos: [repo] }),
    };
  } else if (item.type === 'task') {
    value = { owner: fm.owner };
  }
  const [fault] = checkAttributes(value, definition);
  if (fault !== undefined) throw new Error(`${item.path}: attributes.json: ${fault.path} ${fault.message}`);
  return value;
}
