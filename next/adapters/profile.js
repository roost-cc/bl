/**
 * profile.js — the one rule by which a profile changes an agent's command
 * line (agents.md, "Agent profiles", D-498; F-141 D3).
 *
 * A profile's `args` come after `bl`'s own arguments, and its `env` goes over
 * `bl`'s environment and the adapter's own variables (F-154 D4). So a profile
 * adds to what `bl` passes and cannot remove it. The two variables that name
 * the session, `BL_ITEM` and `BL_BOX`, go over the profile's `env` in turn
 * (`sessionEnv` of `launch.js`, S-2134). Every adapter builds its
 * command line through `profileCommand`, and adds the profile's `model` in its
 * own CLI's form.
 */

import { homedir } from 'os';

/** @typedef {import('./index.js').Profile} Profile */

/**
 * The home directory of an agent command's environment `env`: its `HOME`
 * when it is set and not blank, else `bl`'s own home directory. A path that
 * a CLI finds under `~` (its config directory) comes from it, so a profile's
 * `HOME` moves that path as it moves the CLI's.
 * @param {NodeJS.ProcessEnv} env
 */
export const homeOf = (env) => (env.HOME?.trim() ? env.HOME : homedir());

/**
 * The arguments and environment of an agent command: `base`, `bl`'s own
 * arguments, then the profile's `args`; `process.env`, then the adapter's
 * `env` over it, then the profile's `env` over both. A variable that the
 * adapter's `env` gives as `undefined` is removed, so the child does not
 * inherit it from `process.env`.
 * @param {readonly string[]} base
 * @param {Pick<Profile, 'args'|'env'>} profile
 * @param {Record<string, string|undefined>} [env]  the adapter's own variables
 * @returns {{ args: string[], env: NodeJS.ProcessEnv }}
 */
export function profileCommand(base, profile, env = {}) {
  const merged = { ...process.env, ...env, ...profile.env };
  for (const key of Object.keys(merged)) if (merged[key] === undefined) delete merged[key];
  return { args: [...base, ...(profile.args ?? [])], env: merged };
}
