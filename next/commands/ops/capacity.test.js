/**
 * The capacity op (F-157 D2): one record per profile of `config/agents.yaml`, in its order, through
 * `dispatch` on a fixture backlog, also when a profile has no capacity.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { engineBacklog } from '../../test/helpers/engine-backlog.js';
import { noReplayPath, replayEnv, scriptOf } from '../../test/helpers/replay.js';
import { dispatch } from '../dispatch.js';
import { OPS } from './index.js';

test('bl-next capacity gives one record per profile in file order, with no capacity for a profile without its program', async () => {
  const busy = replayEnv(scriptOf([], ['capacity: { available: false, message: quota }']));
  const ctx = engineBacklog({}, undefined, undefined, {
    'config/agents.yaml': [
      `busy: { adapter: replay, model: m1, env: ${JSON.stringify(busy)} }`,
      `open: { adapter: replay, env: ${JSON.stringify(replayEnv(scriptOf([])))} }`,
      `absent: { adapter: replay, env: ${JSON.stringify(noReplayPath())} }`,
      '',
    ].join('\n'),
    'config/commands.yaml': 'capacity: { op: capacity, help: the capacity of each agent profile }\n',
  });
  const run = /** @type {import('../dispatch.js').Run} */ (await dispatch(['capacity'], { ...ctx, ops: OPS }));
  const records = await Array.fromAsync(/** @type {any} */ (run.result));
  const none = { resets_at: null, windows: [] };
  assert.deepEqual(records, [
    { profile: 'busy', adapter: 'replay', model: 'm1', available: false, message: 'quota', ...none },
    { profile: 'open', adapter: 'replay', model: null, available: true, message: null, ...none },
    {
      profile: 'absent',
      adapter: 'replay',
      model: null,
      available: false,
      message: 'replay is not on the PATH',
      ...none,
    },
  ]);
});
