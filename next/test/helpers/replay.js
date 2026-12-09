/**
 * replay.js — the environment of a test that runs the `replay` program (F-141 Decision A3).
 *
 * bl's `package.json` names `replay` as a dev dependency, pinned to a commit
 * of `roost-cc/replay`, so `npm ci` installs it in `node_modules/.bin`. The
 * adapter finds the program on the `PATH` (D-497), so a test puts that
 * directory first on the `PATH` of the children it starts. Every checkout
 * then tests against the same `replay`.
 */

import { existsSync, readdirSync, realpathSync, writeFileSync } from 'fs';
import { delimiter, join } from 'path';
import { scriptState } from 'replay/src/state.js';
import { mkTempDir } from './tempdir.js';

/** The directory that `npm ci` installs `replay` in. */
export const REPLAY_BIN = join(import.meta.dirname, '..', '..', '..', 'node_modules', '.bin');

/** The program's name, which the adapter finds on the `PATH`. */
const PROGRAM = 'replay';

/**
 * The variables of a test's `replay` children: `PATH` with `REPLAY_BIN`
 * first, `REPLAY_STATE` a new temporary directory, so the test starts with
 * no used entries and no sessions, and `REPLAY_SCRIPT` the script `script`.
 * Give them to `withEnv`, or spread them over a child's `env`.
 * @param {string} script  the path of the replay script
 * @returns {{ PATH: string, REPLAY_STATE: string, REPLAY_SCRIPT: string }}
 */
export function replayEnv(script) {
  return {
    PATH: `${REPLAY_BIN}${delimiter}${process.env.PATH ?? ''}`,
    REPLAY_STATE: mkTempDir('bl-replay-state-'),
    REPLAY_SCRIPT: script,
  };
}

/**
 * A replay script in a new temporary directory, with the lines `head` first and one entry per
 * `[match, turns]` of `entries`, each turn as YAML flow text; give its path.
 * @param {Array<[string, string[]]>} entries
 * @param {string[]} [head]
 * @returns {string}
 */
export function scriptOf(entries, head = []) {
  const path = join(mkTempDir('bl-replay-script-'), 'script.yaml');
  const lines = entries.flatMap(([match, turns]) => [
    `  - match: '${match}'`,
    '    turns:',
    ...turns.map((turn) => `      - ${turn}`),
  ]);
  writeFileSync(path, [...head, lines.length === 0 ? 'entries: []' : 'entries:', ...lines, ''].join('\n'));
  return path;
}

/**
 * The session records that `replay` keeps for the script of `env`, by session
 * id: the files `sessions/<id>.json` in the script's state directory (the
 * `replay` README, "State" and "Sessions and resume"). `scriptState`, the one
 * module of `replay` that owns that directory, gives its path and reads each
 * record.
 * @param {{ REPLAY_STATE: string, REPLAY_SCRIPT: string }} env  the variables of `replayEnv`
 * @returns {Record<string, import('replay/src/state.js').SessionRecord | null>}
 */
export function replaySessions(env) {
  const state = scriptState(realpathSync(env.REPLAY_SCRIPT), env);
  const dir = join(state.dir, 'sessions');
  const ids = existsSync(dir)
    ? readdirSync(dir)
        .filter((name) => name.endsWith('.json'))
        .map((name) => name.slice(0, -'.json'.length))
    : [];
  return Object.fromEntries(ids.map((id) => [id, state.readSession(id)]));
}

/**
 * The test's own `PATH` without each directory that holds one of `programs`.
 * @param {...string} programs
 * @returns {string}
 */
export const pathWithout = (...programs) =>
  (process.env.PATH ?? '')
    .split(delimiter)
    .filter((dir) => !programs.some((name) => existsSync(join(dir, name))))
    .join(delimiter);

/**
 * `PATH` without each directory that holds a `replay`, so the adapter finds
 * no program (D-479). `npm run` puts `node_modules/.bin` on the `PATH` of the
 * tests, so the test's own `PATH` may hold one.
 * @returns {{ PATH: string }}
 */
export function noReplayPath() {
  return { PATH: pathWithout(PROGRAM) };
}
