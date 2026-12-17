/**
 * The `local` adapter of `next/adapters/local.js` (F-154 D5), against a fake
 * `claude` on the `PATH` (`fake-agent.js`) and a local `/health` server.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'http';
import { mkdirSync, readdirSync } from 'fs';
import { delimiter, join } from 'path';
import { withEnv } from '../test/helpers/env.js';
import { fakeAgent, fakeAgentPath } from '../test/helpers/fake-agent.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { assertToolApproval } from '../test/helpers/tool-approval.js';
import { GUARD_SETTINGS, claudeArgs } from './claude.js';
import { ADAPTERS } from './index.js';
import { healthUrl, local, localCapacity, probeLocalServer } from './local.js';

const SERVER = { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8090', ANTHROPIC_AUTH_TOKEN: 'local' };

/**
 * A local HTTP server that answers every request with `status`.
 * @param {number} status
 * @returns {Promise<{ url: string, close: () => Promise<void> }>}
 */
async function healthServer(status) {
  const server = createServer((_req, res) => {
    res.writeHead(status);
    res.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const { port } = /** @type {import('net').AddressInfo} */ (server.address());
  return {
    url: `http://127.0.0.1:${port}`,
    close: async () => await new Promise((resolve) => server.close(() => resolve(undefined))),
  };
}

/** A URL on a port that nothing listens on: a server's, closed. */
async function closedUrl() {
  const server = await healthServer(200);
  await server.close();
  return server.url;
}

test('ADAPTERS holds local', () => {
  assert.equal(ADAPTERS.local, local);
});

test('faults: one each for a missing model, server URL and token, and claude not on the PATH', () => {
  const path = fakeAgentPath('claude');
  assert.deepEqual(local.faults({ adapter: 'local', model: 'qwen', env: { ...SERVER, PATH: path } }), []);
  assert.deepEqual(local.faults({ adapter: 'local', env: { PATH: path } }), [
    "a local profile needs a model: the server's alias (llama-server --alias)",
    'a local profile needs ANTHROPIC_BASE_URL in its env',
    'a local profile needs ANTHROPIC_AUTH_TOKEN in its env',
  ]);
  const empty = mkTempDir('bl-empty-path-');
  assert.deepEqual(local.faults({ adapter: 'local', model: 'qwen', env: { ...SERVER, PATH: empty } }), [
    'claude is not on the PATH',
  ]);
});

test("a session gets claude's command line and denials, with the adapter's env under the profile's", async () => {
  const dir = mkTempDir('bl-local-');
  const cwd = join(dir, 'wt');
  mkdirSync(cwd);
  const resultPath = join(dir, 'result.json');
  const fake = fakeAgent('claude', {
    stdout: JSON.stringify({
      type: 'result',
      permission_denials: [{ tool_name: 'Edit', tool_input: { file_path: '/x' } }],
    }),
    writeResult: { path: resultPath, value: { outcome: 'success' } },
  });
  /** @type {(string|null)[]} */
  const ids = [];
  const run = {
    profile: {
      adapter: /** @type {const} */ ('local'),
      model: 'qwen',
      env: { ...SERVER, PATH: `${fake.dir}${delimiter}${process.env.PATH}` },
    },
    prompt: 'implement S-1',
    mode: /** @type {const} */ ('headless'),
    schemaPath: join(dir, 'schema.json'),
    resultPath,
    cwd,
    backlogDir: dir,
    effort: 'low',
    dirs: { read: [], write: [cwd, dir] },
    permissions: { allow: ['fs:read'], deny: [] },
    session: /** @type {string|null} */ (null),
    unit: 'T-local',
    onSession: async (/** @type {string|null} */ id) => {
      ids.push(id);
    },
  };
  const ended = await local.start(run);
  assert.equal(ended.error, null);
  assert.deepEqual(ended.result, { outcome: 'success' });
  assert.deepEqual(ended.denials, [{ tool: 'Edit', input: { file_path: '/x' } }], "claude's denials");
  const [call] = fake.calls();
  const { args, tail } = claudeArgs(run, { id: String(ids[0]) });
  assert.deepEqual(call.argv, [...args, ...tail]);
  assert.equal(call.env.ANTHROPIC_API_KEY, '');
  assert.equal(call.env.ANTHROPIC_SMALL_FAST_MODEL, 'qwen');
  assert.equal(call.env.ANTHROPIC_BASE_URL, SERVER.ANTHROPIC_BASE_URL);
  assert.equal(call.env.BL_BACKLOG_DIR, dir);

  const env = { ...run.profile.env, ANTHROPIC_API_KEY: 'k' };
  const own = { ...run, session: 'kept', profile: { ...run.profile, env } };
  assert.equal((await local.resume(own)).error, null);
  const resumed = fake.calls()[1];
  assert.deepEqual(resumed.argv.slice(3, 5), ['--resume', 'kept']);
  assert.equal(resumed.env.ANTHROPIC_API_KEY, 'k', "the profile's env wins");
});

// F-154 D7 and Decision A5: a headless local session runs the Bash guard from --settings, an
// interactive one runs none, and nothing is written under ~/.claude/.
test('a headless session passes the guard hook in --settings; an interactive one passes none', async () => {
  const dir = mkTempDir('bl-local-guard-');
  const home = join(dir, 'home');
  mkdirSync(home);
  const resultPath = join(dir, 'result.json');
  const fake = fakeAgent('claude', { writeResult: { path: resultPath, value: { outcome: 'success' } } });
  const run = {
    profile: {
      adapter: /** @type {const} */ ('local'),
      model: 'qwen',
      env: { ...SERVER, HOME: home, PATH: `${fake.dir}${delimiter}${process.env.PATH}` },
    },
    prompt: 'implement S-1',
    mode: /** @type {'headless'|'interactive'} */ ('headless'),
    schemaPath: join(dir, 'schema.json'),
    resultPath,
    cwd: dir,
    backlogDir: dir,
    effort: null,
    dirs: { read: [], write: [dir] },
    permissions: { allow: [], deny: [] },
    session: /** @type {string|null} */ (null),
    unit: 'T-local',
    onSession: async () => {},
  };
  assert.equal((await withEnv({ HOME: home }, async () => await local.start(run))).error, null);
  const { argv } = fake.calls()[0];
  assert.deepEqual(argv.slice(argv.indexOf('--settings'), argv.indexOf('--settings') + 2), [
    '--settings',
    GUARD_SETTINGS,
  ]);
  assert.ok(!claudeArgs({ ...run, mode: 'interactive' }, { id: 'id-1' }).args.includes('--settings'));
  assert.deepEqual(readdirSync(home), [], 'nothing is written under HOME');
});

/**
 * A local run of the profile model `qwen` with a terminal and no schema or result path: the fake
 * claude `fake` on PATH, and `dir` as HOME, cwd and write directory. `profile` adds to the
 * profile, and `run` replaces the run's other fields.
 * @param {string} dir
 * @param {{ dir: string }} fake
 * @param {{ profile?: object } & Record<string, unknown>} [over]
 */
function noPathsRun(dir, fake, { profile = {}, ...run } = {}) {
  return {
    profile: {
      adapter: /** @type {const} */ ('local'),
      model: 'qwen',
      ...profile,
      env: { ...SERVER, HOME: dir, PATH: `${fake.dir}${delimiter}${process.env.PATH}` },
    },
    prompt: 'implement S-1',
    mode: /** @type {'headless'|'interactive'} */ ('interactive'),
    tty: '/dev/null',
    schemaPath: null,
    resultPath: null,
    cwd: dir,
    backlogDir: dir,
    effort: null,
    dirs: { read: [], write: [dir] },
    permissions: { allow: [], deny: [] },
    session: /** @type {string|null} */ (null),
    unit: 'T-local',
    onSession: async (/** @type {string|null} */ _id) => {},
    ...run,
  };
}

// S-2111: a started or resumed local session passes the profile's tool approval on to claude.
test("a session's --permission-mode: acceptEdits when headless; when interactive, the profile's tool approval, or none", async () => {
  const dir = mkTempDir('bl-local-approval-');
  const fake = fakeAgent('claude');
  await assertToolApproval(async (mode, session, approval) => {
    /** @type {(string|null)[]} */
    const ids = [];
    const run = noPathsRun(dir, fake, {
      profile: approval === undefined ? {} : { interactive_tool_approval: approval },
      mode,
      session,
      onSession: async (/** @type {string|null} */ id) => {
        ids.push(id);
      },
    });
    const before = fake.calls().length;
    const ended = session === null ? await local.start(run) : await local.resume(run);
    assert.equal(ended.error, null);
    const calls = fake.calls();
    assert.equal(calls.length, before + 1, 'each launch runs claude once');
    return { argv: calls[before].argv, id: ids[0] ?? null };
  });
});

// S-2138, R1-5: a `bl session` run, interactive with no schema or result path, gives claude the
// system prompt text, and the first message only when there is one.
test('a bl session gives claude --append-system-prompt, then the first message after -- when there is one', async () => {
  const dir = mkTempDir('bl-local-system-');
  const fake = fakeAgent('claude');
  for (const prompt of ['The starting prompt is: update', null]) {
    const ended = await local.start(noPathsRun(dir, fake, { system: 'You help.', prompt, unit: null }));
    assert.equal(ended.error, null);
  }
  const [withWords, without] = fake.calls().map(({ argv }) => argv);
  assert.deepEqual(withWords.slice(-4), [
    '--append-system-prompt',
    'You help.',
    '--',
    'The starting prompt is: update',
  ]);
  assert.deepEqual(without.slice(-2), ['--append-system-prompt', 'You help.']);
  assert.ok(!without.includes('--'), 'no first message');
});

test('capacity: 200 is available, a refused connection is not, any other answer is unknown', async () => {
  const profile = (/** @type {string} */ url) => ({
    adapter: /** @type {const} */ ('local'),
    env: { ...SERVER, ANTHROPIC_BASE_URL: url },
  });
  const up = await healthServer(200);
  const loading = await healthServer(503);
  try {
    assert.deepEqual(await local.capacity(profile(up.url)), {
      available: true,
      resets_at: null,
      message: null,
      windows: [],
    });
    assert.deepEqual(await localCapacity(profile(`${loading.url}/`)), {
      available: true,
      resets_at: null,
      message: `capacity unknown: ${loading.url}/health answered HTTP 503`,
      windows: [],
    });
  } finally {
    await up.close();
    await loading.close();
  }
  const closed = await closedUrl();
  assert.deepEqual(await localCapacity(profile(closed)), {
    available: false,
    resets_at: null,
    message: `local server not running at ${closed}`,
    windows: [],
  });
  const bad = await localCapacity(profile('not a url'));
  assert.equal(bad.available, true);
  assert.match(String(bad.message), /^capacity unknown: not a url\/health: /);
});

test('probeLocalServer gives the status of any answer, and the code when there is none', async () => {
  assert.equal(healthUrl('http://h:1//'), 'http://h:1/health');
  const up = await healthServer(503);
  try {
    assert.deepEqual(await probeLocalServer({ url: up.url }), { ok: true, status: 503 });
  } finally {
    await up.close();
  }
  const refused = await probeLocalServer({ url: await closedUrl() });
  assert.equal(refused.ok, false);
  assert.equal(/** @type {{ code: string|null }} */ (refused).code, 'ECONNREFUSED');
  const silent = createServer(() => {});
  await new Promise((resolve) => silent.listen(0, '127.0.0.1', () => resolve(undefined)));
  const { port } = /** @type {import('net').AddressInfo} */ (silent.address());
  try {
    assert.deepEqual(await probeLocalServer({ url: `http://127.0.0.1:${port}`, timeoutMs: 100 }), {
      ok: false,
      code: 'TIMEOUT',
      error: 'no answer within 0.1s',
    });
  } finally {
    silent.closeAllConnections();
    await new Promise((resolve) => silent.close(() => resolve(undefined)));
  }
});
