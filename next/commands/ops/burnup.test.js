/**
 * The burnup op (F-151 A2, D5): the selection, the measure, and the sum per status for each day
 * with a change in the backlog's `time_zone` (UTC unless a test sets another, F-193 A5), through
 * `dispatch` on a fixture backlog whose commits have known dates.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'child_process';
import fs, { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { syncBuiltinESMExports } from 'module';
import { holds } from '../../lib/kernel-lock.js';
import { LOCK_FILE } from '../../lib/lock.js';
import { existingItem } from '../../store/items.js';
import { storeWrite } from '../../store/write.js';
import { itemStatusLines } from '../../test/helpers/config-fixture.js';
import { createItems, engineBacklog, setGraph, withItemDefinition } from '../../test/helpers/engine-backlog.js';
import { withEnv } from '../../test/helpers/env.js';
import { commitFile } from '../../test/helpers/git.js';
import { dispatch } from '../dispatch.js';
import { writeOutput } from '../output.js';
import { engineRecords } from '../select.js';
import { OPS } from './index.js';

/** The `burnup` line, and a story type with the uTop sample's `points` attribute, not required. */
const FILES = {
  'config/commands.yaml': 'burnup: { op: burnup, help: Show a measure per status over time }\n',
  'config/items/story.yaml': [
    'dir: stories',
    itemStatusLines('story').trimEnd(),
    'parents:',
    '  - { name: unit, types: [feature], min: 0, max: 1 }',
    'attributes:',
    '  - { name: points, schema: { type: integer, minimum: 0 } }',
    '',
  ].join('\n'),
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
 * A backlog over three days, each story with `attributes.points`:
 *
 * - 2026-03-01: S-1 (1 point), S-2 (2) and S-3 (4) made in draft; F-1 made, with S-1 and S-2 under it.
 * - 2026-03-02: a flow commit, with no log entry, sets S-1 to in_review; S-2 is forced to done.
 * - 2026-03-04: S-1 is forced to done.
 */
async function backlog() {
  const ctx = engineBacklog({}, undefined, undefined, FILES);
  await at('2026-03-01T09:00:00Z', async () => {
    await createItems(ctx, [
      { type: 'story', state: DRAFT },
      { type: 'story', state: DRAFT },
      { type: 'story', state: DRAFT },
      { type: 'feature', state: DRAFT },
    ]);
    await storeWrite(ctx, { message: 'chore: points' }, (w) =>
      ['S-1', 'S-2', 'S-3'].forEach((id, i) => w.attributes(id, { points: 2 ** i })),
    );
    await setGraph(ctx, 'containment', { 'S-1': { unit: 'F-1' }, 'S-2': { unit: 'F-1' } });
  });
  await setStatus(ctx, 'S-1', 'in_review', '2026-03-02T23:59:59Z', true);
  await setStatus(ctx, 'S-2', 'done', '2026-03-02T08:00:00Z');
  await setStatus(ctx, 'S-1', 'done', '2026-03-04T00:00:00Z');
  return ctx;
}

/** The records of `bl-next burnup <argv>` on `ctx`. */
async function burnup(ctx, /** @type {string[]} */ argv) {
  const run = /** @type {import('../dispatch.js').Run} */ (await dispatch(['burnup', ...argv], { ...ctx, ops: OPS }));
  return Array.fromAsync(/** @type {any} */ (run.result));
}

const POINTS = ['--measure', 'attributes.?points.orValue(0)'];
const STORIES = ['--type', 'story', ...POINTS];

const DAYS = [
  { date: '2026-03-01', by_status: { draft: 7 } },
  { date: '2026-03-02', by_status: { in_review: 1, done: 2, draft: 4 } },
  { date: '2026-03-04', by_status: { done: 3, draft: 4 } },
];

test('bl-next burnup gives one record per UTC day with a change, in date order, closed items counted', async () => {
  const ctx = await backlog();
  assert.equal(engineRecords(ctx)('S-2').closed, true);
  const records = await burnup(ctx, STORIES);
  assert.deepEqual(records, DAYS);
  for (const record of records) assert.deepEqual(Object.keys(record), ['date', 'by_status']);
});

test('bl-next burnup counts a status a flow sets with no log entry from the day of its commit', async () => {
  const ctx = await backlog();
  const [, second] = await burnup(ctx, [...STORIES, '--where', 'item_id == "S-1"']);
  assert.deepEqual(second, { date: '2026-03-02', by_status: { in_review: 1 } });
});

test('bl-next burnup --under and --where select as list does; a --where that reads gates is an error', async () => {
  const ctx = await backlog();
  assert.deepEqual(await burnup(ctx, ['--under', 'F-1', ...POINTS]), [
    { date: '2026-03-01', by_status: { draft: 3 } },
    { date: '2026-03-02', by_status: { in_review: 1, done: 2 } },
    { date: '2026-03-04', by_status: { done: 3 } },
  ]);
  assert.deepEqual(await burnup(ctx, [...STORIES, '--where', 'attributes.points > 3']), [
    { date: '2026-03-01', by_status: { draft: 4 } },
  ]);
  await assert.rejects(burnup(ctx, [...STORIES, '--where', 'size(gates) == 0']), {
    message: /^--where size\(gates\) == 0: S-1: /,
  });
});

test('bl-next burnup --since leaves out the earlier days, and the first kept day has the earlier statuses', async () => {
  const ctx = await backlog();
  assert.deepEqual(await burnup(ctx, [...STORIES, '--since', '2026-03-03']), [DAYS[2]]);
  assert.deepEqual(await burnup(ctx, [...STORIES, '--since', '2026-03-02']), DAYS.slice(1));
  await assert.rejects(burnup(ctx, [...STORIES, '--since', '2026-02-30']), {
    message: '--since 2026-02-30: not a date in the form YYYY-MM-DD',
  });
});

test("bl-next burnup's days and its --since are dates in the backlog's time_zone (F-193 A5)", async () => {
  /** The records of one story made on 2026-12-06 and set to done at 2026-12-08T03:00:00Z, in `zone`. */
  const records = async (/** @type {string} */ zone, /** @type {string[]} */ argv = []) => {
    const ctx = engineBacklog({}, `repos: {}\ntime_zone: ${zone}\n`, undefined, FILES);
    await at('2026-12-06T12:00:00Z', () => createItems(ctx, [{ type: 'story', state: DRAFT }]));
    await setStatus(ctx, 'S-1', 'done', '2026-12-08T03:00:00Z');
    return burnup(ctx, ['--measure', '1', ...argv]);
  };
  const made = { date: '2026-12-06', by_status: { draft: 1 } };
  assert.deepEqual(await records('America/New_York'), [made, { date: '2026-12-07', by_status: { done: 1 } }]);
  assert.deepEqual(await records('UTC'), [made, { date: '2026-12-08', by_status: { done: 1 } }]);
  assert.deepEqual(await records('America/New_York', ['--since', '2026-12-08']), []);
  assert.deepEqual(await records('UTC', ['--since', '2026-12-08']), [{ date: '2026-12-08', by_status: { done: 1 } }]);
});

test('bl-next burnup --last gives only the last record, and none when --since leaves out every day', async () => {
  const ctx = await backlog();
  assert.deepEqual(await burnup(ctx, [...STORIES, '--last']), [DAYS[2]]);
  assert.deepEqual(await burnup(ctx, [...STORIES, '--last', '--since', '2026-03-05']), []);
});

test('burnup keeps the latest status after same-second writes', async () => {
  const ctx = await backlog();
  // Three store writes of S-3 in one second: a force to refined, a flow_start, and a flow commit that
  // sets in_review with no log entry. The two log entries share the second of the later commit.
  const T = '2026-03-05T12:00:00Z';
  const run = 'active: deliver/self_check/test_unit';
  const flow = { trailers: ['Bl-Flow: story'] };
  await at(T, async () => {
    await setStatus(ctx, 'S-3', 'refined', T);
    await storeWrite(ctx, { message: 'refine: start', ...flow }, (w) => {
      w.state('S-3', { status: 'refined', run });
      w.log('S-3', { at: T, event: 'flow_start', entry: 'refine', status: 'refined', by: 'operator' });
    });
    await storeWrite(ctx, { message: 'refine: write', ...flow }, (w) => w.state('S-3', { status: 'in_review', run }));
  });
  const day = { date: '2026-03-05', by_status: { done: 3, in_review: 4 } };
  assert.deepEqual(await burnup(ctx, STORIES), [...DAYS, day]);
  assert.deepEqual(await burnup(ctx, [...STORIES, '--since', '2026-03-05']), [day]);
});

test('burnup sums status names that match object properties', async () => {
  // Each own name of Object.prototype (`constructor`, `toString`, `__proto__`, ...) as a status, in the
  // records and in the `--json` output. The story definition gives them as statuses, past the load's
  // check of a status name, so that the store write takes them.
  const names = Object.getOwnPropertyNames(Object.prototype);
  for (const status of names) {
    const ctx = withItemDefinition(engineBacklog({}, undefined, undefined, FILES), 'story', (story) => ({
      ...story,
      statuses: { ...story.statuses, open: [...story.statuses.open, ...names] },
    }));
    await at('2026-03-01T09:00:00Z', () => createItems(ctx, [{ type: 'story', state: DRAFT }]));
    await setStatus(ctx, 'S-1', status, '2026-03-02T09:00:00Z');
    const want = [
      { date: '2026-03-01', by_status: { draft: 1 } },
      { date: '2026-03-02', by_status: Object.fromEntries([[status, 1]]) },
    ];
    const records = await burnup(ctx, ['--measure', '1']);
    assert.deepEqual(records, want, status);
    assert.ok(Object.hasOwn(records[1].by_status, status), status);
    let text = '';
    const stdout = /** @type {any} */ ({ write: (/** @type {string} */ chunk) => ((text += chunk), true) });
    const options = { command: 'burnup', op: OPS.burnup, args: { json: true }, result: records, stdout };
    await writeOutput(/** @type {any} */ (options));
    const lines = text
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.deepEqual(lines, want, `--json ${status}`);
  }
});

test('bl-next burnup with a measure that is not a number is an error that names the expression and the item', async () => {
  const ctx = await backlog();
  await assert.rejects(burnup(ctx, ['--type', 'story', '--measure', 'title']), {
    message: '--measure title: S-1: the value is a string, not a number',
  });
});

test('bl-next burnup with a committed state.json that has no status is an error that names it', async () => {
  const ctx = await backlog();
  const path = `${existingItem(ctx, 'S-3').path}/state.json`;
  const state = readFileSync(join(ctx.backlogDir, path), 'utf8');
  commitFile(ctx.backlogDir, path, '{ "status": null, "run": "idle" }\n', 'docs: a null status, by hand');
  commitFile(ctx.backlogDir, path, state, 'docs: the status back, by hand');
  await assert.rejects(burnup(ctx, STORIES), { message: /:stories\/S3-[^/]+\/state\.json: type at \/status/ });
});

test('bl-next burnup with a measure that does not compile fails before any record is read', async () => {
  const ctx = await backlog();
  writeFileSync(join(ctx.backlogDir, existingItem(ctx, 'S-3').path, 'state.json'), '{');
  await assert.rejects(burnup(ctx, ['--measure', '1 +']), { message: /^--measure: / });
  await assert.rejects(burnup(ctx, ['--measure', '1']), (e) => !/^--measure/.test(/** @type {Error} */ (e).message));
});

test('bl-next burnup runs one git log and one git cat-file for all the selected items', async (t) => {
  const ctx = await backlog();
  /** @type {string[]} */
  const calls = [];
  const spawnSync = childProcess.spawnSync;
  t.mock.method(childProcess, 'spawnSync', (/** @type {string} */ command, /** @type {any} */ args, ...rest) => {
    if (command === 'git') calls.push(args[0]);
    return spawnSync(command, args, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  assert.deepEqual(await burnup(ctx, STORIES), DAYS);
  assert.deepEqual(calls, ['log', 'cat-file']);
});

test('bl-next burnup reads its records and the history under the backlog lock', async (t) => {
  const ctx = await backlog();
  const lock = join(ctx.backlogDir, LOCK_FILE);
  /** @type {Array<[string, boolean]>} */
  const reads = [];
  const readFileSync = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (/** @type {any} */ path, ...rest) => {
    if (String(path).endsWith('/state.json')) reads.push(['state.json', holds(lock)]);
    return readFileSync(path, ...rest);
  });
  const spawnSync = childProcess.spawnSync;
  t.mock.method(childProcess, 'spawnSync', (/** @type {string} */ command, /** @type {any} */ args, ...rest) => {
    if (command === 'git') reads.push([args[0], holds(lock)]);
    return spawnSync(command, args, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  assert.deepEqual(await burnup(ctx, STORIES), DAYS);
  assert.ok(reads.some(([what]) => what === 'state.json'));
  assert.deepEqual(
    reads.filter(([, held]) => !held),
    [],
  );
});
