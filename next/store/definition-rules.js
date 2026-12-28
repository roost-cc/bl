/**
 * definition-rules.js — which findings of a definition rule a check gives.
 *
 * A definition rule compares an item's files or its graph entries with the shop's configuration:
 * its item definition (sections, attributes, parent slots, statuses), the child limits of its
 * parents, the task-list sections of its flow, and the repos of `backlog.yaml`. The
 * configuration can change after an item was written, so an item that matched can differ later
 * with no edit of its own. The check that makes the findings says which of them are of a
 * definition rule. This module says which of those stay, for one item:
 *
 * - none, when the item is closed before the change and after it: a closed item stays as it was
 *   when it was closed, and never needs to match the current definition;
 * - each one, in a check of the files as they are (`bl-validate`);
 * - each one, when the change must leave the item correct: a change that closes or reopens the
 *   item, and a change by work (not by an edit command) to the item's own files. Work on an item
 *   needs an item that matches its definition;
 * - else (an edit command, such as `bl item set` or `bl sync --commit`, and a change to a graph
 *   file only, for an item whose own files the change does not change), each one that the same
 *   check of the item's files or graph entries before the change does not give. Each finding
 *   before the change matches one equal finding after it, so a further copy of a fault is added.
 *   So such a change is refused only for a fault that it adds, and an item that differs can be
 *   fixed one step at a time. An item that the change creates has no files before it, so each of
 *   its findings stays.
 *
 * The callers, `checkItem` in `write.js` and `checkGraphs` in `graphs.js`, give the facts of the
 * check: the status before and after the change, its kind, and whose files it changes.
 * A finding of any other rule is not given to this module: it stays always.
 */

/**
 * @typedef {{ item: string|null, file: string, rule: string, section?: string|null, path?: string,
 *   message?: string }} DefinitionFinding
 *   a finding of a definition rule, in the shape of a store write's finding
 */

/**
 * The text that two equal findings share: their item, file, rule, section, path and message.
 * @param {DefinitionFinding} finding
 */
const key = ({ item, file, rule, section, path, message }) =>
  JSON.stringify([item, file, rule, section ?? null, path ?? null, message ?? null]);

/**
 * The findings of `after` that stay, in their order.
 *
 * @template {DefinitionFinding} F
 * @param {object} check
 * @param {F[]} check.after  the definition findings of the item after the change, or as it is
 * @param {boolean} check.closedBefore  whether the item is closed before the change; false for an
 *   item that the change creates
 * @param {boolean} check.closedAfter  whether the item is closed after the change
 * @param {boolean} check.asIs  whether the check is of the files as they are, not of a change
 * @param {boolean} check.edit  whether the change is made by an edit command
 * @param {boolean} check.ownFiles  whether the change changes the item's own files, not only a
 *   graph entry of it
 * @param {() => DefinitionFinding[]} check.before  the definition findings of the same check of
 *   the item before the change; none for an item that the change creates. It is called only when
 *   no other case decides.
 * @returns {F[]}
 */
export function definitionFindings({ after, closedBefore, closedAfter, asIs, edit, ownFiles, before }) {
  if (closedBefore && closedAfter) return [];
  const mustBeCorrect = closedBefore !== closedAfter || (!edit && ownFiles);
  if (asIs || mustBeCorrect || after.length === 0) return after;
  /** @type {Map<string, number>} each finding before the change → how many times it is still unmatched */
  const held = new Map();
  for (const finding of before()) held.set(key(finding), (held.get(key(finding)) ?? 0) + 1);
  return after.filter((finding) => {
    const left = held.get(key(finding)) ?? 0;
    if (left > 0) held.set(key(finding), left - 1);
    return left === 0;
  });
}
