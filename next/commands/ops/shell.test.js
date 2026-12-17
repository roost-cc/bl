/** `bl shell`: a command line with `bl`'s stdio, which exits with its status (F-206 D4). */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'fs';
import { join } from 'path';
import { mkTempDir } from '../../test/helpers/tempdir.js';
import { blNextOn, utopBacklog } from '../../test/helpers/utop-backlog.js';
import { commandLines } from '../../store/history.js';
import { SHELL } from '../terminal.js';

/** A uTop backlog whose `top` line runs `program` through the `shell` op, and more `commands`. */
const backlog = (/** @type {string} */ program, /** @type {string} */ commands = '', files = {}) =>
  utopBacklog({
    commands: `top: { op: shell, args: [${JSON.stringify(program)}], help: show the top }\n${commands}`,
    files,
  });

test('bl-next top gives every word to the program, options too, prints nothing itself and exits with its status', async () => {
  const ctx = backlog('echo "$0" "$@"; exit 3');
  const run = await blNextOn(ctx, ['top', 'a', '--json', '--help']);
  assert.deepEqual([run.status, run.stdout, run.stderr], [3, 'top a --json --help\n', '']);
  const none = await blNextOn(ctx, ['top']);
  assert.deepEqual([none.status, none.stdout, none.stderr], [3, 'top\n', '']);
  assert.deepEqual(
    commandLines(ctx.backlogDir).filter(({ argv }) => argv[0] === SHELL),
    [],
    'the program is not in the command history',
  );
});

test("bl-next top runs the program in the backlog root, and the program reads bl-next's stdin", async () => {
  const ctx = backlog('pwd; cat');
  const input = join(mkTempDir('bl-shell-'), 'stdin');
  writeFileSync(input, 'from stdin\n');
  const run = await blNextOn(ctx, ['top'], {}, { stdin: input });
  assert.deepEqual([run.status, run.stdout, run.stderr], [0, `${ctx.backlogDir}\nfrom stdin\n`, '']);
});

test('bl-next top --help runs the program; bl-next --help lists top with its help line', async () => {
  const ctx = backlog('echo "$@"');
  const run = await blNextOn(ctx, ['top', '--help']);
  assert.deepEqual([run.status, run.stdout, run.stderr], [0, '--help\n', '']);
  const help = await blNextOn(ctx, ['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /\n {4}top +show the top\n/);
});

test('a {{#bl}}top{{/bl}} line in a template view is refused, and the program does not run', async () => {
  // A records template renders once, with no item too.
  const ctx = backlog('touch ran', 'page: { op: list, help: a page }\n', {
    'config/views.yaml': 'page:\n  records_template: "{{#bl}}top{{/bl}}"\n',
  });
  const run = await blNextOn(ctx, ['page']);
  assert.equal(run.status, 2, JSON.stringify(run));
  assert.equal(run.stdout, '');
  assert.match(run.stderr, /'top' runs a program and gives no records/);
  assert.equal(existsSync(join(ctx.backlogDir, 'ran')), false);
});
