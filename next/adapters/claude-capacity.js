/**
 * claude-capacity.js — read the Claude account's quota from Claude Code's
 * OAuth usage endpoint, and map the answer to quota windows (F-154 D5;
 * carried from `src/agents/claude-capacity.js` and `claudeCapacity` of
 * `src/agents/claude.js`, S-1143).
 *
 * `readClaudeUsage` reads the OAuth token that Claude Code stores in
 * `<config dir>/.credentials.json`, asks `GET /api/oauth/usage` with the
 * headers of Claude Code's own usage display, and gives `{ ok: true, body }`,
 * or `{ ok: false, error }` with the reason. `claudeWindows` maps the body.
 *
 * The endpoint is undocumented. The token is never refreshed: Claude Code
 * owns it, and a refresh would rotate it under a running session. No error
 * message holds the token.
 */

import { readFile } from 'fs/promises';
import { remainingPercent } from './quota.js';

/** @typedef {import('./quota.js').Window} Window */

/** Claude Code's OAuth usage endpoint. */
export const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';

/** How long the usage request may take before it is abandoned. */
export const CLAUDE_CAPACITY_TIMEOUT_MS = 10_000;

/**
 * The OAuth token in the credentials file's `text` (read from `path`):
 * `claudeAiOauth.accessToken`, unless `claudeAiOauth.expiresAt` (epoch
 * milliseconds) is at or before `now`. A missing `expiresAt` keeps the token.
 * @param {string} text
 * @param {string} path
 * @param {number} [now]
 * @returns {{ token: string } | { error: string }}
 */
export function readClaudeToken(text, path, now = Date.now()) {
  const missing = { error: `no Claude OAuth token in ${path}; run claude to log in` };
  let oauth;
  try {
    oauth = JSON.parse(text)?.claudeAiOauth;
  } catch {
    return missing;
  }
  const token = oauth?.accessToken;
  if (typeof token !== 'string' || token === '') return missing;
  const expiresAt = oauth.expiresAt;
  if (Number.isFinite(expiresAt) && expiresAt <= now) {
    const at = new Date(expiresAt);
    const when = Number.isFinite(at.getTime()) ? at.toISOString() : String(expiresAt);
    return { error: `the Claude OAuth token expired at ${when}; run claude to refresh it` };
  }
  return { token };
}

/**
 * GET the usage endpoint at `url` with the token from `credentials`, within
 * `timeoutMs`. Never rejects. A non-200 body is cancelled unread.
 * @param {{ credentials: string, url?: string, timeoutMs?: number, now?: number }} opts
 * @returns {Promise<{ ok: true, body: unknown } | { ok: false, error: string }>}
 */
export async function readClaudeUsage({
  credentials,
  url = CLAUDE_USAGE_URL,
  timeoutMs = CLAUDE_CAPACITY_TIMEOUT_MS,
  now = Date.now(),
}) {
  const fail = (/** @type {string} */ error) => ({ ok: /** @type {const} */ (false), error });
  let text;
  try {
    text = await readFile(credentials, 'utf8');
  } catch (error) {
    return fail(
      error?.code === 'ENOENT' ? `no Claude credentials at ${credentials}; run claude to log in` : error.message,
    );
  }
  const read = readClaudeToken(text, credentials, now);
  if ('error' in read) return fail(read.error);
  const { token } = read;
  try {
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        'anthropic-beta': 'oauth-2025-04-20',
        'Content-Type': 'application/json',
        'User-Agent': 'claude-code/1.0.0',
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status !== 200) {
      await res.body?.cancel();
      return fail(`the Claude usage endpoint answered HTTP ${res.status}`);
    }
    const body = await res.text();
    try {
      return { ok: true, body: JSON.parse(body) };
    } catch {
      return fail('the Claude usage endpoint answered with a body that is not JSON');
    }
  } catch (error) {
    if (error?.name === 'TimeoutError') {
      return fail(`the Claude usage endpoint did not answer within ${timeoutMs / 1000}s`);
    }
    // fetch names a header value it refuses, and the token is one.
    const cause = String(error?.cause?.message ?? error?.message ?? error).replaceAll(token, '<token>');
    return fail(`the Claude usage endpoint could not be reached: ${cause}`);
  }
}

/** Whether `value` is an object that is not an array or `null`. */
const isObject = (/** @type {unknown} */ value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Whether `v` is a string with text other than blanks. */
const isText = (/** @type {unknown} */ v) => typeof v === 'string' && v.trim() !== '';

/**
 * Whether a model-scoped limit's `scope.model` names `model` (S-1143,
 * case-insensitive): its `id` is the model, or its `display_name` is the
 * model or one dash-separated part of it (`Fable` ↔ `fable`,
 * `claude-fable-5-2`). A profile with no model matches none.
 * @param {{ id?: unknown, display_name?: unknown }} scopeModel
 * @param {string|null} model
 */
function scopedModelMatches(scopeModel, model) {
  if (model === null) return false;
  const m = model.toLowerCase();
  if (typeof scopeModel.id === 'string' && scopeModel.id.toLowerCase() === m) return true;
  if (typeof scopeModel.display_name !== 'string') return false;
  const name = scopeModel.display_name.toLowerCase();
  return name === m || m.split('-').includes(name);
}

/**
 * A limit's window name: `claude 5h`, `claude 7d`, `claude 7d Fable`. A
 * `display_name`, `id` or `kind` that is not a string, or is blank, does not
 * name it.
 * @param {{ kind?: unknown, scope?: any }} limit
 */
function windowName({ kind, scope }) {
  if (kind === 'session') return 'claude 5h';
  if (kind === 'weekly_all') return 'claude 7d';
  if (kind === 'weekly_scoped') {
    const m = scope?.model;
    const label = /** @type {string|undefined} */ ([m?.display_name, m?.id].find(isText))?.trim() ?? '';
    return `claude 7d ${label}`.trim();
  }
  return isText(kind) ? `claude ${/** @type {string} */ (kind).trim()}` : 'claude';
}

/**
 * The quota windows of the profile with `model` that a usage-endpoint `body`
 * gives (S-1143), or why there are none. The limits are `body.limits`, else
 * (when `limits` is `null` or absent) `five_hour` and `seven_day`
 * (`utilization`) as the `session` and `weekly_all` limits. A limit with
 * `scope: null` applies to every model; a model-scoped one only when
 * `scopedModelMatches`; any other scope is left out. Each kept limit is a
 * window, with `remaining_percent` = 100 - `percent`, from 0 to 100.
 * `extra_usage` and `spend` are not read: bl never spends paid credits on its
 * own. A body that is not an object, limits that are not a list, a fallback
 * window that is not an object, a `percent` that is not a number, a
 * `resets_at` that is not a time string, `null` or absent, and no window at
 * all each give `why`.
 * @param {unknown} body
 * @param {string|null} model
 * @returns {{ windows: Window[] } | { why: string }}
 */
export function claudeWindows(body, model) {
  const unreadable = (/** @type {string} */ what, /** @type {string} */ name, /** @type {unknown} */ value) => ({
    why: `the Claude usage endpoint reported ${what} (${name}: ${JSON.stringify(value)})`,
  });
  if (!isObject(body)) return { why: 'the Claude usage endpoint returned no usage' };
  const b = /** @type {Record<string, any>} */ (body);
  let limits = b.limits;
  if (limits != null && !Array.isArray(limits)) return unreadable('limits that are not a list', 'limits', limits);
  if (limits == null) {
    const fallback = [
      ['session', b.five_hour],
      ['weekly_all', b.seven_day],
    ].filter(([, w]) => w != null);
    const bad = fallback.find(([, w]) => !isObject(w));
    if (bad) return unreadable('a window that is not an object', windowName({ kind: bad[0] }), bad[1]);
    limits = fallback.map(([kind, w]) => ({ kind, percent: w.utilization, resets_at: w.resets_at, scope: null }));
  }
  /** @type {Window[]} */
  const windows = [];
  for (const limit of limits) {
    if (!isObject(limit)) continue;
    const s = limit.scope;
    const applies =
      s == null || (isObject(s) && isObject(s.model) && s.surface == null && scopedModelMatches(s.model, model));
    if (!applies) continue;
    const name = windowName(limit);
    if (!Number.isFinite(limit.percent)) return unreadable('a percent that is not a number', name, limit.percent);
    const r = limit.resets_at;
    if (r != null && typeof r !== 'string') return unreadable('a reset that is not a time', name, r);
    const at = r == null ? null : new Date(r);
    if (at !== null && !Number.isFinite(at.getTime())) return unreadable('a reset that is not a time', name, r);
    windows.push({
      name,
      remaining_percent: remainingPercent(limit.percent),
      resets_at: at === null ? null : at.toISOString(),
    });
  }
  if (windows.length === 0) return { why: 'the Claude usage endpoint reported no quota windows' };
  return { windows };
}
