/**
 * `allowSuggestions` and `clearDenials` of `next/engine/allow.js` (F-157 D4) on a written denial log.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'fs';
import { allowBacklog, denialLine } from '../test/helpers/allow-backlog.js';
import { stderrOf } from '../test/helpers/streams.js';
import { allowSuggestions, clearDenials } from './allow.js';

test('allowSuggestions gives one suggestion per new pattern in the order of first sight, and skips a bad line with one warning', () => {
  const ctx = allowBacklog([
    denialLine('sonnet', 'Bash', { command: 'npm test' }),
    denialLine('sonnet', 'Bash', { command: 'git status' }),
    denialLine('sonnet', 'Read', { file_path: '/srv/data/a.txt' }),
    'not json',
    denialLine('sonnet', 'Bash', { command: 'npm run build' }),
    denialLine('nobody', 'Bash', { command: 'ls' }),
    denialLine('sonnet', 'Bash', { command: 'rm -rf build' }),
    denialLine('gpt', 'Bash', { command: 'ls' }),
    '',
    denialLine('sonnet', 'Bash', { command: 'npm ci' }),
  ]);
  const { value, chunks } = stderrOf(() => allowSuggestions(ctx));
  assert.deepEqual(value, [
    { pattern: 'npm:*', example: 'npm test', count: 3 },
    { pattern: 'Read(//srv/data/**)', example: '/srv/data/a.txt', count: 1 },
  ]);
  const [parse, ...rest] = chunks.join('').split('\n').filter(Boolean);
  // The parse error's words are the JSON parser's own.
  assert.match(parse, /^warning: \.bl\/denials\.jsonl line 4 is skipped: \S/);
  assert.deepEqual(rest, [
    "warning: .bl/denials.jsonl line 6 is skipped: the profile 'nobody' is not in config/agents.yaml",
    'warning: .bl/denials.jsonl line 8 is skipped: the codex adapter suggests no pattern',
  ]);
});

test('allowSuggestions skips malformed denial records with one warning each, and suggests no pattern for them (F-157 review 1)', () => {
  const malformed = [
    JSON.stringify({ profile: 'sonnet', tool: 'Bash', input: { command: '' } }),
    JSON.stringify({ profile: 'sonnet', tool: 'Bash', input: null }),
    JSON.stringify({ profile: 'sonnet', tool: 'Bash', input: {} }),
    JSON.stringify({ profile: 'sonnet', tool: 'Read', input: {} }),
    JSON.stringify({ profile: 'sonnet', tool: 'Edit', input: { file_path: 12 } }),
    JSON.stringify({ profile: 'sonnet', tool: 'Write', input: { file_path: 'rel/a.md' } }),
    JSON.stringify({ profile: 'sonnet', input: { command: 'x' } }),
    JSON.stringify({ profile: 'sonnet', tool: 'Bash' }),
    'null',
    '[]',
  ];
  const ctx = allowBacklog([...malformed, denialLine('sonnet', 'Bash', { command: 'npm test' })]);
  const { value, chunks } = stderrOf(() => allowSuggestions(ctx));
  assert.deepEqual(value, [{ pattern: 'npm:*', example: 'npm test', count: 1 }]);
  const warnings = chunks.join('').split('\n').filter(Boolean);
  assert.equal(warnings.length, malformed.length, warnings.join('\n'));
  for (const [index, warning] of warnings.entries()) {
    assert.match(warning, new RegExp(`^warning: \\.bl/denials\\.jsonl line ${index + 1} is skipped: `));
  }
});

test('with no denial log there is no suggestion; clearDenials deletes the log, and a missing one is no error', () => {
  const ctx = allowBacklog([denialLine('sonnet', 'Bash', { command: 'make' })]);
  assert.equal(existsSync(ctx.log), true);
  clearDenials(ctx);
  assert.equal(existsSync(ctx.log), false);
  clearDenials(ctx);
  assert.deepEqual(allowSuggestions(ctx), []);
});
