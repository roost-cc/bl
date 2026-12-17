/**
 * The seed pattern `utop` (F-194, Design, "The pattern `utop`"; Decision A1): its three own files
 * on the base `roost`. The real `next/bin/bl-init utop` gives a backlog that `bl-validate` passes,
 * every `agents` list starts with `replay`, and the drift test states `utop`'s three differences
 * from `roost` as code, so a change to `roost` that `utop` does not follow fails here.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { backlogPath } from '../commands/seed-files.js';
import { buildFlowSet, shopSteps, STEPS } from '../engine/flow-set.js';
import { load } from './helpers/config-fixture.js';
import { commitFile, initRepo } from './helpers/git.js';
import { REPLAY_BIN } from './helpers/replay.js';
import { seedBacklog } from './helpers/seed-backlog.js';
import { utopText } from './helpers/utop-pattern.js';

/** The directory of a bundled seed pattern. */
const patternDir = (/** @type {string} */ name) => fileURLToPath(new URL(`../seed/${name}/`, import.meta.url));

/** The `files` of a bundled pattern's `seed.yaml`. */
const seedFiles = (/** @type {string} */ name) =>
  /** @type {string[]} */ (parseYaml(readFileSync(join(patternDir(name), 'seed.yaml'), 'utf8')).files);

/** A file of a bundled pattern, parsed as YAML. */
const patternYaml = (/** @type {string} */ name, /** @type {string} */ path) =>
  parseYaml(readFileSync(join(patternDir(name), path), 'utf8'));

/** A fresh `utop` backlog, with `replay` from `REPLAY_BIN` first on the `PATH`. */
const utopBacklog = () => seedBacklog('utop', { path: [REPLAY_BIN] });

test("bl-init utop copies roost's files with utop's three in their place, one sorted record per file", async () => {
  const { copied, backlogDir } = await utopBacklog();
  assert.deepEqual(seedFiles('utop').sort(), ['backlog.yaml', 'config/agents.yaml', 'config/flows/defined-steps.yaml']);
  const own = new Set(seedFiles('utop'));
  const all = [...new Set([...seedFiles('roost'), ...own])].sort();
  assert.deepEqual(copied, all.map(backlogPath).sort());
  assert.equal(existsSync(join(backlogDir, 'seed.yaml')), false);
  for (const path of all) {
    const from = own.has(path) ? 'utop' : 'roost';
    assert.equal(
      readFileSync(join(backlogDir, backlogPath(path)), 'utf8'),
      readFileSync(join(patternDir(from), path), 'utf8'),
      `${path} is ${from}'s`,
    );
  }
});

test('bl-validate finds nothing on a fresh utop backlog with a utop repo beside it', async () => {
  const { home, run } = await utopBacklog();
  const repo = join(home, 'utop');
  mkdirSync(repo);
  initRepo(repo);
  commitFile(repo, 'README.md', 'uTop\n', 'init');
  const { status, stdout, stderr } = await run('bl-validate');
  assert.equal(stdout, '');
  assert.equal(stderr, '');
  assert.equal(status, 0);
});

test('every agents list of the utop flow set starts with replay', async () => {
  const { home, backlogDir } = await utopBacklog();
  const config = load({ home, backlogDir, operatorDir: join(home, '.config', 'bl') });
  const flowSet = buildFlowSet(config, { ...STEPS, ...shopSteps(config) }, backlogDir);
  let lists = 0;
  for (const flow of Object.values(flowSet.flows))
    for (const [name, node] of Object.entries(flow.nodes)) {
      const agents = node.with?.agents;
      if (agents === undefined) continue;
      lists += 1;
      assert.equal(agents[0], 'replay', name);
    }
  assert.ok(lists > 0);
});

/**
 * `utop`'s three differences from `roost` (Design, "The pattern `utop`"): each takes `utop`'s
 * parsed file and gives it without the difference, which must equal `roost`'s parsed file.
 * @type {Record<string, (parsed: any) => any>}
 */
const DIFFERENCES = {
  // The repo entry `utop` in `repos`, which roost leaves empty.
  'backlog.yaml': ({ repos, ...rest }) => {
    assert.deepEqual(Object.keys(repos), ['utop']);
    return { ...rest, repos: {} };
  },
  // The profile `replay`.
  'config/agents.yaml': ({ replay, ...rest }) => {
    assert.deepEqual(replay, { adapter: 'replay' });
    return rest;
  },
  // `replay` first in each agents list.
  'config/flows/defined-steps.yaml': (parsed) => {
    for (const step of Object.values(parsed.defined_steps)) {
      const agents = /** @type {any} */ (step).with?.agents;
      if (agents !== undefined) {
        assert.equal(agents[0], 'replay');
        agents.shift();
      }
    }
    return parsed;
  },
};

test("utop's own files are roost's apart from their stated difference (the drift test)", () => {
  assert.deepEqual(Object.keys(DIFFERENCES).sort(), seedFiles('utop').sort());
  for (const [path, without] of Object.entries(DIFFERENCES))
    assert.deepEqual(without(parseYaml(utopText(path))), patternYaml('roost', path), path);
});
