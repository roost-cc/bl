/**
 * codex-capacity.js — read Codex's quota over `codex app-server`, carried from
 * `src/agents/codex-capacity.js` (F-64 D5; F-154 D6), and the quota windows
 * of its answer (`codexWindows`).
 *
 * `codex app-server` speaks newline-delimited JSON-RPC on stdio. The read is
 * three messages: `initialize` (id 1), `initialized` (a notification) and
 * `account/rateLimits/read` (id 2), whose result carries
 * `rateLimitsByLimitId` and `rateLimits`. app-server is marked
 * `[experimental]` (0.164.0), so every failure here is a reason, never a
 * crash: the adapter turns it into `capacity unknown: <reason>`.
 *
 * Why an asynchronous child with pipes, and not a child of `lib/child.js` on
 * files: app-server exits when its stdin closes, before it answers a request
 * that still waits on the network (checked 2026-10-28, 0.164.0: given all
 * three messages and EOF, it answers `initialize` and exits without the rate
 * limits). So it must be held open until the answer comes, and files cannot
 * carry the conversation (F-128 D6). The read kills app-server on every exit
 * path. `test/child-stdio-guard.test.js` lists this file in `ALLOWED`.
 */

import { spawn } from 'child_process';
import { remainingPercent } from './quota.js';

/** @typedef {import('./index.js').Capacity} Capacity */
/** @typedef {Capacity['windows'][number]} Window */

/** How long the whole read may take before it is abandoned (F-64 D5: 20 s). */
export const CODEX_CAPACITY_TIMEOUT_MS = 20_000;

/** Between SIGTERM and SIGKILL when app-server is stopped. */
const KILL_GRACE_MS = 2_000;

/**
 * Ask `<program> app-server` for the account's rate limits. Resolves with the
 * `account/rateLimits/read` result; rejects with an Error whose message is
 * the reason (the program could not start, it exited first, it replied with
 * a JSON-RPC error, the deadline passed). app-server is stopped before the
 * promise settles, whatever the outcome.
 * @param {{ program: string, env: NodeJS.ProcessEnv, timeoutMs?: number }} opts  `program` is
 *   the file to run; `env` is app-server's environment
 * @returns {Promise<unknown>}
 */
export async function readCodexRateLimits({ program, env, timeoutMs = CODEX_CAPACITY_TIMEOUT_MS }) {
  const child = spawn(program, ['app-server'], { env, stdio: ['pipe', 'pipe', 'ignore'] });
  const exited = new Promise((resolve) => child.once('close', resolve));
  /** @type {NodeJS.Timeout|undefined} */
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      /** @type {Map<number, { resolve: (v: unknown) => void, reject: (e: Error) => void }>} */
      const pending = new Map();
      let buffer = '';
      const fail = (/** @type {string} */ message) => {
        for (const p of pending.values()) p.reject(new Error(message));
        pending.clear();
        reject(new Error(message));
      };
      const writeMessage = (/** @type {object} */ message) => child.stdin.write(`${JSON.stringify(message)}\n`);
      const request = (/** @type {number} */ id, /** @type {string} */ method, /** @type {object} */ params) =>
        new Promise((res, rej) => {
          pending.set(id, { resolve: res, reject: rej });
          writeMessage({ id, method, ...(params ? { params } : {}) });
        });
      timer = setTimeout(() => fail(`codex app-server did not answer within ${timeoutMs / 1000}s`), timeoutMs);
      child.once('error', (error) => fail(`codex app-server could not start: ${error.message}`));
      // A write to an app-server that already exited; its exit says why.
      child.stdin.on('error', () => {});
      child.once('close', (code, signal) =>
        fail(
          `codex app-server exited before returning usage (${signal ? `signal ${signal}` : `exit ${code}`}); try: codex login status`,
        ),
      );
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buffer += chunk;
        let nl;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          let message;
          try {
            message = JSON.parse(line);
          } catch {
            continue;
          }
          const p = message && pending.get(message.id);
          if (!p) continue;
          pending.delete(message.id);
          if (message.error) p.reject(new Error(`codex app-server: ${message.error.message ?? 'request failed'}`));
          else p.resolve(message.result ?? {});
        }
      });
      (async () => {
        await request(1, 'initialize', { clientInfo: { name: 'bl', version: '1.0.0' } });
        writeMessage({ method: 'initialized', params: {} });
        resolve(await request(2, 'account/rateLimits/read', undefined));
      })().catch((error) => fail(error.message));
    });
  } finally {
    clearTimeout(timer);
    // A program that never started has no process to stop.
    if (child.pid != null && child.exitCode == null && child.signalCode == null) {
      child.kill('SIGTERM');
      const grace = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
      await exited;
      clearTimeout(grace);
    }
  }
}

/**
 * A quota window's length as Codex's own usage view names it: 5h, 7d; `key`
 * (`primary`, `secondary`) when the answer gives no length.
 * @param {unknown} minutes
 * @param {string} key
 */
function windowLabel(minutes, key) {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0) return key;
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

/** @param {unknown} v */
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * The quota windows of an `account/rateLimits/read` result (carried from
 * `codexCapacity`, F-64 D5), or why there are none. The buckets are
 * `rateLimitsByLimitId`, else `rateLimits` as one. Each bucket's `primary`
 * and `secondary` windows become windows named `<bucket> <length>`
 * (`codex 5h`), with `remaining_percent` 100 minus `usedPercent`, from 0 to
 * 100 (`remainingPercent`), and `resets_at` from epoch seconds. `spent` names each bucket with
 * `spendControlReached`. A reset that no Date can hold, or a result with no
 * bucket and no window, gives `why`.
 * @param {unknown} result
 * @returns {{ windows: Window[], spent: string[] } | { why: string }}
 */
export function codexWindows(result) {
  if (!isObject(result)) return { why: 'codex app-server returned no rate limits' };
  const r = /** @type {Record<string, any>} */ (result);
  const byId =
    isObject(r.rateLimitsByLimitId) && Object.keys(r.rateLimitsByLimitId).length > 0
      ? r.rateLimitsByLimitId
      : isObject(r.rateLimits)
        ? { [r.rateLimits.limitId || 'codex']: r.rateLimits }
        : null;
  if (!byId) return { why: 'codex app-server reported no rate limits for this account' };
  /** @type {Window[]} */
  const windows = [];
  /** @type {string[]} */
  const spent = [];
  for (const [id, bucket] of Object.entries(byId)) {
    if (!isObject(bucket)) continue;
    const name = bucket.limitName || id;
    if (bucket.spendControlReached === true) spent.push(name);
    for (const key of ['primary', 'secondary']) {
      const w = bucket[key];
      if (!isObject(w) || !Number.isFinite(w.usedPercent)) continue;
      const at = Number.isFinite(w.resetsAt) ? new Date(w.resetsAt * 1000) : null;
      // An epoch that no Date can hold (1e20) is not a time: the whole answer
      // is untrustworthy, the window open or used up.
      if (at !== null && !Number.isFinite(at.getTime())) {
        return { why: `codex app-server reported a reset that is not a time (${name} ${key}: ${w.resetsAt})` };
      }
      windows.push({
        name: `${name} ${windowLabel(w.windowDurationMins, key)}`,
        remaining_percent: remainingPercent(w.usedPercent),
        resets_at: at === null ? null : at.toISOString(),
      });
    }
  }
  if (windows.length === 0 && spent.length === 0) return { why: 'codex app-server reported no quota windows' };
  return { windows, spent };
}
