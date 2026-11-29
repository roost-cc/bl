/**
 * The locale, the surface and the partial variants of `next/config/locale.js`
 * (F-154, Decision A4), on plain values. The render through the `agent` step
 * is in `steps/agent.test.js` and `engine/agent-step.test.js`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localeOf, normalizeLocale, surfaceOf, variantPartial } from './locale.js';

test('normalizeLocale drops the codeset and the modifier, lowers the language and joins the region with _', () => {
  const rows = [
    ['de_CH', 'de_CH'],
    ['de-CH', 'de_CH'],
    ['fr_FR.UTF-8', 'fr_FR'],
    ['ca_ES@valencia', 'ca_ES'],
    ['EN', 'en'],
    [' pt_BR ', 'pt_BR'],
    ['C', null],
    ['POSIX', null],
    ['C.UTF-8', null],
    ['', null],
    [undefined, null],
    [7, null],
  ];
  for (const [input, want] of rows) assert.equal(normalizeLocale(input), want, String(input));
});

test("localeOf takes backlog.yaml's locale, else BL_LOCALE, LC_ALL and LANG, the first that names a locale", () => {
  const env = { BL_LOCALE: 'it_IT', LC_ALL: 'es_ES.UTF-8', LANG: 'en_US.UTF-8' };
  assert.equal(localeOf({ locale: 'de_CH' }, env), 'de_CH');
  assert.equal(localeOf({}, env), 'it_IT');
  assert.equal(localeOf(undefined, { ...env, BL_LOCALE: '' }), 'es_ES');
  assert.equal(localeOf({ locale: 'C' }, { LC_ALL: 'POSIX', LANG: 'fr_FR.UTF-8' }), 'fr_FR');
  assert.equal(localeOf({}, {}), null);
});

test("surfaceOf takes backlog.yaml's surface, else BL_SURFACE, else claude-code with CLAUDECODE=1", () => {
  assert.equal(surfaceOf({ surface: 'VSCode' }, { BL_SURFACE: 'zed', CLAUDECODE: '1' }), 'vscode');
  assert.equal(surfaceOf({}, { BL_SURFACE: 'zed', CLAUDECODE: '1' }), 'zed');
  // BL_SURFACE=none turns the surface off, also under Claude Code.
  assert.equal(surfaceOf({}, { BL_SURFACE: 'none', CLAUDECODE: '1' }), null);
  assert.equal(surfaceOf(undefined, { CLAUDECODE: '1' }), 'claude-code');
  assert.equal(surfaceOf({ surface: 'no spaces' }, { CLAUDECODE: '0' }), null);
  assert.equal(surfaceOf({}, {}), null);
});

// Every value that normalizes to null turns the surface off, from either source, under BL_SURFACE and Claude Code.
for (const value of ['none', 'NONE', 'null', '', '  ', 'no spaces', 'a/b']) {
  test(`surfaceOfHonorsConfiguredNone: ${JSON.stringify(value)}`, () => {
    assert.equal(surfaceOf({ surface: value }, { BL_SURFACE: 'zed', CLAUDECODE: '1' }), null, 'backlog.yaml');
    assert.equal(surfaceOf({}, { BL_SURFACE: value, CLAUDECODE: '1' }), null, 'BL_SURFACE');
  });
}

test('variantPartial gives the first defined of the adapter and locale variants, then the plain name', () => {
  const names = ['p.replay.de_CH', 'p.replay.de', 'p.replay', 'p.de_CH', 'p.de', 'p'];
  // With every variant defined but the first n, the lookup gives the n-th.
  for (const [i, want] of names.entries()) {
    const defined = new Map(names.slice(i).map((name) => [name, name]));
    assert.equal(variantPartial((name) => defined.get(name), { adapter: 'replay', locale: 'de_CH' })('p'), want);
  }
  const all = new Map(names.map((name) => [name, name]));
  const lookup = (/** @type {string} */ name) => all.get(name);
  assert.equal(variantPartial(lookup, { adapter: 'replay', locale: 'fr_FR' })('p'), 'p.replay');
  assert.equal(variantPartial(lookup, { adapter: 'codex', locale: 'de' })('p'), 'p.de');
  assert.equal(variantPartial(lookup, { adapter: 'codex', locale: null })('p'), 'p');
  assert.equal(variantPartial(lookup, { adapter: 'replay', locale: null })('q'), undefined);
});
