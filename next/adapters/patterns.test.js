/**
 * The CLI-neutral tool patterns of `next/adapters/patterns.js` (F-154 A1):
 * which ones name a tool (`toolRule`), and which ones are commands
 * (`commandOf`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commandOf, toolRule } from './patterns.js';

// [pattern, toolRule, commandOf]
const PATTERNS = [
  ['fs:read', 'Read', null],
  ['fs:write', 'Write', null],
  ['fs:edit', 'Edit', null],
  ['fs:glob', 'Glob', null],
  ['fs:grep', 'Grep', null],
  ['agent:spawn', 'Agent', null],
  ['plan:exit', 'ExitPlanMode', null],
  ['fs:read(//a/**)', 'Read(//a/**)', null],
  ['fs:write(//b/**)', 'Write(//b/**)', null],
  ['Edit', 'Edit', null],
  ['WebFetch(domain:x)', 'WebFetch(domain:x)', null],
  ['Bash(git status:*)', 'Bash(git status:*)', 'git status:*'],
  ['Bash( npm test )', 'Bash( npm test )', 'npm test'],
  ['git status:*', null, 'git status:*'],
  ['npm test', null, 'npm test'],
  ['WebFetch', null, 'WebFetch'],
  ['fs:unknown', null, 'fs:unknown'],
];

for (const [pattern, tool, command] of PATTERNS) {
  test(`toolRule and commandOf: ${pattern}`, () => {
    assert.equal(toolRule(pattern), tool);
    assert.equal(commandOf(pattern), command);
  });
}
