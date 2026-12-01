/**
 * follow.js — read an adapter's `follow` in a test (F-157 D5): once, or live
 * while the test appends to the file it follows.
 */

import { appendFileSync, mkdirSync } from 'fs';
import { dirname } from 'path';
import { transcriptPath } from '../../adapters/claude.js';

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
 * `until(n)` waits (up to 5 s) for `n` of them, and `stop()` aborts the
 * signal and waits for the follow's end.
 * @param {(signal: AbortSignal) => AsyncIterable<object>} follow
 */
export function followLive(follow) {
  const controller = new AbortController();
  /** @type {any[]} */
  const seen = [];
  const loop = (async () => {
    for await (const ev of follow(controller.signal)) seen.push(ev);
  })();
  return {
    seen,
    until: async (/** @type {number} */ n) => {
      for (let i = 0; i < 500 && seen.length < n; i++) await new Promise((r) => setTimeout(r, 10));
    },
    stop: async () => {
      controller.abort();
      await loop;
    },
  };
}

/** `events` without their `at`. */
export const withoutAt = (/** @type {any[]} */ events) => events.map(({ at: _at, ...rest }) => rest);

/**
 * Append one assistant message per text to the `claude` transcript of the
 * session `id` that runs in `cwd` under `env` (`transcriptPath`), as Claude
 * Code writes it; the first call makes the file.
 * @param {NodeJS.ProcessEnv} env
 * @param {string} cwd
 * @param {string} id
 * @param {string[]} texts
 */
export function sayInTranscript(env, cwd, id, texts) {
  const path = transcriptPath(env, cwd, id);
  mkdirSync(dirname(path), { recursive: true });
  const line = (/** @type {string} */ text) =>
    `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } })}\n`;
  appendFileSync(path, texts.map(line).join(''));
}
