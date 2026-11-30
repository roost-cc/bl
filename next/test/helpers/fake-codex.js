/**
 * fake-codex.js — a fake `codex app-server` on the `PATH`, for the capacity
 * tests of the `codex` adapter (F-154 D6; carried from
 * `test/fixtures/bin/codex`, F-64 D5).
 *
 * It answers `initialize`, then `account/rateLimits/read` as
 * `FAKE_CODEX_MODE` says: `open` (both windows have quota), `exhausted` (the
 * 5-hour window used up), `spend` (`spendControlReached`), `legacy`
 * (`rateLimits` with no `rateLimitsByLimitId`), `empty` (a result with
 * neither), `error` (a JSON-RPC error), `exit` (exits 3 instead of
 * answering), `hang` (never answers). It writes its pid to
 * `FAKE_CODEX_PIDFILE` when that is set, so a test can check that it was
 * stopped.
 */

import { writeFileSync } from 'fs';
import { join } from 'path';
import { mkTempDir } from './tempdir.js';

/** The resets of the fake's two windows, in epoch seconds: 2026-10-29T07:52:54Z and 2026-11-04T14:38:36Z. */
export const PRIMARY_RESET = 1793260374;
export const SECONDARY_RESET = 1793803116;

const SCRIPT = `
const { readSync, writeFileSync, writeSync } = require('fs');
if (process.argv[2] !== 'app-server') {
  console.error('fake codex: only app-server');
  process.exit(1);
}
if (process.env.FAKE_CODEX_PIDFILE) writeFileSync(process.env.FAKE_CODEX_PIDFILE, String(process.pid));
const mode = process.env.FAKE_CODEX_MODE ?? 'open';
const bucket = (primaryUsed, extra = {}) => ({
  limitId: 'codex',
  limitName: null,
  primary: { usedPercent: primaryUsed, windowDurationMins: 300, resetsAt: ${PRIMARY_RESET} },
  secondary: { usedPercent: 13, windowDurationMins: 10080, resetsAt: ${SECONDARY_RESET} },
  spendControlReached: false,
  ...extra,
});
const results = {
  open: { rateLimits: bucket(20), rateLimitsByLimitId: { codex: bucket(20) } },
  exhausted: { rateLimits: bucket(100), rateLimitsByLimitId: { codex: bucket(100) } },
  spend: { rateLimitsByLimitId: { codex: bucket(20, { spendControlReached: true }) } },
  legacy: { rateLimits: bucket(20) },
  empty: { accountId: 'a' },
};
// Raw descriptors, never process.stdin or process.stdout (F-70 D1): inside
// Codex's sandbox a Node child's stream objects on a socket are dummies.
const retry = (fn) => {
  for (;;) {
    try {
      return fn();
    } catch (err) {
      if (err.code !== 'EAGAIN') throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
};
const reply = (message) => {
  const bytes = Buffer.from(JSON.stringify(message) + '\\n');
  for (let off = 0; off < bytes.length; ) off += retry(() => writeSync(1, bytes, off));
};
const chunk = Buffer.alloc(65536);
const decoder = new TextDecoder();
let buffer = '';
for (;;) {
  const n = retry(() => readSync(0, chunk));
  if (n === 0) break;
  buffer += decoder.decode(chunk.subarray(0, n), { stream: true });
  let nl;
  while ((nl = buffer.indexOf('\\n')) >= 0) {
    const message = JSON.parse(buffer.slice(0, nl));
    buffer = buffer.slice(nl + 1);
    if (message.method === 'initialize') {
      reply({ method: 'remoteControl/status/changed', params: { status: 'disabled' } });
      reply({ id: message.id, result: { userAgent: 'fake' } });
    } else if (message.method === 'account/rateLimits/read') {
      if (mode === 'hang') continue;
      if (mode === 'exit') process.exit(3);
      if (mode === 'error') reply({ id: message.id, error: { code: -32603, message: 'not logged in' } });
      else reply({ id: message.id, result: results[mode] });
    }
  }
}
// Held open like the real one, until it is stopped.
setInterval(() => {}, 60_000);
`;

/**
 * A temp dir with an executable `codex` that is a fake `codex app-server`.
 * @returns {string} the directory, for the front of a `PATH`
 */
export function fakeCodexAppServer() {
  const dir = mkTempDir('bl-fake-codex-app-server-');
  writeFileSync(join(dir, 'codex'), `#!${process.execPath}\n${SCRIPT}`, { mode: 0o755 });
  return dir;
}
