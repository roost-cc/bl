/**
 * Every shell command that a step's message suggests (`git -C …`, `rm -rf …`) puts each value through
 * `shellWord`, so that a path with a space, a quote or a glob stays one shell word (F-183). The behaviour of
 * the commands of `cleanup` and `join` is in their own tests; this check covers every step, `prepare` too.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';

const DIR = import.meta.dirname;

/** A suggested command in a source line: from `git -C ` or `rm -rf ` to the closing backtick (`\``) or `)`. */
const COMMAND = /(?:git -C|rm -rf) (?:(?!\\`|\)\s*[;.]|\);).)*/g;

test('recovery_commands_quote_every_value: each value in a suggested command of next/steps is a shellWord', () => {
  /** @type {string[]} */
  const found = [];
  for (const file of readdirSync(DIR).filter((name) => name.endsWith('.js') && !name.endsWith('.test.js'))) {
    for (const [index, line] of readFileSync(join(DIR, file), 'utf8').split('\n').entries()) {
      for (const [command] of line.matchAll(COMMAND)) {
        found.push(`${file}:${index + 1}`);
        for (const [value] of command.matchAll(/\$\{[^}]*\}?/g)) {
          assert.ok(value.startsWith('${shellWord('), `${file}:${index + 1}: ${value} in ${command}`);
        }
      }
    }
  }
  // cleanup's rm -rf, join's merge --abort and prepare's three commands: the check is not empty.
  assert.ok(found.length >= 5, `found only ${found.join(', ')}`);
});
