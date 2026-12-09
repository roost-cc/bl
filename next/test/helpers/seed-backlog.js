/**
 * seed-backlog.js — a fresh backlog of a seed pattern (F-194, Design, "Shared behaviour"): the
 * one maker of a seed backlog for tests. The real `next/bin/bl-init <pattern>` copies the pattern
 * into a temp directory, which becomes a git repo with one commit.
 */

import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { fakeAgentPath } from './fake-agent.js';
import { git, initRepo } from './git.js';
import { spawnToFiles } from './spawn-files.js';
import { mkTempDir } from './tempdir.js';
import { blNextEnv } from './utop-backlog.js';

/** A program of `next/bin/`. */
const bin = (/** @type {string} */ name) => fileURLToPath(new URL(`../../bin/${name}`, import.meta.url));

/**
 * A fresh backlog of the seed pattern `pattern`: `bl-init <pattern>` into `<home>/backlog`, then
 * `git init` and one commit. `run(prog, argv)` runs a program of `next/bin/` in the backlog, with
 * `blNextEnv` and `PATH`: a fake `claude` and `codex` first, after the directories of `path`.
 * @param {string} pattern  a pattern name of `next/seed/seeds.yaml`
 * @param {{ path?: string[] }} [opts]  `path`: directories to put first on the `PATH`
 */
export async function seedBacklog(pattern, { path = [] } = {}) {
  const home = mkTempDir(`bl-seed-${pattern}-`);
  const backlogDir = join(home, 'backlog');
  mkdirSync(backlogDir);
  initRepo(backlogDir);
  const PATH = [...path, fakeAgentPath('claude', 'codex')].join(delimiter);
  const env = blNextEnv(home, { PATH, GIT_CEILING_DIRECTORIES: home });
  const run = (/** @type {string} */ prog, /** @type {string[]} */ argv = []) =>
    spawnToFiles(process.execPath, [bin(prog), ...argv], { cwd: backlogDir, env }).closed;
  const init = await run('bl-init', [pattern, backlogDir]);
  assert.equal(init.status, 0, init.stderr);
  git(backlogDir, 'add', '.');
  git(backlogDir, 'commit', '-q', '-m', `bl-init ${pattern}`);
  /** The text of a file of the backlog, parsed as YAML. */
  const yaml = (/** @type {string} */ file) => parseYaml(readFileSync(join(backlogDir, file), 'utf8'));
  return {
    home,
    backlogDir,
    run,
    yaml,
    copied: init.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).path),
  };
}
