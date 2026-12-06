/**
 * shell-paths.js — directory names that a shell would change in an unquoted
 * word, and a run of a command that a step's message suggests. A test makes a
 * path with each name, takes the command from the step's crash, and runs it
 * through `sh`: it must act on that one path (F-183).
 */

import { spawnSync } from 'child_process';

/** Valid directory names: plain, and with a space, a quote, a `$`, a `;`, a glob and a backtick. */
export const SHELL_PATH_NAMES = Object.freeze(['plain', 'with space', "it's", 'a$HOME', 'a;b', 'star*', 'back`tick`']);

/**
 * Run the shell command `command` in `cwd` through `sh -c`, which must succeed.
 * @param {string} command
 * @param {string} cwd
 */
export function runSuggested(command, cwd) {
  const r = spawnSync('sh', ['-c', command], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.status !== 0) throw new Error(`sh -c ${command}: exit ${r.status}: ${r.stderr}`);
}
