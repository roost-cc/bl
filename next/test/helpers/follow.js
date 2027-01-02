/**
 * follow.js — read an adapter's `follow` in a test: once, or live
 * while the test appends to the file it follows. It writes what a follow
 * reads: a `claude` transcript, or the event file of a fake `codex` session.
 */

import { appendFileSync, mkdirSync, rmSync } from 'fs';
import { delimiter, dirname, join } from 'path';
import { transcriptPath } from '../../adapters/claude.js';
import { codex } from '../../adapters/codex.js';
import { makeStagingDir } from '../../lib/staging.js';
import { fakeAgent } from './fake-agent.js';
import { waitUntil } from './wait-until.js';

/**
 * Every event that `follow(signal)` gives in one read: the signal is already
 * aborted, so the follow reads its file once and ends.
 * @param {(signal: AbortSignal) => AsyncIterable<object>} follow
 * @returns {Promise<any[]>}
 */
export async function followOnce(follow) {
  const controller = new AbortController();
  controller.abort();
  return await Array.fromAsync(follow(controller.signal));
}

/**
 * A follow that runs until `stop()`: `seen` holds each event as it comes,
 * `until(n)` waits (up to the time limit of `waitUntil`) for `n` of them, and `stop()` aborts the
 * signal and waits for the follow's end. An `until` that times out stops the follow before it
 * rejects, so the follow's polling timer does not keep the test file open.
 * @param {(signal: AbortSignal) => AsyncIterable<any>} follow
 */
export function followLive(follow) {
  const controller = new AbortController();
  /** @type {any[]} */
  const seen = [];
  const loop = (async () => {
    for await (const ev of follow(controller.signal)) seen.push(ev);
  })();
  const stop = async () => {
    controller.abort();
    await loop;
  };
  return {
    seen,
    until: async (/** @type {number} */ n) => {
      try {
        await waitUntil(() => (seen.length >= n ? true : undefined), `${n} entries of a follow`);
      } catch (error) {
        await stop();
        throw error;
      }
    },
    stop,
  };
}

/** `events` without their `at`. */
export const withoutAt = (/** @type {any[]} */ events) => events.map(({ at: _at, ...rest }) => rest);

/**
 * Append one record per block to the `claude` transcript of the session `id`
 * that runs in `cwd` under `env` (`transcriptPath`), as Claude Code writes it:
 * each block is the content of a message of the record type `type`. The first
 * call makes the file.
 * @param {NodeJS.ProcessEnv} env
 * @param {string} cwd
 * @param {string} id
 * @param {'assistant'|'user'} type
 * @param {object[]} blocks
 */
export function appendToTranscript(env, cwd, id, type, blocks) {
  const path = transcriptPath(env, cwd, id);
  mkdirSync(dirname(path), { recursive: true });
  const line = (/** @type {object} */ block) => `${JSON.stringify({ type, message: { content: [block] } })}\n`;
  appendFileSync(path, blocks.map(line).join(''));
}

/**
 * Append one assistant message per text to the `claude` transcript of the
 * session `id` that runs in `cwd` under `env` (`appendToTranscript`).
 * @param {NodeJS.ProcessEnv} env
 * @param {string} cwd
 * @param {string} id
 * @param {string[]} texts
 */
export function sayInTranscript(env, cwd, id, texts) {
  appendToTranscript(
    env,
    cwd,
    id,
    'assistant',
    texts.map((text) => ({ type: 'text', text })),
  );
}

/**
 * Run one headless session of a fake `codex` for the item `id` of the backlog
 * `backlogDir` as the agent step does: in a new session directory under
 * `.bl/tmp/`, which is removed when the session ends. The fake prints the
 * `thread.started` record of `thread` and one message per text of `texts`,
 * and exits with `exit`.
 * @param {string} backlogDir
 * @param {string} id
 * @param {{ thread: string, texts: string[], exit: number }} session
 * @returns {Promise<string>} the session's thread id, as `onSession` got it
 */
export async function codexSessionEnded(backlogDir, id, { thread, texts, exit }) {
  const dir = makeStagingDir(backlogDir, 'agent-');
  const resultPath = join(dir, 'result.json');
  const records = [
    { type: 'thread.started', thread_id: thread },
    ...texts.map((text, i) => ({ type: 'item.completed', item: { id: `i${i}`, type: 'agent_message', text } })),
  ];
  const fake = fakeAgent('codex', {
    stdout: records.map((r) => `${JSON.stringify(r)}\n`).join(''),
    exit,
    ...(exit === 0 ? { writeResult: { path: resultPath, value: { outcome: 'success' } } } : {}),
  });
  /** @type {(string|null)[]} */
  const ids = [];
  await codex.start({
    profile: { adapter: 'codex', env: { PATH: `${fake.dir}${delimiter}${process.env.PATH}` } },
    prompt: 'go',
    mode: 'headless',
    schemaPath: join(dir, 's.json'),
    resultPath,
    cwd: backlogDir,
    backlogDir,
    session: null,
    unit: id,
    onSession: async (/** @type {string|null} */ session) => {
      ids.push(session);
    },
  });
  rmSync(dir, { recursive: true });
  return /** @type {string} */ (ids[0]);
}
