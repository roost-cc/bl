/**
 * claude-usage.js — a Claude credentials file and a local usage endpoint, for
 * the capacity tests of the `claude` adapter (F-154 D1). No test asks the
 * real endpoint.
 */

import { readFileSync, writeFileSync } from 'fs';
import { createServer } from 'http';
import { join } from 'path';
import { mkTempDir } from './tempdir.js';

/** The token of `credentialsFile`. */
export const TOKEN = 'sk-ant-oat01-test-token';

/**
 * The text of a usage answer of `next/test/fixtures/claude-usage/`.
 * @param {string} name  `2026-10-29` or `2026-11-10`
 */
export const usageFixture = (name) =>
  readFileSync(new URL(`../fixtures/claude-usage/${name}.json`, import.meta.url), 'utf8');

/**
 * A credentials file `.credentials.json` in a new config directory, as Claude Code writes it.
 * @param {Record<string, unknown>} [oauth]  its `claudeAiOauth`
 * @returns {string} the file's path
 */
export function credentialsFile(oauth = { accessToken: TOKEN, expiresAt: Date.now() + 3_600_000 }) {
  const path = join(mkTempDir('bl-claude-config-'), '.credentials.json');
  writeFileSync(path, JSON.stringify({ claudeAiOauth: oauth }));
  return path;
}

/**
 * A handler that answers `status` with `body`.
 * @param {number} status
 * @param {string} body
 * @param {string} [type]
 */
export const answer =
  (status, body, type = 'application/json') =>
  (/** @type {import('http').IncomingMessage} */ _req, /** @type {import('http').ServerResponse} */ res) => {
    res.writeHead(status, { 'content-type': type });
    res.end(body);
  };

/**
 * A server on 127.0.0.1 that answers with `handler` and records each request's headers.
 * @param {(req: import('http').IncomingMessage, res: import('http').ServerResponse) => void} handler
 */
export async function usageServer(handler) {
  /** @type {import('http').IncomingHttpHeaders[]} */
  const requests = [];
  /** @type {Set<import('net').Socket>} */
  const sockets = new Set();
  const server = createServer((req, res) => {
    requests.push(req.headers);
    handler(req, res);
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const url = `http://127.0.0.1:${/** @type {import('net').AddressInfo} */ (server.address()).port}/api/oauth/usage`;
  const close = async () => {
    for (const s of sockets) s.destroy();
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  };
  return { url, requests, close };
}
