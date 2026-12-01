/**
 * The CLI-neutral tool patterns of `next/adapters/patterns.js` (F-154 A1):
 * which ones name a tool (`toolRule`), and which ones are commands
 * (`commandOf`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commandOf, patternFault, toolRule } from './patterns.js';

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
  ['mcp__my-srv__fetch(*)', 'mcp__my-srv__fetch(*)', null],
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

test('patternFault passes every pattern of the table, and names each pattern that is not one (F-157 D4)', () => {
  for (const [pattern] of PATTERNS) assert.equal(patternFault(pattern), null, pattern);
  const faults = [
    ['', "'' is empty or has a space at an end"],
    [' npm:*', "' npm:*' is empty or has a space at an end"],
    ['npm:* ', "'npm:* ' is empty or has a space at an end"],
    [':*', "':*' names no command"],
    ['Read()', "'Read()' is not Tool or Tool(<argument>)"],
    ['undefined (*)', "'undefined (*)' is not Tool or Tool(<argument>)"],
    ['(x)', "'(x)' is not Tool or Tool(<argument>)"],
  ];
  for (const [pattern, fault] of faults) assert.equal(patternFault(pattern), fault, pattern);
});

test('patternFault_rejects_unfinished_tool_rules: a Claude or a CLI-neutral tool rule with no closing parenthesis (F-157 review 2)', () => {
  const unfinished = [
    'Read(//srv/**',
    'Edit(//srv/**',
    'fs:read(//srv/**',
    'fs:edit(//srv/**',
    'Bash(git status:*',
    'WebFetch(domain:x',
    'mcp__srv__fetch(',
    'mcp__my-srv__fetch(*',
    'fs:read(',
  ];
  for (const pattern of unfinished) {
    assert.equal(patternFault(pattern), `'${pattern}' is a tool rule with no closing ')'`, pattern);
  }
});
