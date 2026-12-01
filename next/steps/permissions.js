/**
 * permissions.js — the permission set of an agent session (F-154 A1, D3).
 *
 * `permissionsOf(ctx)` reads `config/permissions.yaml`, after the operator's
 * layer, and gives one CLI-neutral set for every adapter: the tool patterns
 * that the session may and may not use, and the directories it may read and
 * write. Each adapter translates the set into its CLI's form; the step never
 * reads a CLI's form.
 */

import { join, resolve } from 'path';

/** @typedef {import('./index.js').StepContext} StepContext */

const PERMISSIONS = 'permissions';

/**
 * The denial log, under the backlog root (F-157 D4, Decision A1): one JSON
 * line per tool call that a headless session's CLI denied. `runSession`
 * appends to it; `bl allow` reads it.
 */
export const DENIALS_FILE = join('.bl', 'denials.jsonl');

/**
 * @typedef {object} Permissions
 * @property {string[]} allow  the patterns of `allow` that `deny` does not name
 * @property {string[]} deny  the patterns of `deny`; deny wins
 * @property {string[]} read  absolute directories the session may read
 * @property {string[]} write  absolute directories the session may write: the
 *   extra ones, then each repo context's worktree and the backlog root
 */

/**
 * The permission set of a session of `ctx`. A relative directory resolves
 * against the backlog root, and each directory is given once. With no
 * `config/permissions.yaml`, every list but `write` is empty.
 * @param {StepContext} ctx
 * @returns {Permissions}
 */
export function permissionsOf(ctx) {
  const file = /** @type {Partial<Record<'allow'|'deny'|'read'|'write', Record<string, true>>>} */ (
    ctx.config.file(PERMISSIONS) ?? {}
  );
  const keys = (/** @type {'allow'|'deny'|'read'|'write'} */ key) => Object.keys(file[key] ?? {});
  const dirs = (/** @type {string[]} */ paths) => [...new Set(paths.map((path) => resolve(ctx.backlogDir, path)))];
  const deny = keys('deny');
  return {
    allow: keys('allow').filter((pattern) => !deny.includes(pattern)),
    deny,
    read: dirs(keys('read')),
    write: dirs([...keys('write'), ...ctx.repos.map((repo) => repo.worktree_path), ctx.backlogDir]),
  };
}
