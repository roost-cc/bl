/**
 * unmatched.js — which keys of a list after a change the list before it does not hold.
 *
 * Each key before the change matches one equal key after it, so a key that the change added,
 * also a further copy of a key that was there, is unmatched, and a key that it kept is matched,
 * wherever it now is. The added lines of a log (`addedLines` in `store/jsonl.js`) and the added
 * definition findings of an item (`definitionFindings` in `store/definition-rules.js`) use it.
 */

/**
 * For each key of `after`, in order, whether no key of `before` is left to match it.
 * @param {string[]} before
 * @param {string[]} after
 * @returns {boolean[]}
 */
export function unmatched(before, after) {
  /** @type {Map<string, number>} each key of `before` → how many times it is still unmatched */
  const held = new Map();
  for (const key of before) held.set(key, (held.get(key) ?? 0) + 1);
  return after.map((key) => {
    const left = held.get(key) ?? 0;
    if (left > 0) held.set(key, left - 1);
    return left === 0;
  });
}
