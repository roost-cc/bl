/** `runInTerminal`: a command line on the operator's terminal, its status, and no history line (F-206 D2). */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { createItems } from '../test/helpers/engine-backlog.js';
import { fakeAgentPath } from '../test/helpers/fake-agent.js';
import { recording } from '../test/helpers/recording.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { blNextEnv, utopBacklog } from '../test/helpers/utop-backlog.js';
import { runInTerminal } from './terminal.js';

/** The `bl-next` entry with uTop's steps, which `blNextOn` runs. */
const BL_NEXT = fileURLToPath(new URL('../test/helpers/bl-next-utop-steps.js', import.meta.url));

test('runInTerminal runs the line in cwd with name as $0 and args as "$@"', async () => {
  const cwd = mkTempDir('bl-terminal-');
  const status = await runInTerminal('printf "%s\\n" "$0" "$@" > out', 'bl top', ['a b', '--json'], cwd);
  assert.equal(status, 0);
  assert.equal(readFileSync(join(cwd, 'out'), 'utf8'), 'bl top\na b\n--json\n');
});

test("runInTerminal gives the program's exit status", async () => {
  assert.equal(await runInTerminal('exit 3', 'bl x', [], mkTempDir('bl-terminal-')), 3);
});

/**
 * A program that handles SIGINT and SIGQUIT itself, as a REPL or an editor's shell-out does,
 * prints `ready`, and exits with its first argument a second later.
 */
const HANDLER = `for (const s of ['SIGINT', 'SIGQUIT']) process.on(s, () => {});
console.log('ready');
setTimeout(() => process.exit(Number(process.argv[2])), 1000);
`;

// Ctrl+C and Ctrl+\ at a terminal reach the whole foreground process group; a SIGTERM reaches bl alone.
const SIGNALS = /** @type {const} */ ([
  ['SIGINT', true],
  ['SIGQUIT', true],
  ['SIGTERM', false],
]);

for (const [signal, group] of SIGNALS) {
  test(`a ${signal} to ${group ? "bl's process group" : 'bl alone'} leaves bl waiting, and bl gives the program's status`, async () => {
    const program = join(mkTempDir('bl-terminal-'), 'program.js');
    writeFileSync(program, HANDLER);
    const line = (/** @type {number} */ code) => `'${process.execPath}' '${program}' ${code}`;
    const ctx = utopBacklog({
      commands: `top: { op: shell, args: [${JSON.stringify(line(5))}], help: x }\nedit: { op: edit, help: x }\n`,
    });
    await createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'idle' } }]);
    // `bl edit` exits 0 when the editor exits 0 and the item has no finding.
    for (const [argv, extra, expected] of /** @type {const} */ ([
      [['top'], {}, 5],
      [['edit', 'S-1'], { VISUAL: line(0) }, 0],
    ])) {
      const home = dirname(ctx.backlogDir);
      const env = blNextEnv(home, { BL_BACKLOG_DIR: ctx.backlogDir, PATH: fakeAgentPath('claude', 'codex'), ...extra });
      const child = spawn(process.execPath, [BL_NEXT, ...argv], {
        cwd: home,
        env,
        detached: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      let sent = false;
      child.stdout.on('data', (data) => {
        if (sent || !String(data).includes('ready')) return;
        sent = true;
        process.kill(group ? -(/** @type {number} */ (child.pid)) : /** @type {number} */ (child.pid), signal);
      });
      const ended = await new Promise((resolve) => child.on('exit', (code, sig) => resolve({ code, sig })));
      assert.equal(sent, true, `${argv[0]}: the program started`);
      assert.deepEqual(ended, { code: expected, sig: null }, `${argv[0]} under ${signal}`);
    }
  });
}

test('runInTerminal writes no line of the command history', async () => {
  const { result, lines } = await recording(() => runInTerminal('true', 'bl x', [], mkTempDir('bl-terminal-')));
  assert.equal(result, 0);
  assert.deepEqual(lines, []);
});
