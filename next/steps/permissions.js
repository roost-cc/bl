/**
 * permissions.js — the permission set of an agent session (F-154 A1, D3).
 *
 * `permissionsOf(ctx)` reads `config/permissions.yaml`, after the operator's
 * layer, and gives one CLI-neutral set for every adapter: the tool patterns
 * that the session may and may not use, and the directories it may read and
 * write. Each adapter translates the set into its CLI's form; the step never
 * reads a CLI's form.
 *
 * For `bl allow` (F-157 D4): `grantedPatterns` and `twoWordGroups` read the
 * same file, and `suggestedPattern` asks a profile's adapter for the pattern
 * of a denial.
 */

import { join, resolve } from 'path';
import { adapterOf } from '../adapters/index.js';
import { profileOf } from './capacity.js';

/** @typedef {import('./index.js').StepContext} StepContext */
/** @typedef {import('../config/load.js').Configuration} Configuration */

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
  const keys = keysOf(ctx);
  const dirs = (/** @type {string[]} */ paths) => [...new Set(paths.map((path) => resolve(ctx.backlogDir, path)))];
  const deny = keys('deny');
  return {
    allow: keys('allow').filter((pattern) => !deny.includes(pattern)),
    deny,
    read: dirs(keys('read')),
    write: dirs([...keys('write'), ...ctx.repos.map((repo) => repo.worktree_path), ctx.backlogDir]),
  };
}

/**
 * The keys of each set of `config/permissions.yaml`, after the operator's
 * layer: `keysOf(ctx)('allow')`.
 * @param {{ config: Configuration }} ctx
 */
function keysOf(ctx) {
  const file = /** @type {Partial<Record<'allow'|'deny'|'read'|'write', Record<string, true>>>} */ (
    ctx.config.file(PERMISSIONS) ?? {}
  );
  return (/** @type {'allow'|'deny'|'read'|'write'} */ key) => Object.keys(file[key] ?? {});
}

/**
 * The tool patterns of the `allow` and `deny` sets of `config/permissions.yaml`,
 * after the operator's layer: the patterns that `bl allow` does not suggest
 * again (F-157 D4).
 * @param {{ config: Configuration }} ctx
 * @returns {Set<string>}
 */
export function grantedPatterns(ctx) {
  const keys = keysOf(ctx);
  return new Set([...keys('allow'), ...keys('deny')]);
}

/**
 * The two-word commands that are one capability each, so a denial of
 * `git push origin` suggests `git push:*` and not `git:*` (carried from
 * `src/allowed-tools.js`).
 */
export const TWO_WORD_GENERIC = Object.freeze([
  'docker compose',
  'docker logs',
  'docker exec',
  'git push',
  'git remote',
]);

/**
 * The two-word commands of `ctx` (F-157 D4): `TWO_WORD_GENERIC`, and the
 * `<a> <b>` of each pattern `<a> <b>:*` of the `allow` and `deny` sets, with
 * one space between the words, as `Adapter.suggest` joins them.
 * @param {{ config: Configuration }} ctx
 * @returns {Set<string>}
 */
export function twoWordGroups(ctx) {
  const found = [...grantedPatterns(ctx)].flatMap((pattern) => {
    const words = pattern.match(/^\s*(\S+)\s+(\S+)\s*:\*$/);
    return words === null ? [] : `${words[1]} ${words[2]}`;
  });
  return new Set([...TWO_WORD_GENERIC, ...found]);
}

/**
 * The pattern that would allow the denial `line` of the denial log: the
 * suggestion of the adapter of its profile (`Adapter.suggest`).
 * @param {{ config: Configuration }} ctx
 * @param {{ profile?: unknown, tool?: unknown, input?: unknown }} line
 * @param {ReadonlySet<string>} groups  the two-word commands (`twoWordGroups`)
 * @returns {string}
 * @throws {Error} when `config/agents.yaml` does not define the profile, its adapter suggests
 *   nothing, or the line holds no tool call that a pattern can allow
 */
export function suggestedPattern(ctx, line, groups) {
  const name = String(line.profile);
  const profile = profileOf(ctx.config, name);
  if (profile === undefined) throw new Error(`the profile '${name}' is not in config/agents.yaml`);
  const { suggest } = adapterOf(profile);
  if (suggest === undefined) throw new Error(`the ${profile.adapter} adapter suggests no pattern`);
  const pattern = suggest({ tool: line.tool, input: line.input }, groups);
  if (pattern === null) throw new Error('the line holds no tool call that a pattern can allow');
  return pattern;
}

export { patternFault } from '../adapters/patterns.js';
