/**
 * The timing op (F-174 D5): each selected item's record plus `created`, `started` and `closed`,
 * from its status timeline and the item definition's status properties, through `dispatch` on a
 * fixture backlog whose commits have known dates. The fixture's story definition gives `started`
 * to `in_progress` and the statuses after it, and `done` is closed.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'fs';
import { join } from 'path';
import { checkValue } from '../../config/check.js';
import { VERSION } from '../../store/commit-cache.js';
import { existingItem } from '../../store/items.js';
import { storeWrite } from '../../store/write.js';
import { cacheFile, raiseVersion } from '../../test/helpers/commit-cache.js';
import { gitChildren, typeDirReads } from '../../test/helpers/dir-reads.js';
import { createItems, engineBacklog, setGraph, withItemDefinition } from '../../test/helpers/engine-backlog.js';
import { withEnv } from '../../test/helpers/env.js';
import { commitFile } from '../../test/helpers/git.js';
import { blNextOn as blNext, utopBacklog } from '../../test/helpers/utop-backlog.js';
import { dispatch } from '../dispatch.js';
import { OPS } from './index.js';

/** The `timing` line. */
const FILES = {
  'config/commands.yaml': 'timing: { op: timing, help: Show when each item was created, started and closed }\n',
};
const DRAFT = { status: 'draft', run: 'idle' };

/** Run `fn` with git's committer date set to `date`, so a commit's `at` is known. */
const at = (/** @type {string} */ date, /** @type {() => any} */ fn) => withEnv({ GIT_COMMITTER_DATE: date }, fn);

/** Set `id`'s status to `status` in one commit at `date`; with `flow`, the commit has a `Bl-Flow` and no log entry. */
const setStatus = (
  ctx,
  /** @type {string} */ id,
  /** @type {string} */ status,
  /** @type {string} */ date,
  flow = false,
) =>
  at(date, () =>
    storeWrite(ctx, { message: `chore: ${status}`, ...(flow ? { trailers: ['Bl-Flow: story'] } : {}) }, (w) => {
      w.state(id, { status, run: 'idle' });
      if (!flow) {
        w.log(id, { at: date, event: 'force', path: '/status', to: status, status, by: 'operator', note: 'n' });
      }
    }),
  );

/**
 * A backlog of three stories and a feature, made on 2026-03-01, with S-1 under F-1:
 *
 * - S-1: a flow commit, with no log entry, sets in_progress on 2026-03-02; forced to done on 2026-03-04.
 * - S-2: forced from draft straight to done on 2026-03-03.
 * - S-3: stays in draft.
 */
async function backlog() {
  const ctx = engineBacklog({}, undefined, undefined, FILES);
  await at('2026-03-01T09:00:00Z', () =>
    createItems(ctx, [
      { type: 'story', state: DRAFT },
      { type: 'story', state: DRAFT },
      { type: 'story', state: DRAFT },
      { type: 'feature', state: DRAFT },
    ]),
  );
  await at('2026-03-01T09:00:00Z', () => setGraph(ctx, 'containment', { 'S-1': { unit: 'F-1' } }));
  await setStatus(ctx, 'S-1', 'in_progress', '2026-03-02T10:00:00Z', true);
  await setStatus(ctx, 'S-2', 'done', '2026-03-03T08:00:00Z');
  await setStatus(ctx, 'S-1', 'done', '2026-03-04T00:00:00Z');
  return ctx;
}

/** The records of `bl-next timing <argv>` on `ctx`. */
async function timing(ctx, /** @type {string[]} */ argv) {
  const run = /** @type {import('../dispatch.js').Run} */ (await dispatch(['timing', ...argv], { ...ctx, ops: OPS }));
  return /** @type {Promise<Record<string, any>[]>} */ (Array.fromAsync(/** @type {any} */ (run.result)));
}

const times = (/** @type {Record<string, any>[]} */ records) =>
  records.map(({ item_id, created, started, closed }) => ({ item_id, created, started, closed }));

test('bl-next timing --type story gives one record per story, closed ones included, each with its times', async () => {
  const ctx = await backlog();
  const records = await timing(ctx, ['--type', 'story']);
  assert.deepEqual(times(records), [
    {
      item_id: 'S-1',
      created: '2026-03-01T09:00:00Z',
      started: '2026-03-02T10:00:00Z',
      closed: '2026-03-04T00:00:00Z',
    },
    { item_id: 'S-2', created: '2026-03-01T09:00:00Z', started: null, closed: '2026-03-03T08:00:00Z' },
    { item_id: 'S-3', created: '2026-03-01T09:00:00Z', started: null, closed: null },
  ]);
  for (const record of records) {
    assert.deepEqual(checkValue(OPS.timing.schema, record), [], record.item_id);
    assert.equal(record.title.length > 0, true, 'the list record');
  }
});

test('bl-next timing --type story gives the same records twice, with the commit cache filled, after a committed state.json of T-1 that is not JSON', async () => {
  const ctx = await backlog();
  const expected = times(await timing(ctx, ['--type', 'story']));
  rmSync(cacheFile(ctx));
  await createItems(ctx, [{ type: 'task', state: DRAFT }]);
  const path = `${existingItem(ctx, 'T-1').path}/state.json`;
  const state = readFileSync(join(ctx.backlogDir, path), 'utf8');
  commitFile(ctx.backlogDir, path, '{', 'docs: a state.json that is not JSON, by hand');
  commitFile(ctx.backlogDir, path, state, 'docs: the state back, by hand');
  assert.deepEqual(times(await timing(ctx, ['--type', 'story'])), expected);
  assert.equal(existsSync(cacheFile(ctx)), true);
  assert.deepEqual(times(await timing(ctx, ['--type', 'story'])), expected);
});

test('bl-next timing gives started at the commit of a status that a flow sets with no log entry', async () => {
  const ctx = await backlog();
  const [s1] = await timing(ctx, ['--type', 'story']);
  assert.equal(s1.started, '2026-03-02T10:00:00Z');
});

test('bl-next timing gives started null for an item that went from draft straight to done', async () => {
  const ctx = await backlog();
  const [, s2] = await timing(ctx, ['--type', 'story']);
  assert.deepEqual({ started: s2.started, closed: s2.closed }, { started: null, closed: '2026-03-03T08:00:00Z' });
});

test('bl-next timing --where keeps only the matching items; --under selects as list does', async () => {
  const ctx = await backlog();
  assert.deepEqual(
    (await timing(ctx, ['--where', 'status == "done"'])).map(({ item_id }) => item_id),
    ['S-1', 'S-2'],
  );
  assert.deepEqual(
    (await timing(ctx, ['--under', 'F-1'])).map(({ item_id }) => item_id),
    ['S-1'],
  );
});

test('bl-next timing gives created from the log when it is earlier than the first timeline entry', async () => {
  const ctx = engineBacklog({}, undefined, undefined, FILES);
  await at('2026-03-05T09:00:00Z', () => createItems(ctx, [{ type: 'story', state: DRAFT }]));
  await at('2026-03-05T09:00:00Z', () =>
    storeWrite(ctx, { message: 'chore: an earlier created entry' }, (w) =>
      w.log('S-1', { at: '2026-03-01T00:00:00.500Z', event: 'created', by: 'operator' }),
    ),
  );
  const [record] = await timing(ctx, []);
  assert.equal(record.created, '2026-03-01T00:00:00.500Z');
});

test('timing names the item whose status property fails to evaluate', async () => {
  const base = await backlog();
  const ctx = withItemDefinition(base, 'story', (story) => ({
    ...story,
    properties: { ...story.properties, started: 'attributes.points > 0' },
  }));
  await assert.rejects(timing(ctx, ['--type', 'story']), /^Error: S-1: attributes\.points > 0: /);
});

test('bl-next timing reads no dir of a type on disk and starts the same git children for 4 stories and for 16, with no git log when HEAD has not moved, for a type with a started property (S-2110)', async (t) => {
  const ctx = engineBacklog({}, undefined, undefined, FILES);
  const children = gitChildren(t, ctx);
  const dirReads = typeDirReads(t, ctx);
  let made = 0;
  for (const [count, date] of [
    [4, '2026-03-02T10:00:00Z'],
    [16, '2026-03-03T10:00:00Z'],
  ]) {
    await at('2026-03-01T09:00:00Z', () =>
      createItems(
        ctx,
        Array.from({ length: Number(count) - made }, () => ({ type: 'story', state: DRAFT })),
      ),
    );
    made = Number(count);
    await setStatus(ctx, `S-${made}`, 'in_progress', String(date), true);
    children();
    dirReads();
    const records = await timing(ctx, ['--type', 'story']);
    assert.equal(records.length, made);
    assert.equal(records[made - 1].started, date, `${made} stories`);
    assert.deepEqual(dirReads(), [], `${made} stories`);
    const view = [
      ['rev-parse', true],
      ['ls-tree', false],
      ['cat-file', false],
      // The git rev-parse of `historyMayChange`, before the history reader takes from the commit cache.
      ['rev-parse', false],
    ];
    // The commit cache is empty for the 4 stories, and behind HEAD for the 16.
    const behind = made === 4 ? [] : [['merge-base', false]];
    assert.deepEqual(children(), [...view, ...behind, ['log', false], ['cat-file', false]], `${made} stories`);
    assert.equal((await timing(ctx, ['--type', 'story'])).length, made);
    assert.deepEqual(children(), [...view, ['cat-file', false]], `${made} stories, HEAD has not moved`);
    assert.deepEqual(dirReads(), [], `${made} stories, HEAD has not moved`);
  }
});

test('bl-next timing and burnup with a commit cache of a higher schema version print the error after the bl-next prefix, exit 1 and leave the file as it is, also for a selection of no item (F-229, Decision 9)', async () => {
  const ctx = utopBacklog({
    commands: `${FILES['config/commands.yaml']}burnup: { op: burnup, help: Show a measure per status over time }\n`,
  });
  await createItems(ctx, [{ type: 'story', state: DRAFT }]);
  assert.equal((await timing(ctx, ['--type', 'story'])).length, 1);
  const file = cacheFile(ctx);
  raiseVersion(ctx);
  const bytes = readFileSync(file);
  for (const args of [
    ['timing', '--type', 'story'],
    ['timing', '--where', 'false'],
    ['burnup', '--where', 'false', '--measure', '1'],
  ]) {
    const { status, stdout, stderr } = await blNext(ctx, args);
    assert.equal(
      stderr,
      `bl-next: .bl/commits.sqlite has schema version ${VERSION + 1}, and this bl reads version ${VERSION}.\n` +
        'A newer bl wrote it. Update bl: run `npm run reinstall` in the bl checkout.\n',
      args.join(' '),
    );
    assert.equal(status, 1, args.join(' '));
    assert.equal(stdout, '', args.join(' '));
    assert.deepEqual(readFileSync(file), bytes, args.join(' '));
  }
});

test("timing's code names no item type, attribute or status", () => {
  const code = readFileSync(join(import.meta.dirname, 'timing.js'), 'utf8').replace(/\/\*\*[\s\S]*?\*\//g, '');
  for (const word of ['story', 'feature', 'points', 'draft', 'done', 'in_progress', 'superseded']) {
    assert.doesNotMatch(code, new RegExp(`\\b${word}\\b`), word);
  }
});
