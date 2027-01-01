// A store write, and the checks of an op under the backlog lock, judge an item by the item
// definitions that the files hold when the write takes the lock, not by the ones that the process
// loaded at its start.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { join } from 'path';
import { setTimeout as delay } from 'timers/promises';
import { flowWrite } from '../../engine/runner.js';
import { LOCK_FILE } from '../../lib/lock.js';
import { currentContext, itemDir } from '../../store/items.js';
import { StoreCheckError } from '../../store/write.js';
import { createItems } from '../../test/helpers/engine-backlog.js';
import { UTOP_STEPS } from '../../test/helpers/flow-fixture.js';
import { commitFile, git } from '../../test/helpers/git.js';
import { holdLock } from '../../test/helpers/hold-lock.js';
import { commitStoryDefinition, startedBacklog } from '../../test/helpers/utop-backlog.js';
import { dispatch } from '../dispatch.js';
import { depend } from './depend.js';
import { force } from './force.js';
import { OPS } from './index.js';
import { rank } from './rank.js';

const head = (/** @type {{ backlogDir: string }} */ ctx) => git(ctx.backlogDir, 'rev-parse', 'HEAD');

/**
 * Start each of `writes` while the test holds the backlog lock, and wait until the first one
 * announces its wait for the lock: the store writes of one process wait in a queue behind it
 * (`storeWrite`). Then change the story definition with `edit` and commit it, as another process
 * would, and release the lock.
 * @param {import('node:test').TestContext} t
 * @param {{ backlogDir: string }} ctx
 * @param {Array<() => Promise<unknown>>} writes
 * @param {(definition: any) => void} edit  as `commitStoryDefinition` takes it
 * @returns {Promise<{ results: unknown[], changed: string }>}  what each write gave, or its error,
 *   and the commit of the change
 */
async function changeWhileWaiting(t, ctx, writes, edit) {
  const lock = holdLock(join(ctx.backlogDir, LOCK_FILE));
  t.after(lock.release);
  const waits = t.mock.method(console, 'error', () => {});
  const pending = writes.map((write) =>
    write().then(
      (result) => result,
      (/** @type {unknown} */ error) => error,
    ),
  );
  while (waits.mock.callCount() === 0) await delay(10);
  const base = head(ctx);
  commitStoryDefinition(ctx, edit);
  const changed = head(ctx);
  assert.notEqual(changed, base);
  lock.release();
  return { results: await Promise.all(pending), changed };
}

test('a store write checks the item definitions that the files hold when it takes the backlog lock: a definition change while it waits refuses a flow commit that closes the item, bl force, bl rank and bl depend, and a new item is then written by the new definition', async (t) => {
  const ctx = startedBacklog(UTOP_STEPS);
  const [id, other] = await createItems(ctx, [
    { type: 'story', state: { status: 'implemented', run: 'idle' } },
    { type: 'story', state: { status: 'draft', run: 'idle' } },
  ]);
  const { results, changed } = await changeWhileWaiting(
    t,
    ctx,
    [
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
    ],
    (definition) => definition.sections.push({ name: 'Risk', required: true }),
  );
  for (const result of results) {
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

test("bl force of /status refuses with no commit when the type's statuses change while it waits for the backlog lock, so that the stored status becomes one of them", async (t) => {
  const ctx = startedBacklog(UTOP_STEPS);
  const [id] = await createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'idle' } }]);
  // By hand: a status that the type does not give, so the force of /status is an edit.
  const state = `${itemDir(ctx, id).path}/state.json`;
  commitFile(ctx.backlogDir, state, `${JSON.stringify({ status: 'parked', run: 'idle' })}\n`, 'chore: park');
  const {
    results: [result],
    changed,
  } = await changeWhileWaiting(
    t,
    ctx,
    [() => force.run({ id, path: '/status', value: 'draft' }, /** @type {any} */ (ctx))],
    (definition) => definition.statuses.open.push('parked'),
  );
  assert.ok(result instanceof Error && result.message.includes(`${id}: its type's statuses changed`), String(result));
  assert.equal(head(ctx), changed);
  assert.equal(JSON.parse(readFileSync(join(ctx.backlogDir, state), 'utf8')).status, 'parked');
});

test('bl new refuses a type that another process retires while it waits for the backlog lock, with the exit of the parser that a later bl new gives, and commits nothing', async (t) => {
  const ctx = startedBacklog(UTOP_STEPS, 'new:\n  op: new\n  help: make an item\n');
  const argv = ['new', 'story', '--title', 'Late'];
  const {
    results: [waited],
    changed,
  } = await changeWhileWaiting(t, ctx, [() => dispatch(argv, { ...ctx, ops: OPS })], (definition) =>
    Object.assign(definition, { retired: true }),
  );
  const later = await dispatch(argv, { ...currentContext(ctx), ops: OPS });
  assert.match(/** @type {any} */ (later).stderr, /^usage: .*\n.*error: argument action: invalid choice: 'story' /s);
  assert.deepEqual(waited, later);
  assert.equal(head(ctx), changed);
});

test("bl new starts the item at the type's initial status that the files hold when it takes the backlog lock", async (t) => {
  const ctx = startedBacklog(UTOP_STEPS, 'new:\n  op: new\n  help: make an item\n');
  const {
    results: [made],
  } = await changeWhileWaiting(
    t,
    ctx,
    [() => dispatch(['new', 'story', '--title', 'Late'], { ...ctx, ops: OPS })],
    (definition) => {
      definition.statuses.open.unshift('proposed');
      definition.initial = 'proposed';
    },
  );
  const id = /** @type {any} */ (made).result.item_id;
  const state = JSON.parse(readFileSync(join(ctx.backlogDir, itemDir(ctx, id).path, 'state.json'), 'utf8'));
  assert.deepEqual(state, { status: 'proposed', run: 'idle' });
});
