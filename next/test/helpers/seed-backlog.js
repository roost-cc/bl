/**
 * seed-backlog.js — a fresh backlog of a seed pattern: the
 * one maker of a seed backlog for tests. The real `next/bin/bl-init <pattern>` copies the pattern
 * into a temp directory, which becomes a git repo with one commit. `utopRun` adds to a `utop`
 * backlog what an operator's machine gives a run, and
 * `fakeForge` is the one fake forge of the tests that open a change. `beforeRetired` makes an item
 * of a retired type, as a backlog holds one from before the type was retired.
 */

import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { fakeAgent } from './fake-agent.js';
import { commitFile, git, initRepo, withOrigin } from './git.js';
import { underPty } from './pty.js';
import { pathWithout, REPLAY_BIN } from './replay.js';
import { spawnToFiles } from './spawn-files.js';
import { mkTempDir } from './tempdir.js';
import { blNextEnv } from './utop-backlog.js';

/** A program of `next/bin/`. */
const bin = (/** @type {string} */ name) => fileURLToPath(new URL(`../../bin/${name}`, import.meta.url));

/** The agent programs of the seed's profiles: no test runs a real one. */
const AGENT_PROGRAMS = Object.freeze(['claude', 'codex']);

/**
 * The backlog in `<home>/backlog`, with `run`, `pty`, `env` and `yaml` as `seedBacklog` gives them.
 * @param {string} home
 * @param {{ path?: string[], agents?: readonly string[], env?: Record<string, string> }} [opts]
 *   as `seedBacklog` takes them
 */
function backlogAt(home, { path = [], agents = AGENT_PROGRAMS, env: extra = {} } = {}) {
  const backlogDir = join(home, 'backlog');
  const PATH = [...path, ...agents.map((name) => fakeAgent(name).dir), pathWithout(...AGENT_PROGRAMS)].join(delimiter);
  const env = blNextEnv(home, { ...extra, PATH, GIT_CEILING_DIRECTORIES: home });
  const run = (
    /** @type {string} */ prog,
    /** @type {string[]} */ argv = [],
    /** @type {import('node:child_process').SpawnOptions} */ opts = {},
  ) => spawnToFiles(process.execPath, [bin(prog), ...argv], { cwd: backlogDir, env, ...opts }).closed;
  /** `prog argv` in the backlog under a pseudo-terminal (`underPty`): an interactive session needs one. */
  const pty = (/** @type {string} */ prog, /** @type {string[]} */ argv = []) =>
    underPty([bin(prog), ...argv], { cwd: backlogDir, env });
  /** The text of a file of the backlog, parsed as YAML. */
  const yaml = (/** @type {string} */ file) => parseYaml(readFileSync(join(backlogDir, file), 'utf8'));
  return { home, backlogDir, env, run, pty, yaml };
}

/**
 * A fresh backlog of the seed pattern `pattern`: `bl-init <pattern>` into `<home>/backlog`, then
 * `git init` and one commit. `run(prog, argv, opts)` runs a program of `next/bin/` in the backlog,
 * with `blNextEnv`, the variables `env`, and `PATH`: the directories of `path` first, then a fake
 * agent of each name of `agents`, then the test's own `PATH` without a real `claude` or `codex`.
 * `opts` are spawn options, which win over those. `pty(prog, argv)` runs the program the same way
 * under a pseudo-terminal.
 * @param {string} pattern  a pattern name of `next/seed/seeds.yaml`
 * @param {{ path?: string[], agents?: readonly string[], env?: Record<string, string> }} [opts]
 *   `path`: directories to put first on the `PATH`; `agents`: the fake agents, `claude` and
 *   `codex` by default
 */
export async function seedBacklog(pattern, opts = {}) {
  const home = mkTempDir(`bl-seed-${pattern}-`);
  const seeded = backlogAt(home, opts);
  mkdirSync(seeded.backlogDir);
  initRepo(seeded.backlogDir);
  const init = await seeded.run('bl-init', [pattern, seeded.backlogDir]);
  assert.equal(init.status, 0, init.stderr);
  git(seeded.backlogDir, 'add', '.');
  git(seeded.backlogDir, 'commit', '-q', '-m', `bl-init ${pattern}`);
  return {
    ...seeded,
    copied: init.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).path),
  };
}

/**
 * Each pattern's backlog that `seedCopy` copies, built once in the process.
 * @type {Map<string, ReturnType<typeof seedBacklog>>}
 */
const seeds = new Map();

/**
 * A copy of its own of the backlog of the seed pattern `pattern`, as `seedBacklog` with no options
 * gives it. The process builds the seed backlog once, and each call copies its home.
 * @param {string} pattern
 */
export async function seedCopy(pattern) {
  if (!seeds.has(pattern)) seeds.set(pattern, seedBacklog(pattern));
  return copySeeded(await /** @type {ReturnType<typeof seedBacklog>} */ (seeds.get(pattern)));
}

/**
 * A copy of its own of the backlog `seeded`, which `seedBacklog` with no options gave, with the
 * items and commits that a test added to it since.
 * @param {{ home: string, copied: string[] }} seeded
 */
export function copySeeded({ home: built, copied }) {
  const home = mkTempDir('bl-seed-copy-');
  cpSync(built, home, { recursive: true, verbatimSymlinks: true });
  return { ...backlogAt(home), copied: [...copied] };
}

/** The change that the fake forge opens. */
export const FORGE_CHANGE = Object.freeze({ number: 3, url: 'https://forge/3' });

/**
 * The fake forge: the four commands of `repo.change`. `change.open`
 * writes `FORGE_CHANGE` to `<dir>/change.json`, and `change.find` lists what that file holds, or
 * no change before it exists.
 * Its `change.body_limit` is the seeds' 32768 characters.
 * @param {string} dir
 * @returns {Record<string, string|number>}
 */
export function fakeForge(dir) {
  const file = join(dir, 'change.json');
  return {
    'change.open': `printf '%s' '${JSON.stringify([FORGE_CHANGE])}' > ${file}`,
    'change.find': `cat ${file} 2>/dev/null || echo []`,
    'change.describe': 'true',
    'change.close': 'true',
    'change.body_limit': 32768,
  };
}

/** The directory of the end-to-end tests' replay scripts. */
const FLOWS = fileURLToPath(new URL('../flows/', import.meta.url));

/**
 * A fresh `utop` backlog with what an operator's machine gives a run, for the replay script
 * `script` of `next/test/flows/`:
 *
 * 1. a repo `<home>/utop` with one commit and a bare `origin`, where the pattern's `path: ../utop`
 *    finds it;
 * 2. the operator's `<home>/.config/bl/config.yaml`: `repos.utop`'s `repo.test` scopes check
 *    that the worktree holds the file `utop.txt`, `repo.change` is `fakeForge(home)`, and each
 *    channel `notify.<channel>` appends `<channel> <item> <message>` to `<home>/notify.log`;
 * 3. the operator's `<home>/.config/bl/agents.yaml`: the profiles `claude` and `codex` run the
 *    `replay` adapter. This machine has neither program, and the start check refuses a profile
 *    whose program is not on the `PATH`, so a test with no `claude` and no `codex`
 *    needs it. No session reaches them: `replay` is first in every list;
 * 4. `PATH`: `REPLAY_BIN`, then a directory whose `bl` is a link to `next/bin/bl-next`, then the
 *    test's own `PATH` without `claude` or `codex`; `REPLAY_STATE` is new, and `REPLAY_SCRIPT`
 *    names `script`.
 *
 * `bl(...argv)` runs `bl-next` in the backlog and gives its result; `blNoTerminal(...argv)` does the
 * same with no terminal for certain; `blPty(...argv)` runs it under a pseudo-terminal, as
 * `underPty` gives it; `notices()` gives the lines of `notify.log`.
 * @param {string} script  a file name under `next/test/flows/`
 */
export async function utopRun(script) {
  const links = mkTempDir('bl-link-');
  symlinkSync(bin('bl-next'), join(links, 'bl'));
  const replay = { REPLAY_STATE: mkTempDir('bl-replay-state-'), REPLAY_SCRIPT: join(FLOWS, script) };
  const seeded = await seedBacklog('utop', { path: [REPLAY_BIN, links], agents: [], env: replay });
  const { home } = seeded;

  const repo = join(home, 'utop');
  mkdirSync(repo);
  initRepo(repo);
  commitFile(repo, 'README.md', 'uTop\n', 'init');
  const { origin } = withOrigin(repo);
  git(repo, 'remote', 'set-head', 'origin', 'main');

  const operatorDir = join(home, '.config', 'bl');
  mkdirSync(operatorDir, { recursive: true });
  const log = join(home, 'notify.log');
  const notify = (/** @type {string} */ channel) => `echo ${channel} {{item_id}} {{message}} >> ${log}`;
  const check = 'test -e utop.txt';
  const config = {
    repos: {
      utop: {
        plugin_registry: { stages: { 'repo.test': { test: { unit: check, integration: check, merge: check } } } },
      },
    },
    plugin_registry: {
      stages: {
        'notify.terminal': notify('terminal'),
        'notify.desktop': notify('desktop'),
        'repo.change': fakeForge(home),
      },
    },
  };
  writeFileSync(join(operatorDir, 'config.yaml'), stringifyYaml(config));
  writeFileSync(join(operatorDir, 'agents.yaml'), 'claude: { adapter: replay }\ncodex: { adapter: replay }\n');

  /** Runs `bl-next <argv>` in the backlog. */
  const bl = (/** @type {string[]} */ ...argv) => seeded.run('bl-next', argv);
  /** Runs `bl-next <argv>` in the backlog under a pseudo-terminal, where an interactive box can run. */
  const blPty = (/** @type {string[]} */ ...argv) => seeded.pty('bl-next', argv);
  /**
   * Runs `bl-next <argv>` in the backlog with no terminal for certain: a detached child leads a new
   * session with no controlling terminal, so it cannot open `/dev/tty` also when the tests run on
   * one.
   */
  const blNoTerminal = (/** @type {string[]} */ ...argv) => seeded.run('bl-next', argv, { detached: true });
  /** The lines of `notify.log`, none before a channel writes it. */
  const notices = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []);
  return { ...seeded, repo, origin, bl, blPty, blNoTerminal, notices };
}

/**
 * Run `make` while the type `type` of the backlog at `backlogDir` is not retired: take
 * `retired: true` out of its item definition, run `make`, then put the definition back as it was.
 * For a test that needs an item of a retired type, as a backlog holds one from the time before
 * the type was retired. A definition that is not retired stays as it is.
 * @template T
 * @param {string} backlogDir
 * @param {string} type
 * @param {() => Promise<T>} make
 * @returns {Promise<T>}
 */
export async function beforeRetired(backlogDir, type, make) {
  const path = join(backlogDir, 'config', 'items', `${type}.yaml`);
  const text = readFileSync(path, 'utf8');
  // The values are read as the loader reads them, with each alias resolved, so any spelling of a
  // true value counts, and a value that shares an anchor with the key keeps its value.
  const { retired, ...active } = parseYaml(text) ?? {};
  if (retired !== true) return await make();
  writeFileSync(path, stringifyYaml(active));
  try {
    return await make();
  } finally {
    writeFileSync(path, text);
  }
}
