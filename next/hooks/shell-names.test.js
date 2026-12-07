/**
 * The copy of the shells' names in `shell-names.js` (S-1896) holds every name
 * that bash and zsh print. The zsh test skips when zsh is not installed; the
 * bash test fails when bash is missing.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SHELL_BUILTINS, SHELL_RESERVED_WORDS, SHELL_VARIABLES } from './shell-names.js';
import { spawnSyncFiles } from '../lib/child-stdio.js';

/** The lines that `script` prints in `shell` with an empty environment, or null when the shell does not run. */
function printed(shell, flags, script) {
  const r = spawnSyncFiles('env', ['-i', shell, ...flags, '-c', script], { encoding: 'utf8', stdio: 'pipe' });
  return r.status === 0 ? String(r.stdout).split('\n').filter(Boolean) : null;
}

// [shell, flags, the scripts that print its reserved words, its builtins and reserved words, and its variables]
const SHELLS = [
  ['bash', ['--norc', '--noprofile'], 'compgen -k', 'compgen -b -k', 'compgen -v'],
  [
    'zsh',
    ['-f'],
    'print -rl -- ${(k)reswords}',
    'print -rl -- ${(k)builtins} ${(k)reswords}',
    'print -rl -- ${(k)parameters[(R)*special*]}',
  ],
];

for (const [shell, flags, reserved, builtins, variables] of SHELLS) {
  test(`shell-names holds every builtin, reserved word and variable that ${shell} prints`, (t) => {
    const words = printed(shell, flags, builtins);
    if (words === null && shell === 'zsh') return t.skip('zsh is not installed');
    assert.notEqual(words, null, `${shell} does not run`);
    assert.deepEqual(
      printed(shell, flags, reserved)?.filter((w) => !SHELL_RESERVED_WORDS.has(w)),
      [],
      `${shell}: reserved words`,
    );
    assert.deepEqual(
      words?.filter((w) => !SHELL_BUILTINS.has(w)),
      [],
      `${shell}: builtins`,
    );
    // zsh also prints the special parameters `#`, `$`, `?` …, which no assignment can name.
    const names = printed(shell, flags, variables)?.filter((w) => /^[A-Za-z_]\w*$/.test(w));
    assert.deepEqual(
      names?.filter((w) => !SHELL_VARIABLES.has(w)),
      [],
      `${shell}: variables`,
    );
  });
}
