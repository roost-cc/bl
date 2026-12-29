// A store write, and the checks of an op under the backlog lock, judge an item by the item
// definitions that the files hold when the write takes the lock, not by the ones that the process
// loaded at its start.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { join } from 'path';
import { flowWrite } from '../../engine/runner.js';
import { LOCK_FILE } from '../../lib/lock.js';
import { itemDir } from '../../store/items.js';
import { StoreCheckError } from '../../store/write.js';
import { createItems } from '../../test/helpers/engine-backlog.js';
import { UTOP_STEPS } from '../../test/helpers/flow-fixture.js';
import { git } from '../../test/helpers/git.js';
import { holdLock } from '../../test/helpers/hold-lock.js';
import { commitStoryDefinition, startedBacklog } from '../../test/helpers/utop-backlog.js';
import { UsageError } from '../dispatch.js';
import { depend } from './depend.js';
import { force } from './force.js';
import { newItem } from './new.js';
import { rank } from './rank.js';

const head = (/** @type {{ backlogDir: string }} */ ctx) => git(ctx.backlogDir, 'rev-parse', 'HEAD');

test('a store write checks the item definitions that the files hold when it takes the backlog lock: a definition change while it waits refuses a flow commit that closes the item, bl force, bl rank and bl depend, and a new item is then written by the new definition', async () => {
  const ctx = startedBacklog(UTOP_STEPS);
  const [id, other] = await createItems(ctx, [
    { type: 'story', state: { status: 'implemented', run: 'idle' } },
    { type: 'story', state: { status: 'draft', run: 'idle' } },
  ]);
  const writes = [
    // A box's commit that closes the item, as the runner, bl outcome and a wait session make it.
    () =>
      flowWrite(ctx, 'story', `${id}: close`, 'close', (w) => {
        w.state(id, { status: 'done', run: 'idle' });
        w.log(id, {
          at: '2026-11-28T10:00:00Z',
          event: 'flow_end',
          ended: 'stop',
          outcome: 'success',
          status: 'done',
          commits: [],
        });
      }),
    () => force.run({ id, path: '/status', value: 'done' }, /** @type {any} */ (ctx)),
    () => rank.run({ ids: [id], top: true }, /** @type {any} */ (ctx)),
    () => depend.run({ item: id, status: 'done', other, expression: 'status == "done"' }, /** @type {any} */ (ctx)),
  ];
  // Each write waits for the lock while another process commits the change of the definition.
  const lock = holdLock(join(ctx.backlogDir, LOCK_FILE));
  const pending = writes.map((write) =>
    write().then(
      () => 'written',
      (/** @type {any} */ error) => error,
    ),
  );
  await new Promise((done) => setTimeout(done, 200));
  const base = head(ctx);
  commitStoryDefinition(ctx, (definition) => definition.sections.push({ name: 'Risk', required: true }));
  const changed = head(ctx);
  assert.notEqual(changed, base);
  lock.release();
  for (const result of await Promise.all(pending)) {
    assert.ok(
      result instanceof StoreCheckError && result.message.includes(`${id} index.md: missing-section (Risk)`),
      String(result),
    );
  }
  assert.equal(head(ctx), changed);
  // A new item is written by the definition that the files hold now.
  const [made] = await createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'idle' } }]);
  assert.match(readFileSync(join(ctx.backlogDir, itemDir(ctx, made).path, 'index.md'), 'utf8'), /^## Risk$/m);
});

test('bl new refuses a type that another process retires while it waits for the backlog lock, with the parser error that names the type, and commits nothing', async () => {
  const ctx = startedBacklog(UTOP_STEPS);
  const lock = holdLock(join(ctx.backlogDir, LOCK_FILE));
  const pending = newItem.run({ action: 'story', title: 'Late' }, /** @type {any} */ (ctx)).then(
    () => 'written',
    (/** @type {any} */ error) => error,
  );
  await new Promise((done) => setTimeout(done, 200));
  commitStoryDefinition(ctx, (definition) => Object.assign(definition, { retired: true }));
  const retired = head(ctx);
  lock.release();
  const result = await pending;
  assert.ok(result instanceof UsageError && /invalid choice: 'story'/.test(result.message), String(result));
  assert.equal(head(ctx), retired);
});
