/**
 * `watchItem` (F-157 D5): the box record of each session that `state.json`
 * names, the session's events from a fake `claude` transcript or a fake
 * `codex` session's event file, the end when no
 * process holds the item, and a follow that throws. The test holds the item
 * lock or the session lock as another process would (`holdLock`), and writes
 * `state.json` and the transcripts while the watch polls.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { itemLockPath, sessionLockPath } from '../lib/lock.js';
import { FOLLOW_LAST } from '../lib/follow.js';
import { storeWrite } from '../store/write.js';
import { createItems, engineBacklog } from '../test/helpers/engine-backlog.js';
import { codexSessionEnded, sayInTranscript, withoutAt } from '../test/helpers/follow.js';
import { holdLock } from '../test/helpers/hold-lock.js';
import { stderrOfAsync } from '../test/helpers/streams.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { waitUntil } from '../test/helpers/wait-until.js';
import { watchItem } from './watch.js';

const POLL_MS = 20;

/** A backlog with one draft story and a `claude` profile `worker` whose config dir is a temporary one. */
async function watchBacklog() {
  const env = { CLAUDE_CONFIG_DIR: mkTempDir('bl-watch-claude-') };
  const ctx = engineBacklog({}, undefined, undefined, {
    'config/agents.yaml': `worker: { adapter: claude, env: ${JSON.stringify(env)} }\n`,
  });
  const [id] = await createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'idle' } }]);
  /** Append one assistant message per text to the transcript of the session `session`. */
  const say = (/** @type {string} */ session, /** @type {string[]} */ texts) =>
    sayInTranscript(env, ctx.backlogDir, session, texts);
  /** Write the run state `run` of the story, with the session `session` of the profile `profile`. */
  const setState = (/** @type {string} */ run, /** @type {string|null} */ session, profile = 'worker') => {
    const box = run.slice(run.indexOf(': ') + 2);
    const extra = session === null ? {} : { session: { box, profile, id: session } };
    return storeWrite(ctx, { message: 'chore: state' }, (w) => w.state(id, { status: 'draft', run, ...extra }));
  };
  return { ctx, id, say, setState };
}

/** Run the watch in the background: `seen` holds each record without `at`, `until(n)` waits for `n`. */
function watching(
  /** @type {any} */ ctx,
  /** @type {string} */ id,
  /** @type {{ fromStart?: boolean }} */ options = {},
) {
  /** @type {any[]} */
  const seen = [];
  const done = (async () => {
    for await (const record of watchItem(ctx, id, { ...options, pollMs: POLL_MS })) seen.push(...withoutAt([record]));
  })();
  const until = (/** @type {number} */ n) => waitUntil(() => (seen.length >= n ? true : undefined), `${n} records`);
  return { seen, done, until };
}

const texts = (/** @type {string} */ prefix, /** @type {number} */ n) =>
  Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`);
const said = (/** @type {string[]} */ list) => list.map((text) => ({ kind: 'text', text }));

test('a held item gives a box record per session, the last FOLLOW_LAST events of the first, every event of a later one, and the end', async () => {
  const { ctx, id, say, setState } = await watchBacklog();
  const first = texts('one', FOLLOW_LAST + 5);
  say('sess-1', first);
  await setState('active: refine', 'sess-1');
  const lock = holdLock(itemLockPath(ctx.backlogDir, id));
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
    { kind: 'box', box: 'refine', profile: 'worker', session: 'sess-1' },
    ...said(first.slice(-FOLLOW_LAST)),
    ...said(['one more']),
    { kind: 'box', box: 'refine', profile: 'worker', session: 'sess-2' },
    ...said(['two 1', 'two 2', 'two 3']),
    { kind: 'end', run: 'interrupted: refine' },
  ]);
});

test('--from-start gives the first session from its start', async () => {
  const { ctx, id, say, setState } = await watchBacklog();
  const first = texts('one', FOLLOW_LAST + 5);
  say('sess-1', first);
  await setState('waiting: refine', 'sess-1');
  const lock = holdLock(sessionLockPath(ctx.backlogDir, id));
  const watch = watching(ctx, id, { fromStart: true });
  try {
    await watch.until(1 + first.length);
  } finally {
    lock.release();
  }
  await watch.done;
  assert.deepEqual(watch.seen, [
    { kind: 'box', box: 'refine', profile: 'worker', session: 'sess-1' },
    ...said(first),
    { kind: 'end', run: 'waiting: refine' },
  ]);
});

test('an item that no process holds at the start gives only the end record', async () => {
  const { ctx, id, say, setState } = await watchBacklog();
  say('sess-1', ['one']);
  await setState('waiting: refine', 'sess-1');
  const records = await Array.fromAsync(watchItem(ctx, id, { pollMs: POLL_MS }));
  assert.deepEqual(records, [{ kind: 'end', run: 'waiting: refine' }]);
});

test('a session that starts and ends between two polls is still given, before the end', async () => {
  const { ctx, id, say, setState } = await watchBacklog();
  const lock = holdLock(itemLockPath(ctx.backlogDir, id));
  const watch = watching(ctx, id);
  try {
    // Two polls with no session.
    await new Promise((resolve) => setTimeout(resolve, POLL_MS * 3));
    say('sess-1', ['quick']);
    await setState('active: refine', 'sess-1');
  } finally {
    lock.release();
  }
  await watch.done;
  assert.deepEqual(watch.seen, [
    { kind: 'box', box: 'refine', profile: 'worker', session: 'sess-1' },
    ...said(['quick']),
    { kind: 'end', run: 'interrupted: refine' },
  ]);
});

test('watchItem stops the follow when state.json clears the session, and follows a later session from its start (F-157 review 1)', async () => {
  const { ctx, id, say, setState } = await watchBacklog();
  const polls = () => new Promise((resolve) => setTimeout(resolve, POLL_MS * 5));
  say('sess-1', ['before']);
  await setState('active: refine', 'sess-1');
  const lock = holdLock(itemLockPath(ctx.backlogDir, id));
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
    { kind: 'box', box: 'refine', profile: 'worker', session: 'sess-1' },
    ...said(['before']),
    { kind: 'box', box: 'implement', profile: 'worker', session: 'sess-2' },
    ...said(['two 1']),
    { kind: 'box', box: 'review', profile: 'worker', session: 'sess-3' },
    ...said(['three 1']),
    { kind: 'end', run: 'interrupted: review' },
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
    const lock = holdLock(itemLockPath(ctx.backlogDir, id));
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
      { kind: 'box', box: 'refine', profile: 'worker', session: 'thread-1' },
      ...said(['one 1', 'one 2']),
      { kind: 'box', box: 'implement', profile: 'worker', session: 'thread-2' },
      ...said(['two 1']),
      { kind: 'end', run: 'interrupted: implement' },
    ]);
  });
}

test('a follow that throws gives one warning line, and the watch goes on to the next session', async () => {
  const { ctx, id, say, setState } = await watchBacklog();
  await setState('active: refine', 'sess-0', 'gone');
  const lock = holdLock(itemLockPath(ctx.backlogDir, id));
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
      { kind: 'box', box: 'refine', profile: 'gone', session: 'sess-0' },
      { kind: 'box', box: 'refine', profile: 'worker', session: 'sess-1' },
      ...said(['after']),
      { kind: 'end', run: 'interrupted: refine' },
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
