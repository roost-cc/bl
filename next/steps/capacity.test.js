/**
 * The `agents` list of a box, and the capacity walk. The override check is in
 * `engine/overrides.test.js`, and the runs of the move to the next entry after a session with no
 * result are in `engine/agent-step.test.js`, because only `engine/` may import the runner.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'fs';
import { delimiter, join } from 'path';
import { engineBacklog } from '../test/helpers/engine-backlog.js';
import { withEnv } from '../test/helpers/env.js';
import { fakeAgent } from '../test/helpers/fake-agent.js';
import { UTOP_STEPS } from '../test/helpers/flow-fixture.js';
import { noReplayPath, replayEnv } from '../test/helpers/replay.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { agent } from './agent.js';
import { agentList, capacityOf, firstWithCapacity, profileCapacities } from './capacity.js';

/** A replay script with the top-level `capacity` text `capacity`, or none. */
function scriptWith(/** @type {string|undefined} */ capacity) {
  const path = join(mkTempDir('bl-capacity-'), 'script.yaml');
  writeFileSync(path, `${capacity === undefined ? '' : `capacity: ${capacity}\n`}entries: []\n`);
  return path;
}

/**
 * A context whose profiles are `busy` and `open`, replay profiles on scripts with no and with
 * capacity, and `unbuilt`, whose adapter is not built: a call to it throws, so a walk that
 * reaches it fails.
 */
const ctx = {
  config: {
    file: () => ({
      busy: { adapter: 'replay', env: { REPLAY_SCRIPT: scriptWith('{ available: false, message: quota }') } },
      quiet: { adapter: 'replay', env: { REPLAY_SCRIPT: scriptWith('{ available: false }') } },
      open: { adapter: 'replay', env: { REPLAY_SCRIPT: scriptWith(undefined) } },
      unbuilt: { adapter: 'nope' },
    }),
  },
};

/** `fn` with replay on the PATH. */
const withReplay = (/** @type {() => Promise<unknown>} */ fn) => withEnv(replayEnv(scriptWith(undefined)), fn);

test('capacityOf gives the capacity that the profile adapter gives', async () => {
  assert.deepEqual(await withReplay(() => capacityOf(ctx, 'busy')), {
    available: false,
    resets_at: null,
    message: 'quota',
    windows: [],
  });
  assert.equal(/** @type {any} */ (await withReplay(() => capacityOf(ctx, 'open'))).available, true);
  await assert.rejects(async () => capacityOf(ctx, 'unbuilt'), { message: 'the nope adapter is not built yet' });
});

test('firstWithCapacity stops at the first entry with capacity, and gives the reason for each entry it passed', async () => {
  assert.deepEqual(await withReplay(() => firstWithCapacity(ctx, ['busy', 'quiet', 'open', 'unbuilt'])), {
    name: 'open',
    passed: [
      { name: 'busy', reason: 'no capacity: quota' },
      { name: 'quiet', reason: 'no capacity' },
    ],
  });
  assert.deepEqual(await withReplay(() => firstWithCapacity(ctx, ['busy', 'open'], new Set(['open']))), {
    name: null,
    passed: [{ name: 'busy', reason: 'no capacity: quota' }],
  });
});

test('profileCapacities gives one record per profile in file order, and asks each profile once', async () => {
  const open = fakeAgent('replay', { stdout: '{ "available": true, "resets_at": null, "message": null }' });
  const profiles = {
    open: { adapter: 'replay', model: 'm1', env: { PATH: `${open.dir}${delimiter}${process.env.PATH}` } },
    absent: { adapter: 'replay', env: noReplayPath() },
  };
  const records = await profileCapacities({ config: /** @type {any} */ ({ file: () => profiles }) });
  assert.deepEqual(records, [
    { profile: 'open', adapter: 'replay', model: 'm1', available: true, resets_at: null, windows: [], message: null },
    {
      profile: 'absent',
      adapter: 'replay',
      model: null,
      available: false,
      resets_at: null,
      windows: [],
      message: 'replay is not on the PATH',
    },
  ]);
  assert.equal(open.calls().length, 1, 'one capacity call for the profile');
});

test("agentList gives the agents of an agent box's with after the overrides, and nothing for another box", () => {
  const { flowSet } = engineBacklog({}, undefined, { ...UTOP_STEPS, agent });
  const { nodes } = flowSet.flows.story;
  const { implement } = nodes;
  assert.deepEqual(agentList(implement), ['replay', 'claude', 'codex'], "the box's own with");
  assert.deepEqual(agentList(implement, { ...implement.with, agents: ['replay-b'] }), ['replay-b']);
  assert.equal(agentList(nodes.in_unit, { agents: ['replay-b'] }), undefined, 'a box that runs no agent');
  // A wait box's list runs the session at the box.
  const wait = /** @type {any} */ ({ ...implement, step: 'wait', with: { agents: ['replay'] } });
  assert.deepEqual(agentList(wait), ['replay'], 'a wait box');
});
