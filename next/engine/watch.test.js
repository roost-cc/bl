/**
 * `watchItem` (F-157 D5; F-225 D10, D11, D13, Decisions A5 and A8): the box
 * record of each session that `state.json` names, the session's events from a
 * fake `claude` transcript or a fake `codex` session's event file, the end
 * when no process holds the item, and a follow that throws. Then the run's
 * records in the command history: its boxes, commands and messages, the start
 * rule, `held`, a run across midnight, a killed holder and a torn line, and a
 * real run of the runner. The test holds the item lock or the session lock as
 * another process would (`holdLock`), and writes `state.json`, the
 * transcripts and the day files of the history while the watch polls.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { runChild, runLongChild } from '../lib/child.js';
import { holderOf } from '../lib/kernel-lock.js';
import {
  historyRecord,
  inBox,
  outputBase,
  outputFiles,
  progress,
  runId,
  withRecorder,
} from '../lib/command-history.js';
import { itemLockPath, sessionLockPath } from '../lib/lock.js';
import { FOLLOW_LAST } from '../lib/follow.js';
import { historyLineFaults } from '../store/history.js';
import { existingItem } from '../store/items.js';
import { LOG, readJsonl } from '../store/jsonl.js';
import { storeWrite } from '../store/write.js';
import { replaceBuiltin } from '../test/helpers/dir-reads.js';
import { createItems, definedSteps, engineBacklog } from '../test/helpers/engine-backlog.js';
import { UTOP_STEPS } from '../test/helpers/flow-fixture.js';
import { appendToTranscript, codexSessionEnded, sayInTranscript, withoutAt } from '../test/helpers/follow.js';
import { commitFile, git, initRepo } from '../test/helpers/git.js';
import { holdLock } from '../test/helpers/hold-lock.js';
import { spawnToFiles } from '../test/helpers/spawn-files.js';
import { stderrOfAsync } from '../test/helpers/streams.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { waitUntil } from '../test/helpers/wait-until.js';
import { runFlow } from './runner.js';
import { WATCH_POLL_MS, commandLine, took, watchItem } from './watch.js';

const POLL_MS = 20;

/** A backlog with one draft story and a `claude` profile `worker` whose config dir is a temporary one. */
async function watchBacklog(flows = {}) {
  const env = { CLAUDE_CONFIG_DIR: mkTempDir('bl-watch-claude-') };
  const ctx = engineBacklog(flows, undefined, undefined, {
    'config/agents.yaml': `worker: { adapter: claude, env: ${JSON.stringify(env)} }\n`,
  });
  const [id] = await createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'idle' } }]);
  /** Append one assistant message per text to the transcript of the session `session`. */
  const say = (/** @type {string} */ session, /** @type {string[]} */ texts) =>
    sayInTranscript(env, ctx.backlogDir, session, texts);
  /** Write the run state `run` of the story, with the session `session` of the profile `profile`. */
  const setState = (/** @type {string} */ run, /** @type {string|null} */ session = null, profile = 'worker') => {
    const box = run.slice(run.indexOf(': ') + 2);
    const extra = session === null ? {} : { session: { box, profile, id: session } };
    return storeWrite(ctx, { message: 'chore: state' }, (w) => w.state(id, { status: 'draft', run, ...extra }));
  };
  return { ctx, id, env, say, setState };
}

/** Run the watch in the background: `seen` holds each record without `at`, `until(n)` waits for `n`. */
function watching(
  /** @type {any} */ ctx,
  /** @type {string} */ id,
  /** @type {{ fromStart?: boolean, verbose?: number, pollMs?: number }} */ options = {},
) {
  /** @type {any[]} */
  const seen = [];
  const done = (async () => {
    for await (const record of watchItem(ctx, id, { pollMs: POLL_MS, ...options })) seen.push(...withoutAt([record]));
  })();
  const until = (/** @type {number} */ n) => waitUntil(() => (seen.length >= n ? true : undefined), `${n} records`);
  return { seen, done, until };
}

/**
 * Hold the item lock of `id` as another process would.
 * @param {any} ctx
 * @param {string} id
 */
const holdItem = (ctx, id) => holdLock(itemLockPath(ctx.backlogDir, id));

/** Let the watch poll a few times. */
const polls = (n = 5) => new Promise((resolve) => setTimeout(resolve, POLL_MS * n));

const texts = (/** @type {string} */ prefix, /** @type {number} */ n) =>
  Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`);
const said = (/** @type {string[]} */ list) => list.map((text) => ({ kind: 'text', level: 2, text }));
const boxOf = (/** @type {string} */ box, /** @type {string} */ session, profile = 'worker') => ({
  kind: 'box',
  level: 2,
  box,
  profile,
  session,
});
const ended = (/** @type {string} */ run) => ({ kind: 'end', level: 1, run });

test('a held item gives a box record per session, the last FOLLOW_LAST events of the first, every event of a later one, and the end', async () => {
  const { ctx, id, say, setState } = await watchBacklog();
  const first = texts('one', FOLLOW_LAST + 5);
  say('sess-1', first);
  await setState('active: refine', 'sess-1');
  const lock = holdItem(ctx, id);
  const watch = watching(ctx, id);
  try {
    await watch.until(1 + FOLLOW_LAST);
    say('sess-1', ['one more']);
    await watch.until(2 + FOLLOW_LAST);
    // A second session of the item, whose transcript already holds two messages.
    say('sess-2', ['two 1', 'two 2']);
    await setState('active: refine', 'sess-2');
    await watch.until(5 + FOLLOW_LAST);
    say('sess-2', ['two 3']);
  } finally {
    lock.release();
  }
  await watch.done;
  assert.deepEqual(watch.seen, [
    boxOf('refine', 'sess-1'),
    ...said(first.slice(-FOLLOW_LAST)),
    ...said(['one more']),
    boxOf('refine', 'sess-2'),
    ...said(['two 1', 'two 2', 'two 3']),
    ended('interrupted: refine'),
  ]);
});

test('--from-start gives the first session from its start; a watch that starts while the run waits gives held first', async () => {
  const { ctx, id, say, setState } = await watchBacklog();
  const first = texts('one', FOLLOW_LAST + 5);
  say('sess-1', first);
  await setState('waiting: refine', 'sess-1');
  const lock = holdLock(sessionLockPath(ctx.backlogDir, id));
  const watch = watching(ctx, id, { fromStart: true });
  try {
    await watch.until(2 + first.length);
  } finally {
    lock.release();
  }
  await watch.done;
  assert.deepEqual(watch.seen, [
    { kind: 'held', level: 1, held: 'waiting: refine' },
    boxOf('refine', 'sess-1'),
    ...said(first),
    ended('waiting: refine'),
  ]);
});

test('an item that no process holds at the start gives only the end record', async () => {
  const { ctx, id, say, setState } = await watchBacklog();
  say('sess-1', ['one']);
  await setState('waiting: refine', 'sess-1');
  const records = await Array.fromAsync(watchItem(ctx, id, { pollMs: POLL_MS }));
  assert.deepEqual(records, [ended('waiting: refine')]);
});

for (const [name, verbose] of /** @type {const} */ ([
  ['-v', 1],
  ['no flag', 0],
])) {
  test(`with ${name}, a session's tool call ${verbose ? 'carries its id and its result follows, at level 3' : 'gives no result, as before'}`, async () => {
    const { ctx, id, env, setState } = await watchBacklog();
    const call = { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } };
    appendToTranscript(env, ctx.backlogDir, 'sess-1', 'assistant', [call]);
    appendToTranscript(env, ctx.backlogDir, 'sess-1', 'user', [
      { type: 'tool_result', tool_use_id: 't1', content: 'a\nb' },
    ]);
    await setState('active: refine', 'sess-1');
    const lock = holdItem(ctx, id);
    const watch = watching(ctx, id, { verbose });
    try {
      await watch.until(verbose ? 3 : 2);
      await polls();
    } finally {
      lock.release();
    }
    await watch.done;
    const tool = { kind: 'tool', level: 2, tool: 'Bash', summary: 'ls' };
    const result = { kind: 'result', level: 3, result: { call: 't1', tool: 'Bash', summary: 'ls', text: 'a\nb' } };
    assert.deepEqual(watch.seen, [
      boxOf('refine', 'sess-1'),
      ...(verbose ? [{ ...tool, call: 't1' }, result] : [tool]),
      ended('interrupted: refine'),
    ]);
  });
}

test('a session that starts and ends between two polls is still given, before the end', async () => {
  const { ctx, id, say, setState } = await watchBacklog();
  const lock = holdItem(ctx, id);
  const watch = watching(ctx, id);
  try {
    await polls(3);
    say('sess-1', ['quick']);
    await setState('active: refine', 'sess-1');
  } finally {
    lock.release();
  }
  await watch.done;
  assert.deepEqual(watch.seen, [boxOf('refine', 'sess-1'), ...said(['quick']), ended('interrupted: refine')]);
});

test('watchItem stops the follow when state.json clears the session, and follows a later session from its start (F-157 review 1)', async () => {
  const { ctx, id, say, setState } = await watchBacklog();
  say('sess-1', ['before']);
  await setState('active: refine', 'sess-1');
  const lock = holdItem(ctx, id);
  const watch = watching(ctx, id);
  try {
    await watch.until(2);
    // Cleared: the follow ends, so a later message of the cleared session is not given.
    await setState('active: refine', null);
    await polls();
    say('sess-1', ['after clear']);
    await polls();
    // A later session after the gap, at another box, whose transcript already holds a message.
    say('sess-2', ['two 1']);
    await setState('active: implement', 'sess-2');
    await watch.until(4);
    // A change of box with a new session, with no gap.
    say('sess-3', ['three 1']);
    await setState('active: review', 'sess-3');
    await watch.until(6);
  } finally {
    lock.release();
  }
  await watch.done;
  assert.deepEqual(watch.seen, [
    boxOf('refine', 'sess-1'),
    ...said(['before']),
    boxOf('implement', 'sess-2'),
    ...said(['two 1']),
    boxOf('review', 'sess-3'),
    ...said(['three 1']),
    ended('interrupted: review'),
  ]);
});

// F-157 review 1, Must fix 4 (Decision A4): a headless codex session's events outlive its session directory.
for (const [name, exit] of /** @type {const} */ ([
  ['succeeds', 0],
  ['fails', 2],
])) {
  test(`watchItem_keeps_codex_events_when_session_directory_is_removed_before_poll: a session that ${name}, then the item's next session`, async () => {
    const ctx = engineBacklog({}, undefined, undefined, { 'config/agents.yaml': 'worker: { adapter: codex }\n' });
    const [id] = await createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'idle' } }]);
    const setState = (/** @type {string} */ box, /** @type {string} */ session) =>
      storeWrite(ctx, { message: 'chore: state' }, (w) =>
        w.state(id, { status: 'draft', run: `active: ${box}`, session: { box, profile: 'worker', id: session } }),
      );
    const lock = holdItem(ctx, id);
    const watch = watching(ctx, id);
    try {
      // Each session ends, and its directory is gone, before state.json names it.
      const first = { thread: 'thread-1', texts: ['one 1', 'one 2'], exit };
      await setState('refine', await codexSessionEnded(ctx.backlogDir, id, first));
      await watch.until(3);
      // The next session appends to the event file while the watch still follows thread-1.
      const next = { thread: 'thread-2', texts: ['two 1'], exit };
      await setState('implement', await codexSessionEnded(ctx.backlogDir, id, next));
      await watch.until(5);
    } finally {
      lock.release();
    }
    await watch.done;
    assert.deepEqual(watch.seen, [
      boxOf('refine', 'thread-1'),
      ...said(['one 1', 'one 2']),
      boxOf('implement', 'thread-2'),
      ...said(['two 1']),
      ended('interrupted: implement'),
    ]);
  });
}

test('a follow that throws gives one warning line, and the watch goes on to the next session', async () => {
  const { ctx, id, say, setState } = await watchBacklog();
  await setState('active: refine', 'sess-0', 'gone');
  const lock = holdItem(ctx, id);
  const { chunks } = await stderrOfAsync(async () => {
    const watch = watching(ctx, id);
    try {
      await watch.until(1);
      say('sess-1', ['after']);
      await setState('active: refine', 'sess-1');
      await watch.until(3);
    } finally {
      lock.release();
    }
    await watch.done;
    assert.deepEqual(watch.seen, [
      boxOf('refine', 'sess-0', 'gone'),
      boxOf('refine', 'sess-1'),
      ...said(['after']),
      ended('interrupted: refine'),
    ]);
  });
  assert.deepEqual(chunks, [
    'warning: cannot follow the gone session sess-0: the profile gone is not in config/agents.yaml\n',
  ]);
});

test('an item the backlog does not have is an error', async () => {
  const { ctx } = await watchBacklog();
  await assert.rejects(Array.fromAsync(watchItem(ctx, 'S-99')), { message: 'there is no item S-99 in the backlog' });
});

// ---- the run's records in the command history (F-225 D10, D11, D13, Decisions A5 and A8) ----

const DAY = '2026-12-16';
const NEXT_DAY = '2026-12-17';

/**
 * Write history records for the item `item`, as the runner and the recorder write them, into the
 * day files of `backlogDir`. Each builder gives a record of the run `run`; `append(day, ...lines)`
 * appends records, or raw text for a torn line, to the day file `day`.
 * @param {string} backlogDir
 * @param {string} item
 */
function history(backlogDir, item) {
  let n = 0;
  /** A new command id, in the form of the recorder's. */
  const nextId = () => `${DAY}T10:00:${String(n).padStart(2, '0')}.000Z-4242-${String(n++).padStart(2, '0')}`;
  const at = `${DAY}T10:00:00.000Z`;
  return {
    /** @param {string} day @param {...(object|string)} lines */
    append: (day, ...lines) => {
      const dir = join(backlogDir, '.bl', 'history');
      mkdirSync(dir, { recursive: true });
      const text = lines.map((line) => (typeof line === 'string' ? line : `${JSON.stringify(line)}\n`)).join('');
      appendFileSync(join(dir, `${day}.jsonl`), text);
    },
    runStart: (/** @type {string} */ run, other = item) => ({ kind: 'run_start', at, run, item: other }),
    boxStart: (/** @type {string} */ run, /** @type {string} */ box, other = item) => ({
      kind: 'box_start',
      at,
      run,
      item: other,
      box,
    }),
    boxEnd: (/** @type {string} */ run, /** @type {string} */ box, outcome = 'success', ms = 1500) => ({
      kind: 'box_end',
      at,
      run,
      item,
      box,
      outcome,
      ms,
    }),
    message: (/** @type {string} */ run, /** @type {string} */ box, /** @type {string} */ text) => ({
      kind: 'message',
      at,
      run,
      item,
      box,
      text,
    }),
    /** A command start, with the box `{ run, item, box }` or none, and its end line. */
    command: (/** @type {string[]} */ argv, /** @type {{ run: string, item?: string, box: string }|null} */ box) => {
      const id = nextId();
      return {
        id,
        start: { kind: 'command_start', at: id.slice(0, 24), id, cwd: '/w', argv, ...(box && { item, ...box }) },
        end: (exit = 0, ms = 2000) => ({ id, bl: ['bl', 'run'], cwd: '/w', argv, exit, signal: null, ms }),
      };
    },
  };
}

// The runs of the item lock's holder, in the form of a run id.
const RUN_1 = `${DAY}T09:00:00.000Z-${process.pid}-00`;
const RUN_2 = `${DAY}T09:30:00.000Z-${process.pid}-00`;
/** A run of an earlier process, which holds the item lock no longer. */
const EARLIER_RUN = `${DAY}T08:00:00.000Z-4242-00`;

/** The watch records of a command and its end, as the history above writes them. */
const started = (/** @type {{ id: string, start: any }} */ c) => ({
  kind: 'command_start',
  level: 2,
  command: commandLine(c.start.argv),
  id: c.id,
  cwd: '/w',
});
const exited = (/** @type {{ id: string, start: any }} */ c, exit = 0, ms = 2000) => ({
  kind: 'command_end',
  level: 2,
  exited: `exit ${exit}`,
  id: c.id,
  command_line: commandLine(c.start.argv),
  exit,
  signal: null,
  ms,
  took: took(ms),
});
const entered = (/** @type {string} */ box) => ({ kind: 'box_start', level: 1, entered: box });
const left = (/** @type {string} */ box, outcome = 'success', ms = 1500) => ({
  kind: 'box_end',
  level: 1,
  left: box,
  outcome,
  ms,
  took: took(ms),
});
const reported = (/** @type {string} */ message) => ({ kind: 'message', level: 2, message });

test('took and commandLine word a wall time and a recorded command', () => {
  assert.deepEqual([400, 12_340, 291_000, 3_723_000].map(took), ['0.4s', '12.3s', '4m 51s', '1h 2m 3s']);
  assert.equal(commandLine(['sh', '-c', 'npm test && echo ok']), 'npm test && echo ok');
  assert.equal(commandLine(['git', 'commit', '-m', "it's done"]), `git commit -m 'it'\\''s done'`);
});

test("the watch gives the boxes, commands and messages of the run as they are written; a box shorter than one poll is given; a command with no box, or of another item's box, is not", async () => {
  const { ctx, id, setState } = await watchBacklog();
  const h = history(ctx.backlogDir, id);
  await setState('active: build');
  const lock = holdItem(ctx, id);
  h.append(DAY, h.runStart(RUN_1));
  const watch = watching(ctx, id, { pollMs: 200 });
  const inBuild = { run: RUN_1, box: 'build' };
  const push = h.command(['git', 'push', 'origin', 'main'], inBuild);
  const bookkeeping = h.command(['git', 'commit', '-q'], null);
  const others = h.command(['make'], { run: RUN_1, item: 'S-9', box: 'build' });
  try {
    await polls(3);
    h.append(DAY, h.boxStart(RUN_1, 'build'), push.start, bookkeeping.start, others.start);
    await watch.until(2);
    h.append(DAY, bookkeeping.end(), others.end(), h.message(RUN_1, 'build', 'bl: pushed'), push.end(1));
    await watch.until(4);
    // A whole box between two polls of 200 ms.
    h.append(DAY, h.boxEnd(RUN_1, 'build', 'failure'), h.boxStart(RUN_1, 'fix'), h.boxEnd(RUN_1, 'fix', 'success', 30));
    await watch.until(7);
  } finally {
    lock.release();
  }
  await watch.done;
  assert.deepEqual(watch.seen, [
    entered('build'),
    started(push),
    reported('bl: pushed'),
    exited(push, 1),
    left('build', 'failure'),
    entered('fix'),
    left('fix', 'success', 30),
    ended('interrupted: build'),
  ]);
});

test("two children that run at once give a child_start and a child_end each, with the child's id; nothing else of a child is given", async () => {
  const { ctx, id, setState } = await watchBacklog();
  const h = history(ctx.backlogDir, id);
  await setState('active: children');
  const lock = holdItem(ctx, id);
  h.append(DAY, h.runStart(RUN_1));
  const watch = watching(ctx, id);
  const inChildren = { run: RUN_1, item: id, box: 'children' };
  const child = (/** @type {string} */ c) => ({
    kind: 'child_start',
    at: `${DAY}T10:00:00.000Z`,
    ...inChildren,
    child: c,
  });
  const childEnd = (/** @type {string} */ c, /** @type {number|null} */ exit, /** @type {string|null} */ signal) => ({
    ...child(c),
    kind: 'child_end',
    status: 'implemented',
    run_state: 'idle',
    exit,
    signal,
  });
  // The bl-child commands run outside the box, and each child's own run names the child.
  const blChild = (/** @type {string} */ c) => h.command(['node', 'bl-child', id, 'run', c], null);
  const [one, two] = [blChild('S-2'), blChild('S-3')];
  const childRun = `${DAY}T10:00:01.000Z-4243-00`;
  try {
    h.append(DAY, h.boxStart(RUN_1, 'children'), child('S-2'), one.start, child('S-3'), two.start);
    h.append(DAY, h.runStart(childRun, 'S-2'), h.boxStart(childRun, 'prepare', 'S-2'));
    await watch.until(3);
    h.append(DAY, two.end(0), childEnd('S-3', 0, null), one.end(null), childEnd('S-2', null, 'SIGTERM'));
    h.append(DAY, h.boxEnd(RUN_1, 'children'));
    await watch.until(6);
  } finally {
    lock.release();
  }
  await watch.done;
  const started = (/** @type {string} */ c) => ({ kind: 'child_start', level: 1, started: c, child: c });
  const ended = (/** @type {string} */ c, /** @type {number|null} */ exit, /** @type {string|null} */ signal) => ({
    kind: 'child_end',
    level: 1,
    ended: c,
    child: c,
    status: 'implemented',
    run_state: 'idle',
    exit,
    signal,
  });
  assert.deepEqual(watch.seen, [
    entered('children'),
    started('S-2'),
    started('S-3'),
    ended('S-3', 0, null),
    ended('S-2', null, 'SIGTERM'),
    left('children'),
    { kind: 'end', level: 1, run: 'interrupted: children' },
  ]);
});

test('a watch that starts in the middle of a box gives that box so far, then live records; --from-start gives the current run from its first box and nothing of an earlier run', async () => {
  const { ctx, id, setState } = await watchBacklog();
  const h = history(ctx.backlogDir, id);
  const earlier = h.command(['make', 'old'], { run: RUN_1, box: 'build' });
  const before = h.command(['make', 'one'], { run: RUN_2, box: 'build' });
  const running = h.command(['make', 'two'], { run: RUN_2, box: 'test' });
  h.append(
    DAY,
    h.runStart(RUN_1),
    h.boxStart(RUN_1, 'build'),
    earlier.start,
    earlier.end(),
    h.boxEnd(RUN_1, 'build'),
    h.runStart(RUN_2),
    h.boxStart(RUN_2, 'build'),
    before.start,
    before.end(),
    h.boxEnd(RUN_2, 'build'),
    h.boxStart(RUN_2, 'test'),
    h.message(RUN_2, 'test', 'testing'),
    running.start,
  );
  await setState('active: test');
  const lock = holdItem(ctx, id);
  const current = watching(ctx, id);
  const fromStart = watching(ctx, id, { fromStart: true });
  try {
    await current.until(3);
    await fromStart.until(7);
    h.append(DAY, running.end(), h.boxEnd(RUN_2, 'test'));
    await current.until(5);
    await fromStart.until(9);
  } finally {
    lock.release();
  }
  await Promise.all([current.done, fromStart.done]);
  const tail = [entered('test'), reported('testing'), started(running), exited(running), left('test')];
  assert.deepEqual(current.seen, [...tail, ended('interrupted: test')]);
  assert.deepEqual(fromStart.seen, [
    entered('build'),
    started(before),
    exited(before),
    left('build'),
    ...tail,
    ended('interrupted: test'),
  ]);
});

for (const [name, writeRunStart] of [
  ['wrote its run_start', true],
  ['could not write its run_start (F-225 D13)', false],
]) {
  test(`the current run is the run of the newest record of the item (Decision A13): for a holder that ${name}, a watch that joins after a command_start gives its box so far, and --from-start gives its run and nothing of an earlier run`, async () => {
    const { ctx, id, setState } = await watchBacklog();
    const h = history(ctx.backlogDir, id);
    const make = h.command(['make'], { run: RUN_1, box: 'build' });
    h.append(DAY, h.runStart(EARLIER_RUN), h.boxStart(EARLIER_RUN, 'old'), h.boxEnd(EARLIER_RUN, 'old'));
    h.append(
      DAY,
      ...(writeRunStart ? [h.runStart(RUN_1)] : []),
      h.boxStart(RUN_1, 'build'),
      make.start,
      h.message(RUN_1, 'build', 'building'),
    );
    await setState('active: build');
    const lock = holdItem(ctx, id);
    const current = watching(ctx, id);
    const fromStart = watching(ctx, id, { fromStart: true });
    try {
      await current.until(3);
      await fromStart.until(3);
      h.append(DAY, make.end(), h.boxEnd(RUN_1, 'build'));
      await current.until(5);
      await fromStart.until(5);
    } finally {
      lock.release();
    }
    await Promise.all([current.done, fromStart.done]);
    const run = [entered('build'), started(make), reported('building'), exited(make), left('build')];
    assert.deepEqual(current.seen, [...run, ended('interrupted: build')]);
    assert.deepEqual(fromStart.seen, [...run, ended('interrupted: build')]);
  });

  test(`a --from-start watch that starts after a holder took the item lock and before its first record gives the earlier run first, then the holder's run, for a holder that ${name} (the window that Decision A13 accepts)`, async () => {
    const { ctx, id, setState } = await watchBacklog();
    const h = history(ctx.backlogDir, id);
    h.append(DAY, h.runStart(EARLIER_RUN), h.boxStart(EARLIER_RUN, 'old'), h.boxEnd(EARLIER_RUN, 'old'));
    await setState('active: build');
    const lock = holdItem(ctx, id);
    const watch = watching(ctx, id, { fromStart: true });
    try {
      await watch.until(2);
      const records = [h.boxStart(RUN_1, 'build'), h.message(RUN_1, 'build', 'building'), h.boxEnd(RUN_1, 'build')];
      h.append(DAY, ...(writeRunStart ? [h.runStart(RUN_1)] : []), ...records);
      await watch.until(5);
    } finally {
      lock.release();
    }
    await watch.done;
    assert.deepEqual(watch.seen, [
      entered('old'),
      left('old'),
      entered('build'),
      reported('building'),
      left('build'),
      ended('interrupted: build'),
    ]);
  });
}

test("a box_end while state.json still names the box's session gives the session's last events first, and the watch does not follow that session again", async () => {
  const { ctx, id, say, setState } = await watchBacklog();
  const h = history(ctx.backlogDir, id);
  h.append(DAY, h.runStart(RUN_1), h.boxStart(RUN_1, 'refine'));
  say('sess-1', ['one']);
  await setState('active: refine', 'sess-1');
  const lock = holdItem(ctx, id);
  const watch = watching(ctx, id);
  try {
    await watch.until(3);
    say('sess-1', ['late']);
    h.append(DAY, h.boxEnd(RUN_1, 'refine'));
    await watch.until(5);
    say('sess-1', ['after end']);
    await polls();
  } finally {
    lock.release();
  }
  await watch.done;
  assert.deepEqual(watch.seen, [
    entered('refine'),
    boxOf('refine', 'sess-1'),
    ...said(['one', 'late']),
    left('refine'),
    ended('interrupted: refine'),
  ]);
});

test('--from-start gives the session of a box that ended before the watch, before its box_end, while state.json still names it', async () => {
  const { ctx, id, say, setState } = await watchBacklog();
  const h = history(ctx.backlogDir, id);
  h.append(DAY, h.runStart(RUN_1), h.boxStart(RUN_1, 'refine'), h.boxEnd(RUN_1, 'refine'));
  say('sess-1', ['one', 'two']);
  await setState('active: refine', 'sess-1');
  const lock = holdItem(ctx, id);
  const watch = watching(ctx, id, { fromStart: true });
  try {
    await watch.until(5);
    say('sess-1', ['after end']);
    await polls();
  } finally {
    lock.release();
  }
  await watch.done;
  assert.deepEqual(watch.seen, [
    entered('refine'),
    boxOf('refine', 'sess-1'),
    ...said(['one', 'two']),
    left('refine'),
    ended('interrupted: refine'),
  ]);
});

test('a watch that starts between two boxes gives only what comes later', async () => {
  const { ctx, id, setState } = await watchBacklog();
  const h = history(ctx.backlogDir, id);
  h.append(DAY, h.runStart(RUN_1), h.boxStart(RUN_1, 'build'), h.boxEnd(RUN_1, 'build'));
  await setState('active: test');
  const lock = holdItem(ctx, id);
  const watch = watching(ctx, id);
  try {
    await polls(3);
    h.append(DAY, h.boxStart(RUN_1, 'test'));
    await watch.until(1);
  } finally {
    lock.release();
  }
  await watch.done;
  assert.deepEqual(watch.seen, [entered('test'), ended('interrupted: test')]);
});

for (const [name, held] of [
  ['a wait box', 'waiting: wait_merge'],
  ['a status gate', 'gated: done'],
  ['a step gate', 'gated before: merge'],
]) {
  test(`at ${name}, the watch gives one held record after the box_end before it, and none again while the run state stays`, async () => {
    const { ctx, id, setState } = await watchBacklog();
    const h = history(ctx.backlogDir, id);
    h.append(DAY, h.runStart(RUN_1), h.boxStart(RUN_1, 'close'));
    await setState('active: close');
    const lock = holdItem(ctx, id);
    const watch = watching(ctx, id);
    try {
      await watch.until(1);
      // The run state is held before the box_end is written: the held record waits for it.
      await setState(held);
      await polls();
      assert.deepEqual(watch.seen, [entered('close')]);
      h.append(DAY, h.boxEnd(RUN_1, 'close'));
      await watch.until(3);
      await polls();
    } finally {
      lock.release();
    }
    await watch.done;
    assert.deepEqual(watch.seen, [entered('close'), left('close'), { kind: 'held', level: 1, held }, ended(held)]);
  });
}

test('at a step gate, the session that state.json keeps for the resume does not run: the watch gives held, and none of its events (S-2136)', async () => {
  const { ctx, id, say, setState } = await watchBacklog();
  say('sess-old', ['old 1', 'old 2']);
  await setState('gated before: merge', 'sess-old');
  const lock = holdItem(ctx, id);
  const watch = watching(ctx, id);
  try {
    await watch.until(1);
    await polls();
  } finally {
    lock.release();
  }
  await watch.done;
  const held = 'gated before: merge';
  assert.deepEqual(watch.seen, [{ kind: 'held', level: 1, held }, ended(held)]);
});

test('a run that crosses midnight UTC gives the end of a command that started the day before, and the boxes of the new day', async () => {
  const { ctx, id, setState } = await watchBacklog();
  const h = history(ctx.backlogDir, id);
  const push = h.command(['git', 'push'], { run: RUN_1, box: 'merge' });
  h.append(DAY, h.runStart(RUN_1), h.boxStart(RUN_1, 'merge'), push.start);
  await setState('active: merge');
  const lock = holdItem(ctx, id);
  const watch = watching(ctx, id);
  try {
    await watch.until(2);
    h.append(NEXT_DAY, h.message(RUN_1, 'merge', 'bl: pushed'));
    await watch.until(3);
    // The end line goes to the file of the command's start day.
    h.append(DAY, push.end());
    await watch.until(4);
    h.append(NEXT_DAY, h.boxEnd(RUN_1, 'merge'));
    await watch.until(5);
  } finally {
    lock.release();
  }
  await watch.done;
  assert.deepEqual(watch.seen, [
    entered('merge'),
    started(push),
    reported('bl: pushed'),
    exited(push),
    left('merge'),
    ended('interrupted: merge'),
  ]);
});

test('when the holder is killed in the middle of a command, the watch ends with interrupted: <box>', async () => {
  const { ctx, id, setState } = await watchBacklog();
  const h = history(ctx.backlogDir, id);
  const push = h.command(['git', 'push'], { run: RUN_1, box: 'merge' });
  h.append(DAY, h.runStart(RUN_1), h.boxStart(RUN_1, 'merge'), push.start);
  await setState('active: merge');
  const lock = holdItem(ctx, id);
  const watch = watching(ctx, id);
  try {
    await watch.until(2);
  } finally {
    lock.release();
  }
  await watch.done;
  assert.deepEqual(watch.seen, [entered('merge'), started(push), ended('interrupted: merge')]);
});

test('a history line that does not parse is left out, and stderr says how many lines were left out', async () => {
  const { ctx, id, setState } = await watchBacklog();
  const h = history(ctx.backlogDir, id);
  h.append(DAY, h.runStart(RUN_1), h.boxStart(RUN_1, 'build'));
  await setState('active: build');
  const lock = holdItem(ctx, id);
  const { chunks } = await stderrOfAsync(async () => {
    const watch = watching(ctx, id);
    try {
      await watch.until(1);
      // A torn append: the record appended after it joins it, and is lost too.
      h.append(DAY, '{"kind":"message","at', h.message(RUN_1, 'build', 'lost'), 'not json\n');
      h.append(DAY, h.message(RUN_1, 'build', 'kept'));
      await watch.until(2);
    } finally {
      lock.release();
    }
    await watch.done;
    assert.deepEqual(watch.seen, [entered('build'), reported('kept'), ended('interrupted: build')]);
  });
  const path = join(ctx.backlogDir, '.bl', 'history', `${DAY}.jsonl`);
  assert.deepEqual(chunks, [`bl: ${path}: skipped 2 lines that are not JSON\n`]);
});

test('a history line that is JSON but fails the history schema is left out, at the start and in a poll, and stderr says how many', async () => {
  const { ctx, id, setState } = await watchBacklog();
  const h = history(ctx.backlogDir, id);
  const make = h.command(['make'], { run: RUN_1, box: 'build' });
  const { argv, ...noArgv } = h.command(['make', 'two'], { run: RUN_1, box: 'build' }).start;
  const { ms, ...endNoMs } = make.end();
  const { ms: boxMs, ...boxEndNoMs } = h.boxEnd(RUN_1, 'build');
  const { text, ...messageNoText } = h.message(RUN_1, 'build', 'lost');
  // The start search reads a line that is not an object.
  h.append(DAY, 'null\n', h.runStart(RUN_1), h.boxStart(RUN_1, 'build'), make.start);
  await setState('active: build');
  const lock = holdItem(ctx, id);
  const { chunks } = await stderrOfAsync(async () => {
    const watch = watching(ctx, id);
    try {
      await watch.until(2);
      const bad = ['null\n', '42\n', noArgv, endNoMs, boxEndNoMs, messageNoText];
      h.append(DAY, ...bad, make.end(), h.boxEnd(RUN_1, 'build'));
      await watch.until(4);
    } finally {
      lock.release();
    }
    await watch.done;
    const given = [entered('build'), started(make), exited(make), left('build')];
    assert.deepEqual(watch.seen, [...given, ended('interrupted: build')]);
  });
  const path = join(ctx.backlogDir, '.bl', 'history', `${DAY}.jsonl`);
  assert.deepEqual(chunks, [
    `bl: ${path}: skipped 1 line that is not valid by history-line.schema.json\n`,
    `bl: ${path}: skipped 6 lines that are not valid by history-line.schema.json\n`,
  ]);
});

test('for a run of the runner with a code step and an agent step, the watch gives box_start, command_start, command_end, message, box_end and the session records, in order', async () => {
  const env = { CLAUDE_CONFIG_DIR: mkTempDir('bl-watch-claude-') };
  const ctx = engineBacklog({ 'defined-steps.yaml': definedSteps() }, undefined, undefined, {
    'config/agents.yaml': `worker: { adapter: claude, env: ${JSON.stringify(env)} }\n`,
  });
  const [id] = await createItems(ctx, [{ type: 'story', state: { status: 'refined', run: 'idle' } }]);
  /** @type {ReturnType<typeof watching> | null} */
  let watch = null;
  const steps = /** @type {Record<string, (step: any) => Promise<string>>} */ ({
    // A code step: one command of the box, and a progress message.
    prepare: async () => {
      runChild('true', [], { cwd: ctx.backlogDir });
      progress('prepared the worktree');
      return 'success';
    },
    // An agent step: the session that state.json names, whose message the watch gives before the box ends.
    implement: async (step) => {
      await step.session({ profile: 'worker', id: 'sess-1' });
      sayInTranscript(env, ctx.backlogDir, 'sess-1', ['working']);
      await waitUntil(() => (watch?.seen.some((r) => r.text === 'working') ? true : undefined), 'the message');
      return 'success';
    },
  });
  const catalogue = Object.fromEntries(
    Object.entries(UTOP_STEPS).map(([name, step]) => [
      name,
      { ...step, run: async (/** @type {any} */ c) => (steps[c.box] ? steps[c.box](c) : 'success') },
    ]),
  );
  const run = withRecorder(
    { backlogDir: ctx.backlogDir, keepDays: 14, bl: ['bl', 'run'], check: historyLineFaults },
    () => runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue }),
  );
  await waitUntil(() => (holderOf(itemLockPath(ctx.backlogDir, id)) !== null ? true : undefined), 'the item lock');
  watch = watching(ctx, id, { fromStart: true });
  await run;
  await watch.done;
  const seen = watch.seen.map(({ id: _id, cwd: _cwd, ms: _ms, took: _took, ...rest }) => rest);
  const prepare = seen.slice(0, 5);
  assert.deepEqual(prepare, [
    entered('prepare'),
    { kind: 'command_start', level: 2, command: 'true' },
    { kind: 'command_end', level: 2, exited: 'exit 0', command_line: 'true', exit: 0, signal: null },
    reported('prepared the worktree'),
    { kind: 'box_end', level: 1, left: 'prepare', outcome: 'success' },
  ]);
  assert.deepEqual(seen.slice(5, 9), [
    entered('implement'),
    boxOf('implement', 'sess-1'),
    ...said(['working']),
    { kind: 'box_end', level: 1, left: 'implement', outcome: 'success' },
  ]);
  // Every later box gives its start and its end, and no bookkeeping command shows.
  assert.ok(seen.slice(9, -1).every(({ kind }) => kind === 'box_start' || kind === 'box_end'));
  assert.deepEqual(seen.at(-1), ended('idle'));
  // The progress message is in the command history only: the item's log holds the flow's entries.
  const log = readJsonl(ctx, existingItem(ctx, id), LOG);
  assert.deepEqual(
    log.map((entry) => entry.event),
    ['created', 'flow_start', 'flow_end'],
  );
  assert.ok(!JSON.stringify(log).includes('prepared the worktree'));
});

// ---- level 3: a command's output with -v (F-225 D6, D11, Decision A5) ----

/** The watch record of one line of output of the command `id`. */
const printed = (/** @type {string} */ id, /** @type {'stdout'|'stderr'} */ stream, /** @type {string} */ text) => ({
  kind: 'output',
  level: 3,
  output: { id, stream, text },
});

test('with -v, the lines of a running command show within one second, and its last line with no newline comes before its command_end', async () => {
  const { ctx, id, setState } = await watchBacklog();
  const dir = mkTempDir('bl-watch-child-');
  const [wrote, go] = [join(dir, 'wrote'), join(dir, 'go')];
  const script = `echo one; echo two >&2; touch '${wrote}'; while [ ! -e '${go}' ]; do sleep 0.02; done; printf last`;
  const recorder = { backlogDir: ctx.backlogDir, keepDays: 14, bl: ['bl', 'run'], check: historyLineFaults };
  const run = runId();
  const box = { run, item: id, box: 'build' };
  await setState('active: build');
  const lock = holdItem(ctx, id);
  withRecorder(recorder, () => {
    historyRecord({ kind: 'run_start', run, item: id });
    historyRecord({ kind: 'box_start', ...box });
  });
  // The watch reads at its real poll, so the time below is the operator's.
  const watch = watching(ctx, id, { verbose: 1, pollMs: WATCH_POLL_MS });
  // A failed check or a timeout stops the child, which else waits for `go` for ever.
  const stopChild = new AbortController();
  /** @type {Promise<unknown>} */
  let child = Promise.resolve();
  try {
    await watch.until(1);
    const options = { cwd: dir, stdio: /** @type {any} */ (['ignore', 'pipe', 'pipe']), signal: stopChild.signal };
    child = withRecorder(recorder, () => inBox(box, () => runLongChild('sh', ['-c', script], options)));
    await waitUntil(() => (existsSync(wrote) ? true : undefined), 'the first lines of the child');
    const written = Date.now();
    const outputs = () => watch.seen.filter((r) => r.kind === 'output');
    await waitUntil(() => (outputs().length >= 2 ? true : undefined), 'the first lines in the watch');
    const late = Date.now() - written;
    assert.ok(late < 1000, `the first lines showed ${late} ms after the child wrote them`);
    writeFileSync(go, '');
    await child;
    withRecorder(recorder, () => historyRecord({ kind: 'box_end', ...box, outcome: 'success', ms: 5 }));
    await watch.until(7);
  } finally {
    stopChild.abort();
    await child.catch(() => {});
    lock.release();
  }
  await watch.done;
  const command = watch.seen[1].id;
  assert.deepEqual(watch.seen.slice(0, 2), [
    entered('build'),
    { kind: 'command_start', level: 2, command: script, id: command, cwd: dir },
  ]);
  assert.deepEqual(
    watch.seen.slice(2, 4).sort((a, b) => a.output.stream.localeCompare(b.output.stream)),
    [printed(command, 'stderr', 'two'), printed(command, 'stdout', 'one')],
  );
  const { ms: _ms, took: _took, ...end } = watch.seen[5];
  assert.deepEqual(
    [watch.seen[4], end, ...watch.seen.slice(6)],
    [
      printed(command, 'stdout', 'last'),
      { kind: 'command_end', level: 2, exited: 'exit 0', id: command, command_line: script, exit: 0, signal: null },
      left('build', 'success', 5),
      ended('interrupted: build'),
    ],
  );
});

/** A bl process that runs `git push origin main` in a box, as `merge` does: synchronously (`git` in lib/child.js). */
const PUSH = `
import { git } from ${JSON.stringify(new URL('../lib/child.js', import.meta.url).href)};
import { inBox, withRecorder } from ${JSON.stringify(new URL('../lib/command-history.js', import.meta.url).href)};
import { historyLineFaults } from ${JSON.stringify(new URL('../store/history.js', import.meta.url).href)};
const [recorder, box] = [JSON.parse(process.argv[1]), JSON.parse(process.argv[2])];
const pushed = withRecorder({ ...recorder, check: historyLineFaults }, () =>
  inBox(box, () => git(process.argv[3], ['push', 'origin', 'main'])),
);
console.log('exit', pushed.status);
`;

test('with -v, the output of a git hook shows while the synchronous git push of a box still runs (F-225 Acceptance 3)', async () => {
  const { ctx, id, setState } = await watchBacklog();
  const dir = mkTempDir('bl-watch-push-');
  const [repo, origin, hooks, go] = ['repo', 'origin.git', 'hooks', 'go'].map((name) => join(dir, name));
  mkdirSync(repo);
  initRepo(repo);
  commitFile(repo, 'a.txt', 'a\n', 'feat: a');
  mkdirSync(origin);
  git(origin, 'init', '-q', '--bare');
  git(repo, 'remote', 'add', 'origin', origin);
  mkdirSync(hooks);
  git(repo, 'config', 'core.hooksPath', hooks);
  // The hook ends only once the watch has shown its line; after 10 s without it, the push fails.
  const wait = `i=0; while [ ! -e '${go}' ] && [ $i -lt 200 ]; do sleep 0.05; i=$((i + 1)); done`;
  writeFileSync(join(hooks, 'pre-push'), `#!/bin/sh\necho test-hook >&2\n${wait}\ntest -e '${go}'\n`, { mode: 0o755 });
  const recorder = { backlogDir: ctx.backlogDir, keepDays: 14, bl: ['bl', 'merge'] };
  const run = runId();
  const box = { run, item: id, box: 'merge_unit/merge' };
  await setState('active: merge_unit/merge');
  const lock = holdItem(ctx, id);
  const record = (/** @type {object} */ r) =>
    withRecorder({ ...recorder, check: historyLineFaults }, () => historyRecord(/** @type {any} */ (r)));
  record({ kind: 'run_start', run, item: id });
  record({ kind: 'box_start', ...box });
  const watch = watching(ctx, id, { verbose: 1 });
  try {
    const push = spawnToFiles(process.execPath, [
      '--input-type=module',
      '-e',
      PUSH,
      JSON.stringify(recorder),
      JSON.stringify(box),
      repo,
    ]);
    await waitUntil(() => (watch.seen.some((r) => r.output?.text === 'test-hook') ? true : undefined), 'the hook line');
    writeFileSync(go, '');
    await push.closed;
    assert.equal(push.read().stdout, 'exit 0\n', push.read().stderr);
    record({ kind: 'box_end', ...box, outcome: 'success', ms: 5 });
    await watch.until(5);
  } finally {
    lock.release();
  }
  await watch.done;
  const kinds = watch.seen.map((r) => r.output?.text ?? r.exited ?? r.command ?? r.kind);
  assert.deepEqual(kinds.slice(0, 3), ['box_start', 'git push origin main', 'test-hook']);
  assert.deepEqual(kinds.slice(-3), ['exit 0', 'box_end', 'end']);
});

test('with -v, a watch that joins a running command gives the last 30 lines of each stream, then live lines; an empty or missing output file gives nothing; the end of the box ends the follow of a command with no end line', async () => {
  const { ctx, id, setState } = await watchBacklog();
  const h = history(ctx.backlogDir, id);
  const inBuild = { run: RUN_1, box: 'build' };
  const running = h.command(['make'], inBuild);
  const quiet = h.command(['true'], inBuild);
  const files = (/** @type {{ id: string }} */ c) => outputFiles(outputBase(ctx.backlogDir, c.id));
  mkdirSync(join(ctx.backlogDir, '.bl', 'history', DAY), { recursive: true });
  const out = texts('out', FOLLOW_LAST + 10);
  const err = texts('err', FOLLOW_LAST + 5);
  writeFileSync(files(running).stdout, `${out.join('\n')}\n`);
  writeFileSync(files(running).stderr, `${err.join('\n')}\n`);
  h.append(DAY, h.runStart(RUN_1), h.boxStart(RUN_1, 'build'), running.start);
  await setState('active: build');
  const lock = holdItem(ctx, id);
  const joined = 2 + 2 * FOLLOW_LAST;
  const { chunks } = await stderrOfAsync(async () => {
    const watch = watching(ctx, id, { verbose: 1 });
    try {
      await watch.until(joined);
      appendFileSync(files(running).stdout, 'live\nunended');
      await watch.until(joined + 1);
      // A command whose stdout is empty and whose stderr was never made.
      writeFileSync(files(quiet).stdout, '');
      h.append(DAY, quiet.start, quiet.end());
      await watch.until(joined + 3);
      // bl was killed in the middle of `make`: its box ends with no end line for it.
      h.append(DAY, h.boxEnd(RUN_1, 'build', 'failure'));
      await watch.until(joined + 5);
      appendFileSync(files(running).stdout, ' after the box\n');
      await polls();
    } finally {
      lock.release();
    }
    await watch.done;
    const first = watch.seen.slice(2, joined);
    const ofStream = (/** @type {string} */ stream) => first.filter((r) => r.output.stream === stream);
    assert.deepEqual(
      ofStream('stdout'),
      out.slice(-FOLLOW_LAST).map((text) => printed(running.id, 'stdout', text)),
    );
    assert.deepEqual(
      ofStream('stderr'),
      err.slice(-FOLLOW_LAST).map((text) => printed(running.id, 'stderr', text)),
    );
    assert.deepEqual(
      [...watch.seen.slice(0, 2), ...watch.seen.slice(joined)],
      [
        entered('build'),
        started(running),
        printed(running.id, 'stdout', 'live'),
        started(quiet),
        exited(quiet),
        printed(running.id, 'stdout', 'unended'),
        left('build', 'failure'),
        ended('interrupted: build'),
      ],
    );
  });
  assert.deepEqual(chunks, []);
});

for (const [name, verbose, shows] of /** @type {const} */ ([
  ['-v', 1, true],
  ['-vv', 2, true],
  ['no flag', 0, false],
])) {
  test(`--from-start with ${name}: a command that already ended gives ${shows ? 'its whole output, before its end' : 'no output record'}`, async () => {
    const { ctx, id, setState } = await watchBacklog();
    const h = history(ctx.backlogDir, id);
    const make = h.command(['make'], { run: RUN_1, box: 'build' });
    const lines = [...texts('line', FOLLOW_LAST + 10), 'no newline'];
    mkdirSync(join(ctx.backlogDir, '.bl', 'history', DAY), { recursive: true });
    writeFileSync(outputFiles(outputBase(ctx.backlogDir, make.id)).stdout, lines.join('\n'));
    h.append(DAY, h.runStart(RUN_1), h.boxStart(RUN_1, 'build'), make.start, make.end(), h.boxEnd(RUN_1, 'build'));
    await setState('active: test');
    const lock = holdItem(ctx, id);
    const output = shows ? lines.map((text) => printed(make.id, 'stdout', text)) : [];
    const watch = watching(ctx, id, { fromStart: true, verbose });
    try {
      await watch.until(4 + output.length);
      await polls();
    } finally {
      lock.release();
    }
    await watch.done;
    assert.deepEqual(watch.seen, [
      entered('build'),
      started(make),
      ...output,
      exited(make),
      left('build'),
      ended('interrupted: test'),
    ]);
  });
}

// ---- review F-225 R1-20 to R1-26 ----

/**
 * Run `fn` once, at the first `readSync` after which the bytes read hold `marker` for the
 * `nth` time, while the watch reads the history (the instant between two reads of one poll).
 * Every other `readSync` passes through, until the test `t` ends.
 * @param {import('node:test').TestContext} t
 * @param {string} marker
 * @param {number} nth
 * @param {() => void} fn
 */
function onRead(t, marker, nth, fn) {
  let hits = 0;
  replaceBuiltin(t, fs, 'readSync', (original, fd, buffer, ...rest) => {
    const n = original(fd, buffer, ...rest);
    if (hits < nth && buffer.subarray(0, n).toString().includes(marker) && ++hits === nth) fn();
    return n;
  });
}

test('--from-start on a flow that went back to a box gives the session that state.json names once, after the start of the last visit, with its tool results', async () => {
  const { ctx, id, env, setState } = await watchBacklog();
  const h = history(ctx.backlogDir, id);
  const call = { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } };
  appendToTranscript(env, ctx.backlogDir, 'sess-3', 'assistant', [call]);
  appendToTranscript(env, ctx.backlogDir, 'sess-3', 'user', [{ type: 'tool_result', tool_use_id: 't1', content: 'a' }]);
  const visit = [h.boxStart(RUN_1, 'fix'), h.boxEnd(RUN_1, 'fix')];
  h.append(DAY, h.runStart(RUN_1), ...visit, ...visit, h.boxStart(RUN_1, 'fix'));
  await setState('active: fix', 'sess-3');
  const lock = holdItem(ctx, id);
  const watch = watching(ctx, id, { fromStart: true, verbose: 1 });
  try {
    await watch.until(8);
    await polls();
  } finally {
    lock.release();
  }
  await watch.done;
  const visitOf = [entered('fix'), left('fix')];
  assert.deepEqual(watch.seen, [
    ...visitOf,
    ...visitOf,
    entered('fix'),
    boxOf('fix', 'sess-3'),
    { kind: 'tool', level: 2, tool: 'Bash', summary: 'ls', call: 't1' },
    { kind: 'result', level: 3, result: { call: 't1', tool: 'Bash', summary: 'ls', text: 'a' } },
    ended('interrupted: fix'),
  ]);
});

test("a holder that writes its run_start, a box and a message between the watch's search and its first poll: --from-start gives that run from its first box", async (t) => {
  const { ctx, id, setState } = await watchBacklog();
  const h = history(ctx.backlogDir, id);
  const make = h.command(['make'], { run: RUN_1, box: 'build' });
  h.append(DAY, h.runStart(EARLIER_RUN));
  await setState('active: build');
  const lock = holdItem(ctx, id);
  // The search reads the run_start of the earlier process; the holder's records come right after.
  onRead(t, EARLIER_RUN, 1, () =>
    h.append(DAY, h.runStart(RUN_1), h.boxStart(RUN_1, 'build'), h.message(RUN_1, 'build', 'building')),
  );
  const watch = watching(ctx, id, { fromStart: true });
  try {
    await watch.until(2);
    h.append(DAY, make.start, make.end(), h.boxEnd(RUN_1, 'build'));
    await watch.until(5);
  } finally {
    lock.release();
  }
  await watch.done;
  assert.deepEqual(watch.seen, [
    entered('build'),
    reported('building'),
    started(make),
    exited(make),
    left('build'),
    ended('interrupted: build'),
  ]);
});

test('a watch that joins a box whose box_start could not be written gives the records of that box so far (F-225 D13)', async () => {
  const { ctx, id, setState } = await watchBacklog();
  const h = history(ctx.backlogDir, id);
  const make = h.command(['make'], { run: RUN_1, box: 'close' });
  h.append(DAY, h.runStart(RUN_1), h.boxStart(RUN_1, 'build'), h.boxEnd(RUN_1, 'build'));
  h.append(DAY, h.message(RUN_1, 'close', 'closing'), make.start, make.end());
  await setState('active: close');
  const lock = holdItem(ctx, id);
  const watch = watching(ctx, id);
  try {
    await watch.until(3);
    h.append(DAY, h.boxEnd(RUN_1, 'close'));
    await watch.until(4);
  } finally {
    lock.release();
  }
  await watch.done;
  assert.deepEqual(watch.seen, [
    reported('closing'),
    started(make),
    exited(make),
    left('close'),
    ended('interrupted: close'),
  ]);
});

test('a box_end that could not be written does not hide the hold: the watch that runs gives held when the holder ends, and a watch that starts later gives held first (F-225 D13, Decision A8)', async () => {
  const { ctx, id, setState } = await watchBacklog();
  const h = history(ctx.backlogDir, id);
  const make = h.command(['make'], { run: RUN_1, box: 'close' });
  h.append(DAY, h.runStart(RUN_1), h.boxStart(RUN_1, 'close'), make.start, make.end());
  await setState('active: close');
  const lock = holdItem(ctx, id);
  const running = watching(ctx, id);
  const held = { kind: 'held', level: 1, held: 'gated: done' };
  try {
    await running.until(3);
    await setState('gated: done');
    const later = watching(ctx, id);
    await later.until(1);
    await polls();
    // The box_end may still come: a slow push of the box commit keeps it out.
    assert.deepEqual(running.seen, [entered('close'), started(make), exited(make)]);
    lock.release();
    await Promise.all([running.done, later.done]);
    assert.deepEqual(running.seen, [entered('close'), started(make), exited(make), held, ended('gated: done')]);
    assert.deepEqual(later.seen, [held, ended('gated: done')]);
  } finally {
    lock.release();
  }
});

test('a hold whose box_end comes late, after many polls, is given after the box_end; a hold that the run leaves before its box_end comes is given then (F-225 D11, D13)', async () => {
  const { ctx, id, setState } = await watchBacklog();
  const h = history(ctx.backlogDir, id);
  h.append(DAY, h.runStart(RUN_1), h.boxStart(RUN_1, 'close'));
  await setState('active: close');
  const lock = holdItem(ctx, id);
  const watch = watching(ctx, id);
  try {
    await watch.until(1);
    await setState('gated: done');
    await polls(30);
    h.append(DAY, h.boxEnd(RUN_1, 'close'));
    await watch.until(3);
    // The run goes on and comes back to the hold; the second box_end is lost.
    h.append(DAY, h.boxStart(RUN_1, 'fix'));
    await setState('active: fix');
    await watch.until(4);
    await setState('gated: done');
    await polls();
    await setState('active: fix');
    await watch.until(5);
    await polls();
  } finally {
    lock.release();
  }
  await watch.done;
  const held = { kind: 'held', level: 1, held: 'gated: done' };
  assert.deepEqual(watch.seen, [
    entered('close'),
    left('close'),
    held,
    entered('fix'),
    held,
    ended('interrupted: fix'),
  ]);
});

test('a run that comes back to the same hold gives held again when only the box_start of the box between is lost', async () => {
  const { ctx, id, setState } = await watchBacklog();
  const h = history(ctx.backlogDir, id);
  h.append(DAY, h.runStart(RUN_1));
  await setState('gated: done');
  const lock = holdItem(ctx, id);
  const watch = watching(ctx, id, { fromStart: true });
  try {
    await watch.until(1);
    h.append(DAY, h.message(RUN_1, 'fix', 'fixed'), h.boxEnd(RUN_1, 'fix'));
    await watch.until(4);
    await polls();
  } finally {
    lock.release();
  }
  await watch.done;
  const held = { kind: 'held', level: 1, held: 'gated: done' };
  assert.deepEqual(watch.seen, [held, reported('fixed'), left('fix'), held, ended('gated: done')]);
});

test('a run that goes on and comes back to the same hold between two polls gives held again after the box between', async () => {
  const { ctx, id, setState } = await watchBacklog();
  const h = history(ctx.backlogDir, id);
  h.append(DAY, h.runStart(RUN_1));
  // The watch reads only this run state: the active one between the two holds is too short for a poll.
  await setState('waiting: wait_merge');
  const lock = holdItem(ctx, id);
  const watch = watching(ctx, id);
  try {
    await watch.until(1);
    h.append(DAY, h.boxStart(RUN_1, 'fix'), h.boxEnd(RUN_1, 'fix'));
    await watch.until(4);
    await polls();
  } finally {
    lock.release();
  }
  await watch.done;
  const held = { kind: 'held', level: 1, held: 'waiting: wait_merge' };
  assert.deepEqual(watch.seen, [held, entered('fix'), left('fix'), held, ended('waiting: wait_merge')]);
});

test("a command's end line that reaches the day before while its box_end reaches the new day, in one poll, comes before the box_end", async (t) => {
  const { ctx, id, setState } = await watchBacklog();
  const h = history(ctx.backlogDir, id);
  const push = h.command(['git', 'push'], { run: RUN_1, box: 'merge' });
  h.append(DAY, h.runStart(RUN_1), h.boxStart(RUN_1, 'merge'));
  h.append(NEXT_DAY, h.runStart(RUN_2, 'S-9'));
  await setState('active: merge');
  const lock = holdItem(ctx, id);
  // The search reads the day file, and the push starts after that read. The first poll reads the
  // push's start, and both appends come after that read and before the read of the new day's file.
  onRead(t, '"kind":"box_start"', 1, () => h.append(DAY, push.start));
  onRead(t, '"kind":"command_start"', 1, () => {
    h.append(DAY, push.end());
    h.append(NEXT_DAY, h.boxEnd(RUN_1, 'merge'));
  });
  const watch = watching(ctx, id, { fromStart: true });
  try {
    await watch.until(4);
  } finally {
    lock.release();
  }
  await watch.done;
  assert.deepEqual(watch.seen, [
    entered('merge'),
    started(push),
    exited(push),
    left('merge'),
    ended('interrupted: merge'),
  ]);
});

test('at the start, stderr counts each history line that the watch leaves out once: one that is not JSON, empty or blank, and one that fails the schema', async () => {
  const { ctx, id, setState } = await watchBacklog();
  const h = history(ctx.backlogDir, id);
  await setState('active: build');
  const path = join(ctx.backlogDir, '.bl', 'history', `${DAY}.jsonl`);
  for (const [lines, warnings] of [
    // No run_start of the holder: the watch goes on from the end of the newest day file.
    [
      ['{\n', 'null\n'],
      ['skipped 1 line that is not JSON', 'skipped 1 line that is not valid by history-line.schema.json'],
    ],
    // The holder's run: its day file is read again from its start.
    [
      [h.runStart(RUN_1), h.boxStart(RUN_1, 'build'), '\n', '   \n', '{\n', h.message(RUN_1, 'build', 'kept')],
      ['skipped 3 lines that are not JSON'],
    ],
  ]) {
    rmSync(join(ctx.backlogDir, '.bl', 'history'), { recursive: true, force: true });
    h.append(DAY, ...lines);
    const lock = holdItem(ctx, id);
    const { chunks } = await stderrOfAsync(async () => {
      const watch = watching(ctx, id, { fromStart: true });
      try {
        await polls();
      } finally {
        lock.release();
      }
      await watch.done;
    });
    assert.deepEqual(
      chunks,
      warnings.map((w) => `bl: ${path}: ${w}\n`),
    );
  }
});

test('a history line that passes the schema gives a record with no empty key, or is left out with a warning: an end past the last Date, an empty shell line', async () => {
  const { ctx, id, setState } = await watchBacklog();
  const h = history(ctx.backlogDir, id);
  const far = h.command(['make'], { run: RUN_1, box: 'build' });
  const empty = h.command(['sh', '-c', ''], { run: RUN_1, box: 'build' });
  h.append(DAY, h.runStart(RUN_1), h.boxStart(RUN_1, 'build'), far.start, far.end(0, 1e16), empty.start, empty.end());
  h.append(DAY, h.message(RUN_1, 'build', 'later'), h.boxEnd(RUN_1, 'build'));
  await setState('active: build');
  const lock = holdItem(ctx, id);
  /** @type {any[]} */
  const records = [];
  const { chunks } = await stderrOfAsync(async () => {
    const done = (async () => {
      for await (const r of watchItem(ctx, id, { fromStart: true, pollMs: POLL_MS })) records.push(r);
    })();
    try {
      await waitUntil(() => (records.length >= 6 ? true : undefined), '6 records');
    } finally {
      lock.release();
    }
    await done;
  });
  assert.deepEqual(withoutAt(records), [
    entered('build'),
    started(far),
    { ...started(empty), command: "sh -c ''" },
    exited(empty),
    reported('later'),
    left('build'),
    ended('interrupted: build'),
  ]);
  assert.deepEqual(chunks, [`warning: the command history: the end line of ${far.id} has no valid time; left out\n`]);
});

// ---- review F-225 R2-1 to R2-6 ----

test('a flow that goes back to a box gives each command in the visit that started it: --from-start, a plain watch that joins the second visit, and a live read of two visits at once', async () => {
  const { ctx, id, setState } = await watchBacklog();
  const h = history(ctx.backlogDir, id);
  const first = h.command(['make', '1'], { run: RUN_1, box: 'test_unit' });
  const second = h.command(['make', '2'], { run: RUN_1, box: 'test_unit' });
  const third = h.command(['make', '3'], { run: RUN_1, box: 'test_unit' });
  h.append(DAY, h.runStart(RUN_1), h.boxStart(RUN_1, 'test_unit'), first.start, first.end());
  h.append(DAY, h.boxEnd(RUN_1, 'test_unit'), h.boxStart(RUN_1, 'test_unit'), second.start);
  await setState('active: test_unit');
  const lock = holdItem(ctx, id);
  const fromStart = watching(ctx, id, { fromStart: true });
  const plain = watching(ctx, id);
  try {
    await fromStart.until(6);
    await plain.until(2);
    // One read: the second visit's end, a third visit, and its command.
    h.append(DAY, second.end(), h.boxEnd(RUN_1, 'test_unit'), h.boxStart(RUN_1, 'test_unit'), third.start);
    h.append(DAY, third.end(), h.boxEnd(RUN_1, 'test_unit'));
    await fromStart.until(12);
    await plain.until(8);
    await polls();
  } finally {
    lock.release();
  }
  await Promise.all([fromStart.done, plain.done]);
  const visit = (/** @type {any} */ c) => [entered('test_unit'), started(c), exited(c), left('test_unit')];
  const end = ended('interrupted: test_unit');
  assert.deepEqual(fromStart.seen, [...visit(first), ...visit(second), ...visit(third), end]);
  assert.deepEqual(plain.seen, [...visit(second), ...visit(third), end]);
});

test('a repeated command start or end line, in one read or a later one, gives one command_start and one command_end, and the watch still ends (-v)', async () => {
  const { ctx, id, setState } = await watchBacklog();
  const h = history(ctx.backlogDir, id);
  const make = h.command(['make'], { run: RUN_1, box: 'build' });
  const check = h.command(['check'], { run: RUN_1, box: 'build' });
  h.append(DAY, h.runStart(RUN_1), h.boxStart(RUN_1, 'build'), make.start, make.start, make.end(), make.end());
  await setState('active: build');
  const lock = holdItem(ctx, id);
  const watch = watching(ctx, id, { fromStart: true, verbose: 1 });
  try {
    await watch.until(3);
    h.append(DAY, make.start, make.end(), check.start);
    await watch.until(4);
    h.append(DAY, check.start, check.end(), check.end(), h.boxEnd(RUN_1, 'build'));
    await watch.until(6);
    await polls();
  } finally {
    lock.release();
  }
  await watch.done;
  assert.deepEqual(watch.seen, [
    entered('build'),
    started(make),
    exited(make),
    started(check),
    exited(check),
    left('build'),
    ended('interrupted: build'),
  ]);
});

test("a sweep that removes the run_start's day file after the start search does not hide the later records of the run (F-225 D13)", async (t) => {
  const { ctx, id, setState } = await watchBacklog();
  const h = history(ctx.backlogDir, id);
  h.append(DAY, h.runStart(RUN_1), h.boxStart(RUN_1, 'build'));
  await setState('active: build');
  const lock = holdItem(ctx, id);
  onRead(t, RUN_1, 1, () => rmSync(join(ctx.backlogDir, '.bl', 'history', `${DAY}.jsonl`)));
  const watch = watching(ctx, id, { fromStart: true });
  try {
    await watch.until(1);
    h.append(NEXT_DAY, h.message(RUN_1, 'build', 'new day'));
    await watch.until(2);
    h.append(NEXT_DAY, h.boxEnd(RUN_1, 'build'));
    await watch.until(3);
  } finally {
    lock.release();
  }
  await watch.done;
  assert.deepEqual(watch.seen, [entered('build'), reported('new day'), left('build'), ended('interrupted: build')]);
});

test('a session whose box ends is not followed again, also while state.json still names it after the run came back to the box in the same read', async () => {
  const { ctx, id, say, setState } = await watchBacklog();
  const h = history(ctx.backlogDir, id);
  h.append(DAY, h.runStart(RUN_1), h.boxStart(RUN_1, 'fix'));
  say('sess-a', ['message a']);
  await setState('active: fix', 'sess-a');
  const lock = holdItem(ctx, id);
  const watch = watching(ctx, id, { fromStart: true });
  try {
    await watch.until(3);
    const loop = [h.boxEnd(RUN_1, 'fix'), h.boxStart(RUN_1, 'test_unit'), h.boxEnd(RUN_1, 'test_unit')];
    h.append(DAY, ...loop, h.boxStart(RUN_1, 'fix'));
    await polls();
    say('sess-b', ['message b']);
    await setState('active: fix', 'sess-b');
    await watch.until(9);
    await polls();
  } finally {
    lock.release();
  }
  await watch.done;
  assert.deepEqual(watch.seen, [
    entered('fix'),
    boxOf('fix', 'sess-a'),
    ...said(['message a']),
    left('fix'),
    entered('test_unit'),
    left('test_unit'),
    entered('fix'),
    boxOf('fix', 'sess-b'),
    ...said(['message b']),
    ended('interrupted: fix'),
  ]);
});
