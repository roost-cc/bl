/**
 * The Claude capacity reader and its mapping of `next/adapters/claude-capacity.js`
 * (F-154 D5; carried from `test/unit/claude-capacity.test.js` and
 * `test/integration/claude-capacity.test.js`, S-1143). The reader asks a
 * local HTTP server, never the real endpoint.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'path';
import { answer, credentialsFile, TOKEN, usageFixture, usageServer } from '../test/helpers/claude-usage.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { claudeWindows, readClaudeToken, readClaudeUsage } from './claude-capacity.js';

const PROBE1 = () => JSON.parse(usageFixture('2026-10-29'));
const PROBE2 = () => JSON.parse(usageFixture('2026-11-10'));

const FIVE_HOUR = '2026-10-29T19:50:00.371Z';
const SEVEN_DAY = '2026-10-30T13:00:00.371Z';

/** The windows of `claudeWindows(body, model)`, as `[name, remaining_percent, resets_at]` rows. */
function rows(/** @type {unknown} */ body, /** @type {string|null} */ model) {
  const quota = claudeWindows(body, model);
  assert.ok('windows' in quota, JSON.stringify(quota));
  return quota.windows.map((w) => [w.name, w.remaining_percent, w.resets_at]);
}

/** Why `claudeWindows(body, model)` gives no windows. */
function why(/** @type {unknown} */ body, model = 'opus') {
  const quota = claudeWindows(body, model);
  assert.ok('why' in quota, JSON.stringify(quota));
  return quota.why;
}

test('a 200 with the usage body is ok, asked with the token and the beta header', async () => {
  const s = await usageServer(answer(200, usageFixture('2026-11-10')));
  try {
    const out = await readClaudeUsage({ credentials: credentialsFile(), url: s.url });
    assert.deepEqual(out, { ok: true, body: PROBE2() });
    assert.equal(s.requests.length, 1);
    assert.equal(s.requests[0].authorization, `Bearer ${TOKEN}`);
    assert.equal(s.requests[0]['anthropic-beta'], 'oauth-2025-04-20');
    assert.equal(s.requests[0]['user-agent'], 'claude-code/1.0.0');
  } finally {
    await s.close();
  }
});

test('a non-200, a body that is not JSON, no answer in time and a closed port each give the reason', async () => {
  const cases = [
    [answer(401, '{"error":"unauthorized"}'), {}, 'the Claude usage endpoint answered HTTP 401'],
    [answer(200, '<html>', 'text/html'), {}, 'the Claude usage endpoint answered with a body that is not JSON'],
    [() => {}, { timeoutMs: 200 }, 'the Claude usage endpoint did not answer within 0.2s'],
  ];
  for (const [handler, opts, error] of /** @type {any[]} */ (cases)) {
    const s = await usageServer(handler);
    try {
      const out = await readClaudeUsage({ credentials: credentialsFile(), url: s.url, ...opts });
      assert.deepEqual(out, { ok: false, error });
    } finally {
      await s.close();
    }
  }
  const s = await usageServer(answer(200, '{}'));
  await s.close();
  const out = await readClaudeUsage({ credentials: credentialsFile(), url: s.url });
  assert.equal(out.ok, false);
  assert.match(/** @type {any} */ (out).error, /^the Claude usage endpoint could not be reached: /);
  assert.ok(!(/** @type {any} */ (out).error.includes(TOKEN)));
});

test('a token that fetch refuses as a header value never shows in the error', async () => {
  const s = await usageServer(answer(200, '{}'));
  try {
    const out = await readClaudeUsage({ credentials: credentialsFile({ accessToken: `${TOKEN}\nx` }), url: s.url });
    assert.equal(out.ok, false);
    assert.match(/** @type {any} */ (out).error, /could not be reached/);
    assert.ok(!(/** @type {any} */ (out).error.includes(TOKEN)));
    assert.equal(s.requests.length, 0);
  } finally {
    await s.close();
  }
});

test('no credentials file, or an expired token, gives the reason and sends no request', async () => {
  const s = await usageServer(answer(200, '{}'));
  try {
    const missing = join(mkTempDir('bl-claude-none-'), '.credentials.json');
    assert.deepEqual(await readClaudeUsage({ credentials: missing, url: s.url }), {
      ok: false,
      error: `no Claude credentials at ${missing}; run claude to log in`,
    });
    const expired = await readClaudeUsage({
      credentials: credentialsFile({ accessToken: TOKEN, expiresAt: Date.now() - 1000 }),
      url: s.url,
    });
    assert.equal(expired.ok, false);
    assert.match(
      /** @type {any} */ (expired).error,
      /^the Claude OAuth token expired at .*; run claude to refresh it$/,
    );
    assert.equal(s.requests.length, 0);
  } finally {
    await s.close();
  }
});

test('readClaudeToken reads claudeAiOauth.accessToken and refuses a missing or expired one', () => {
  const path = '/c/.credentials.json';
  const now = Date.parse('2026-11-10T00:00:00Z');
  const missing = `no Claude OAuth token in ${path}; run claude to log in`;
  for (const text of ['not json', '{}', '{"claudeAiOauth":{}}', '{"claudeAiOauth":{"accessToken":""}}', 'null']) {
    assert.deepEqual(readClaudeToken(text, path, now), { error: missing }, text);
  }
  const creds = (/** @type {number|undefined} */ expiresAt) =>
    JSON.stringify({ claudeAiOauth: { accessToken: 'tok', expiresAt } });
  assert.deepEqual(readClaudeToken(creds(now - 1000), path, now), {
    error: 'the Claude OAuth token expired at 2026-11-09T23:59:59.000Z; run claude to refresh it',
  });
  assert.deepEqual(readClaudeToken(creds(1794303620163), path, now), { token: 'tok' });
  assert.deepEqual(readClaudeToken(creds(undefined), path, now), { token: 'tok' }, 'no expiresAt keeps the token');
});

test('claudeWindows maps probe 1: the Fable limit applies only to a Fable model; extra_usage changes nothing', () => {
  assert.deepEqual(rows(PROBE1(), 'opus'), [
    ['claude 5h', 95, FIVE_HOUR],
    ['claude 7d', 30, SEVEN_DAY],
  ]);
  assert.equal(PROBE1().extra_usage.spend_limit_reached, true, 'the fixture has the spend limit reached');
  assert.deepEqual(rows(PROBE1(), 'fable'), [
    ['claude 5h', 95, FIVE_HOUR],
    ['claude 7d', 30, SEVEN_DAY],
    ['claude 7d Fable', 31, SEVEN_DAY],
  ]);
});

test('claudeWindows maps probe 2: one weekly window; a profile with no model leaves the Fable limit out', () => {
  assert.deepEqual(rows(PROBE2(), 'opus'), [['claude 7d', 34, '2026-11-13T12:59:59.825Z']]);
  assert.deepEqual(rows(PROBE2(), null), rows(PROBE2(), 'opus'));
  assert.equal(rows(PROBE2(), 'FABLE').length, 2, 'case-insensitive');
  assert.equal(rows(PROBE2(), 'claude-fable-5-2').length, 2, 'a dash-separated part of the model');
});

test('a model-scoped limit applies by id; a display_name that is not text does not name it; another scope is left out', () => {
  const byId = PROBE1();
  byId.limits[2].scope.model = { id: 'opus', display_name: null };
  assert.equal(rows(byId, 'opus')[2][0], 'claude 7d opus');
  assert.equal(rows(byId, 'sonnet').length, 2);
  for (const display_name of [{}, [], 5, true, '', '  ']) {
    byId.limits[2].scope.model.display_name = display_name;
    assert.equal(rows(byId, 'opus')[2][0], 'claude 7d opus', JSON.stringify(display_name));
  }
  for (const scope of [{ model: { id: null, display_name: 'Fable' }, surface: 'web' }, { model: 'Fable' }, 'Fable']) {
    const other = PROBE1();
    other.limits[2].scope = scope;
    assert.equal(rows(other, 'fable').length, 2, JSON.stringify(scope));
  }
});

test('with no limits, five_hour and seven_day are the windows; null or absent is no window', () => {
  const { limits: _limits, ...body } = PROBE1();
  assert.deepEqual(rows(body, 'opus'), [
    ['claude 5h', 95, FIVE_HOUR],
    ['claude 7d', 30, SEVEN_DAY],
  ]);
  const { limits: _l2, ...body2 } = PROBE2();
  assert.deepEqual(rows(body2, 'opus'), [['claude 7d', 34, '2026-11-13T12:59:59.825Z']]);
  assert.equal(rows({ limits: null, five_hour: body.five_hour }, 'opus').length, 1);
});

test('a limit of another kind is named by its kind; a percent past 0 or 100 is held to them', () => {
  assert.deepEqual(
    rows(
      {
        limits: [
          { kind: 'daily', percent: 40, resets_at: null, scope: null },
          { kind: '  ', percent: 130, resets_at: null, scope: null },
          { percent: -20, resets_at: null, scope: null },
        ],
      },
      'opus',
    ),
    [
      ['claude daily', 60, null],
      ['claude', 0, null],
      ['claude', 100, null],
    ],
  );
});

test('claudeWindows gives why for a body it cannot read', () => {
  assert.equal(why(null), 'the Claude usage endpoint returned no usage');
  assert.equal(why([]), 'the Claude usage endpoint returned no usage');
  assert.equal(why({}), 'the Claude usage endpoint reported no quota windows');
  assert.equal(why({ limits: [] }), 'the Claude usage endpoint reported no quota windows');
  assert.equal(why({ limits: 5 }), 'the Claude usage endpoint reported limits that are not a list (limits: 5)');
  assert.equal(
    why({ five_hour: 100 }),
    'the Claude usage endpoint reported a window that is not an object (claude 5h: 100)',
  );
  const limit = (/** @type {Record<string, unknown>} */ over) => ({
    limits: [{ kind: 'session', percent: 100, resets_at: '2030-01-01T00:00:00Z', scope: null, ...over }],
  });
  for (const [value, shown] of [
    ['100', '"100"'],
    [null, 'null'],
    [Number.NaN, 'null'],
    [{}, '{}'],
  ]) {
    assert.equal(
      why(limit({ percent: value })),
      `the Claude usage endpoint reported a percent that is not a number (claude 5h: ${shown})`,
    );
  }
  for (const [value, shown] of [
    ['soon', '"soon"'],
    ['', '""'],
    [0, '0'],
    [false, 'false'],
    [[], '[]'],
  ]) {
    assert.equal(
      why(limit({ resets_at: value })),
      `the Claude usage endpoint reported a reset that is not a time (claude 5h: ${shown})`,
    );
  }
  // A limit that does not apply to the profile is left out before its percent is read.
  const other = PROBE1();
  other.limits[2].percent = '100';
  assert.equal(rows(other, 'opus').length, 2);
  assert.match(why(other, 'fable'), /a percent that is not a number/);
});
