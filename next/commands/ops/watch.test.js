/**
 * The watch op (F-157 D5; F-225 D10): `bl-next watch <id> --from-start` through `dispatch` gives
 * `watchItem`'s records, the first session from its start, and each kind of record, with its
 * level, fits the op's schema; `engine/watch.test.js` covers the watch itself.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkValue } from '../../config/check.js';
import { runChild } from '../../lib/child.js';
import { watchItem } from '../../engine/watch.js';
import { historyRecord, inBox, runId, withRecorder } from '../../lib/command-history.js';
import { FOLLOW_LAST } from '../../lib/follow.js';
import { itemLockPath, sessionLockPath } from '../../lib/lock.js';
import { historyLineFaults } from '../../store/history.js';
import { storeWrite } from '../../store/write.js';
import { createItems, engineBacklog } from '../../test/helpers/engine-backlog.js';
import { sayInTranscript, withoutAt } from '../../test/helpers/follow.js';
import { holdLock } from '../../test/helpers/hold-lock.js';
import { mkTempDir } from '../../test/helpers/tempdir.js';
import { waitUntil } from '../../test/helpers/wait-until.js';
import { dispatch } from '../dispatch.js';
import { OPS } from './index.js';
import { watch } from './watch.js';

test("the op's mock gives each kind of record of its run, held and the end, on any date", async () => {
  const { default: mock } = await import('../../test/mocks/watch.js');
  const kinds = [];
  for await (const record of watchItem(mock.ctx, mock.argv[0], { fromStart: true, pollMs: 20 }))
    kinds.push(record.kind);
  assert.deepEqual(kinds, ['box_start', 'command_start', 'message', 'command_end', 'box_end', 'held', 'end']);
});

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
    await waitUntil(() => (seen.length > texts.length + 1 ? true : undefined), 'every event');
  } finally {
    lock.release();
  }
  await done;
  assert.deepEqual(withoutAt(seen), [
    { kind: 'held', level: 1, held: 'waiting: refine' },
    { kind: 'box', level: 2, box: 'refine', profile: 'worker', session: 's' },
    ...texts.map((text) => ({ kind: 'text', level: 2, text })),
    { kind: 'end', level: 1, run: 'waiting: refine' },
  ]);
});

test('each kind of watch record, with its level, fits the schema of the op, and a record without its level does not', () => {
  const at = '2026-12-16T10:00:00.000Z';
  const id = '2026-12-16T10:00:00.000Z-4242-00';
  const took = { ms: 291000, took: '4m 51s' };
  const records = [
    { kind: 'box_start', level: 1, entered: 'merge_unit/merge', at },
    { kind: 'box_end', level: 1, left: 'merge_unit/merge', at, outcome: 'success', ...took },
    { kind: 'box_end', level: 1, left: 'merge', at, outcome: 'crash', ...took, note: 'merge: it broke' },
    { kind: 'held', level: 1, held: 'gated before: merge' },
    { kind: 'child_start', level: 1, started: 'S-2', at, child: 'S-2' },
    {
      kind: 'child_end',
      level: 1,
      ended: 'S-2',
      at,
      child: 'S-2',
      status: 'implemented',
      run_state: 'idle',
      exit: 0,
      signal: null,
    },
    {
      kind: 'child_end',
      level: 1,
      ended: 'S-3',
      at,
      child: 'S-3',
      status: 'draft',
      run_state: 'waiting: hold',
      exit: null,
      signal: 'SIGTERM',
    },
    { kind: 'end', level: 1, run: 'idle' },
    { kind: 'box', level: 2, box: 'implement', profile: 'worker', session: 's' },
    { kind: 'text', level: 2, at, text: 'working' },
    { kind: 'tool', level: 2, at, tool: 'Bash', summary: 'npm test' },
    { kind: 'command_start', level: 2, command: 'git push origin main', at, id, cwd: '/w' },
    {
      kind: 'command_end',
      level: 2,
      exited: 'exit 0',
      at,
      id,
      command_line: 'git push',
      exit: 0,
      signal: null,
      ...took,
    },
    {
      kind: 'command_end',
      level: 2,
      exited: 'signal SIGTERM',
      at,
      id,
      command_line: 'make',
      exit: null,
      signal: 'SIGTERM',
      ...took,
    },
    { kind: 'message', level: 2, message: 'bl: pushed 976c7c5fc90d to main', at },
    { kind: 'output', level: 3, output: { id, stream: 'stderr', text: '' } },
    { kind: 'output', level: 3, output: { id, stream: 'stdout', text: 'ok 1 - it works' } },
    { kind: 'tool', level: 2, at, tool: 'Bash', summary: 'npm test', call: 'toolu_1' },
    {
      kind: 'result',
      level: 3,
      at,
      result: { call: 'toolu_1', tool: 'Bash', summary: 'npm test', text: 'ok 1 - one\nok 2 - two\n[image]\n' },
    },
  ];
  for (const record of records) assert.deepEqual(checkValue(watch.schema, record), [], record.kind);
  const { level: _level, ...noLevel } = records[0];
  assert.notDeepEqual(checkValue(watch.schema, noLevel), []);
  const output = { kind: 'output', level: 3, output: { id, stream: 'stdin', text: 'x' } };
  assert.notDeepEqual(checkValue(watch.schema, output), [], 'a stream other than stdout and stderr');
  const { summary: _summary, ...unnamed } = /** @type {any} */ (records.at(-1)).result;
  const result = { kind: 'result', level: 3, at, result: unnamed };
  assert.notDeepEqual(checkValue(watch.schema, result), [], 'a result that does not name its call by tool and summary');
});

for (const [flags, shows] of /** @type {const} */ ([
  [[], false],
  [['-v'], true],
  [['-vv'], true],
  [['--verbose'], true],
])) {
  test(`bl-next watch <id> --from-start ${flags.join(' ') || 'with no flag'} gives ${shows ? 'the output of each command' : 'no output record'}`, async () => {
    const ctx = engineBacklog({}, undefined, undefined, {
      'config/commands.yaml': 'watch: { op: watch, help: follow the run of an item }\n',
    });
    const [id] = await createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'active: build' } }]);
    const recorder = { backlogDir: ctx.backlogDir, keepDays: 14, bl: ['bl', 'run'], check: historyLineFaults };
    // The lock first: the watch takes a run as the holder's only when it is newer than the lock.
    const lock = holdLock(itemLockPath(ctx.backlogDir, id));
    const run = runId();
    const box = { run, item: id, box: 'build' };
    withRecorder(recorder, () => {
      historyRecord({ kind: 'run_start', run, item: id });
      historyRecord({ kind: 'box_start', ...box });
      inBox(box, () => runChild('sh', ['-c', 'echo out; echo err >&2'], { cwd: ctx.backlogDir }));
      historyRecord({ kind: 'box_end', ...box, outcome: 'success', ms: 5 });
    });
    /** @type {any[]} */
    const seen = [];
    let done;
    try {
      const watching = /** @type {import('../dispatch.js').Run} */ (
        await dispatch(['watch', id, '--from-start', ...flags], { ...ctx, ops: OPS })
      );
      done = (async () => {
        for await (const record of /** @type {AsyncIterable<any>} */ (watching.result)) seen.push(record);
      })();
      await waitUntil(() => (seen.some((r) => r.kind === 'box_end') ? true : undefined), 'the end of the box');
    } finally {
      lock.release();
    }
    await done;
    for (const record of seen) assert.deepEqual(checkValue(watch.schema, record), [], record.kind);
    const command = seen[1].id;
    const outputs = shows
      ? [
          { kind: 'output', level: 3, output: { id: command, stream: 'stdout', text: 'out' } },
          { kind: 'output', level: 3, output: { id: command, stream: 'stderr', text: 'err' } },
        ]
      : [];
    const sorted = (/** @type {any[]} */ list) => list.map((r) => JSON.stringify(r)).sort();
    assert.deepEqual(
      seen.map((r) => r.kind),
      ['box_start', 'command_start', ...outputs.map(() => 'output'), 'command_end', 'box_end', 'end'],
    );
    assert.deepEqual(sorted(seen.filter((r) => r.kind === 'output')), sorted(outputs));
  });
}
