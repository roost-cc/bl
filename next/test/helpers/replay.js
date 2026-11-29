/**
 * replay.js — the environment of a test that runs the `replay` program (F-141 Decision A3).
 *
 * bl's `package.json` names `replay` as a dev dependency, pinned to a commit
 * of `roost-cc/replay`, so `npm ci` installs it in `node_modules/.bin`. The
 * adapter finds the program on the `PATH` (D-497), so a test puts that
 * directory first on the `PATH` of the children it starts. Every checkout
 * then tests against the same `replay`.
 */

import { chmodSync, existsSync, readFileSync, writeFileSync } from 'fs';
import { delimiter, join } from 'path';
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
  writeFileSync(path, [...head, 'entries:', ...lines, ''].join('\n'));
  return path;
}

/**
 * The variables of `replayEnv(script)`, with a `replay` first on the `PATH`
 * that stands for an agent which takes a new prompt when a finished session
 * resumes, as the step-gate check of a wait box's session needs (D-416, F-156
 * D4). `replay --resume <id>` of a session that has its result gives that
 * result again and reads no prompt (the `replay` README, "Sessions and
 * resume"). So this `replay` runs each `--resume <id>` as a new session,
 * `--session-id <id>.<n>` with the prompt on stdin, which matches the next
 * entry of the script; it passes every other call through. `calls()` gives
 * the arguments of each session call, in order (`capacity` calls are left out).
 * @param {string} script  the path of the replay script
 * @returns {{ env: ReturnType<typeof replayEnv>, calls: () => string[][] }}
 */
export function repromptingReplay(script) {
  const env = replayEnv(script);
  const dir = mkTempDir('bl-replay-reprompt-');
  const log = join(dir, 'calls');
  const program = join(dir, PROGRAM);
  const body = [
    `#!${process.execPath}`,
    "const { appendFileSync, existsSync, readFileSync } = require('fs');",
    "const { spawnSync } = require('child_process');",
    `const log = ${JSON.stringify(log)};`,
    'const args = process.argv.slice(2);',
    "if (args[0] !== 'capacity') {",
    "  const n = existsSync(log) ? readFileSync(log, 'utf8').split('\\n').length : 1;",
    "  appendFileSync(log, JSON.stringify(args) + '\\n');",
    "  const at = args.indexOf('--resume');",
    "  if (at !== -1) args.splice(at, 2, '--session-id', `${args[at + 1]}.${n}`);",
    '}',
    `const ran = spawnSync(${JSON.stringify(join(REPLAY_BIN, PROGRAM))}, args, { stdio: 'inherit' });`,
    'process.exitCode = ran.status ?? 1;',
  ].join('\n');
  writeFileSync(program, `${body}\n`);
  chmodSync(program, 0o755);
  const calls = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  return { env: { ...env, PATH: `${dir}${delimiter}${env.PATH}` }, calls };
}

/**
 * `PATH` without each directory that holds a `replay`, so the adapter finds
 * no program (D-479). `npm run` puts `node_modules/.bin` on the `PATH` of the
 * tests, so the test's own `PATH` may hold one.
 * @returns {{ PATH: string }}
 */
export function noReplayPath() {
  const dirs = (process.env.PATH ?? '').split(delimiter).filter((dir) => !existsSync(join(dir, PROGRAM)));
  return { PATH: dirs.join(delimiter) };
}
