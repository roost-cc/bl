/** `runInTerminal`: a command line on the operator's terminal, its status, and no history line (F-206 D2). */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { join } from 'path';
import { recording } from '../test/helpers/recording.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { runInTerminal } from './terminal.js';

test('runInTerminal runs the line in cwd with name as $0 and args as "$@"', async () => {
  const cwd = mkTempDir('bl-terminal-');
  const status = await runInTerminal('printf "%s\\n" "$0" "$@" > out', 'bl top', ['a b', '--json'], cwd);
  assert.equal(status, 0);
  assert.equal(readFileSync(join(cwd, 'out'), 'utf8'), 'bl top\na b\n--json\n');
});

test("runInTerminal gives the program's exit status", async () => {
  assert.equal(await runInTerminal('exit 3', 'bl x', [], mkTempDir('bl-terminal-')), 3);
});

test('runInTerminal writes no line of the command history', async () => {
  const { result, lines } = await recording(() => runInTerminal('true', 'bl x', [], mkTempDir('bl-terminal-')));
  assert.equal(result, 0);
  assert.deepEqual(lines, []);
});
