/**
 * The watch op (F-157 D5): `bl-next watch <id> --from-start` through `dispatch` gives `watchItem`'s
 * records, the first session from its start; `engine/watch.test.js` covers the watch itself.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FOLLOW_LAST } from '../../lib/follow.js';
import { sessionLockPath } from '../../lib/lock.js';
import { storeWrite } from '../../store/write.js';
import { createItems, engineBacklog } from '../../test/helpers/engine-backlog.js';
import { sayInTranscript, withoutAt } from '../../test/helpers/follow.js';
import { holdLock } from '../../test/helpers/hold-lock.js';
import { mkTempDir } from '../../test/helpers/tempdir.js';
import { waitUntil } from '../../test/helpers/wait-until.js';
import { dispatch } from '../dispatch.js';
import { OPS } from './index.js';

test('bl-next watch <id> --from-start gives the box record, every event of the session, and the end', async () => {
  const env = { CLAUDE_CONFIG_DIR: mkTempDir('bl-watch-op-') };
  const ctx = engineBacklog({}, undefined, undefined, {
    'config/agents.yaml': `worker: { adapter: claude, env: ${JSON.stringify(env)} }\n`,
    'config/commands.yaml': 'watch: { op: watch, help: follow the agent sessions of an item }\n',
  });
  const [id] = await createItems(ctx, [
    {
      type: 'story',
      state: { status: 'draft', run: 'waiting: refine', session: { box: 'refine', profile: 'worker', id: 's' } },
    },
  ]);
  const texts = Array.from({ length: FOLLOW_LAST + 2 }, (_, i) => `line ${i + 1}`);
  sayInTranscript(env, ctx.backlogDir, 's', texts);
  const lock = holdLock(sessionLockPath(ctx.backlogDir, id));
  /** @type {any[]} */
  const seen = [];
  let done;
  try {
    const run = /** @type {import('../dispatch.js').Run} */ (
      await dispatch(['watch', id, '--from-start'], { ...ctx, ops: OPS })
    );
    done = (async () => {
      for await (const record of /** @type {AsyncIterable<any>} */ (run.result)) seen.push(record);
    })();
    await waitUntil(() => (seen.length > texts.length ? true : undefined), 'every event');
  } finally {
    lock.release();
  }
  await done;
  assert.deepEqual(withoutAt(seen), [
    { kind: 'box', box: 'refine', profile: 'worker', session: 's' },
    ...texts.map((text) => ({ kind: 'text', text })),
    { kind: 'end', run: 'waiting: refine' },
  ]);
});
