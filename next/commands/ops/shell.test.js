/** `bl shell`: a command line with `bl`'s stdio, which exits with its status. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'fs';
import { join } from 'path';
import { mkTempDir } from '../../test/helpers/tempdir.js';
import { blNextOn, utopBacklog } from '../../test/helpers/utop-backlog.js';

/** A uTop backlog whose `top` line runs `program` through the `shell` op. */
const backlog = (/** @type {string} */ program) =>
  utopBacklog({ commands: `top: { op: shell, args: [${JSON.stringify(program)}], help: show the top }\n` });

test('bl-next top gives every word to the program, options too, prints nothing itself and exits with its status', async () => {
  const ctx = backlog('echo "$0" "$@"; exit 3');
  const run = await blNextOn(ctx, ['top', 'a', '--json', '--help']);
  assert.deepEqual([run.status, run.stdout, run.stderr], [3, 'top a --json --help\n', '']);
  const none = await blNextOn(ctx, ['top']);
  assert.deepEqual([none.status, none.stdout, none.stderr], [3, 'top\n', '']);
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
