/** `runInTerminal`: a command line on the operator's terminal, its status, and no history line. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'child_process';
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { createItems } from '../test/helpers/engine-backlog.js';
import { fakeAgentPath } from '../test/helpers/fake-agent.js';
import { recording } from '../test/helpers/recording.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { blNextEnv, utopBacklog } from '../test/helpers/utop-backlog.js';
import { WAIT_FOR_FILE } from '../test/helpers/wait-for-file.js';
import { waitUntil } from '../test/helpers/wait-until.js';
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
 * writes the file its second argument names, and exits with its first argument once the test
 * writes the go file that its third argument names (`goOf`). With no go file after
 * `WAIT_FOR_FILE_MS` it exits 1. Its signal listeners keep a signal from ending it while it blocks.
 */
const HANDLER = `for (const s of ['SIGINT', 'SIGQUIT']) process.on(s, () => {});
require('fs').writeFileSync(process.argv[3], '');
require(${JSON.stringify(WAIT_FOR_FILE)}).waitForFileSync(process.argv[4], 20);
process.exit(Number(process.argv[2]));
`;

/** The go file of the ready file `ready` of `HANDLER`. */
const goOf = (/** @type {string} */ ready) => `${ready}.go`;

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
    const line = (/** @type {number} */ code, /** @type {string} */ ready) =>
      `'${process.execPath}' '${program}' ${code} '${ready}' '${goOf(ready)}'`;
    const ctx = utopBacklog({
      commands: `top: { op: shell, args: [${JSON.stringify(line(5, join(dirname(program), 'top')))}], help: x }\nedit: { op: edit, help: x }\n`,
    });
    await createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'idle' } }]);
    // `bl edit` exits 0 when the editor exits 0 and the item has no finding.
    for (const [argv, extra, expected, ready] of /** @type {const} */ ([
      [['top'], {}, 5, 'top'],
      [['edit', 'S-1'], { VISUAL: line(0, join(dirname(program), 'edit')) }, 0, 'edit'],
    ])) {
      const home = dirname(ctx.backlogDir);
      const env = blNextEnv(home, { BL_BACKLOG_DIR: ctx.backlogDir, PATH: fakeAgentPath('claude', 'codex'), ...extra });
      const child = spawn(process.execPath, [BL_NEXT, ...argv], {
        cwd: home,
        env,
        detached: true,
        stdio: 'ignore',
      });
      const ended = new Promise((resolve) => child.on('exit', (code, sig) => resolve({ code, sig })));
      const readyFile = join(dirname(program), ready);
      await waitUntil(() => (existsSync(readyFile) ? true : undefined), `${argv[0]}: the program started`);
      const pid = /** @type {number} */ (child.pid);
      process.kill(group ? -pid : pid, signal);
      // A signal that ended bl ended it at once: bl cannot see the program's exit before that.
      writeFileSync(goOf(readyFile), '');
      assert.deepEqual(await ended, { code: expected, sig: null }, `${argv[0]} under ${signal}`);
    }
  });
}

/**
 * The lines of `bl-next top` that a Ctrl+C or Ctrl+\ must end, and the signals each one ends on.
 * Each line writes `$D/ready` from inside the command that the signal ends (`READY_SLEEP`), or
 * before a builtin, and `$D/after` when the line goes on. A SIGINT during a builtin ends the shell
 * at once. A Ctrl+\ during a builtin (`read`, a loop of builtins) ends no command, so it is not in
 * their list.
 */
const READY_SLEEP = (/** @type {number} */ s) => `sh -c 'touch "$D/ready"; exec sleep ${s}'`;
const ENDED_LINES = /** @type {const} */ ([
  ['a two-command line', `${READY_SLEEP(5)}; touch "$D/after"`, ['SIGINT', 'SIGQUIT']],
  ['a loop', `while :; do ${READY_SLEEP(1)}; done; touch "$D/after"`, ['SIGINT', 'SIGQUIT']],
  ['a read, then a command', 'touch "$D/ready"; read x; touch "$D/after"', ['SIGINT']],
  ['a loop of builtins', 'touch "$D/ready"; while :; do :; done; touch "$D/after"', ['SIGINT']],
]);

/**
 * Run `bl-next <argv>` in its own process group on a uTop backlog with `commands`, send `signal`
 * to the group once `<dir>/ready` exists, and give how `bl-next` ended and its stderr.
 * @param {string} dir  the directory of `ready`
 * @param {string} commands  the lines of `commands.yaml`
 * @param {string[]} argv
 * @param {NodeJS.Signals} signal
 * @param {Record<string, string>} [extra]  more environment
 */
async function interrupted(dir, commands, argv, signal, extra = {}) {
  const ctx = utopBacklog({ commands });
  await createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'idle' } }]);
  const home = dirname(ctx.backlogDir);
  const env = blNextEnv(home, { BL_BACKLOG_DIR: ctx.backlogDir, PATH: fakeAgentPath('claude', 'codex'), ...extra });
  // stdin is a FIFO that this process holds open for writing, so a `read` waits; stderr is a file.
  const fifo = join(dir, 'stdin');
  execFileSync('mkfifo', [fifo], { stdio: 'ignore' });
  const stdin = openSync(fifo, 'r+');
  const errors = join(dir, 'stderr');
  const stderrFd = openSync(errors, 'w');
  const child = spawn(process.execPath, [BL_NEXT, ...argv], {
    cwd: dir,
    env,
    detached: true,
    stdio: [stdin, 'ignore', stderrFd],
  });
  closeSync(stderrFd);
  const ended = new Promise((resolve) => child.on('exit', (code, sig) => resolve({ code, sig })));
  await waitUntil(() => (existsSync(join(dir, 'ready')) ? true : undefined), `${argv.join(' ')}: the line started`);
  const pid = /** @type {number} */ (child.pid);
  process.kill(-pid, signal);
  const result = await Promise.race([
    ended,
    new Promise((resolve) => setTimeout(() => resolve('still running'), 5000)),
  ]);
  if (result === 'still running') process.kill(-pid, 'SIGKILL');
  closeSync(stdin);
  return { result, stderr: readFileSync(errors, 'utf8') };
}

for (const [label, line, signals] of ENDED_LINES) {
  for (const signal of signals) {
    test(`a ${signal} that ends a command of ${label} ends the line, and bl gives the line's status`, async () => {
      const dir = mkTempDir('bl-terminal-');
      const commands = `top: { op: shell, args: [${JSON.stringify(line)}], help: x }\n`;
      const { result } = await interrupted(dir, commands, ['top'], signal, { D: dir });
      assert.deepEqual(result, { code: signal === 'SIGINT' ? 130 : 131, sig: null });
      assert.equal(existsSync(join(dir, 'after')), false, 'no later command ran');
    });
  }
}

for (const signal of /** @type {const} */ (['SIGINT', 'SIGQUIT'])) {
  test(`bl edit exits 1 and names the editor's status when a ${signal} ends the editor`, async () => {
    const dir = mkTempDir('bl-terminal-');
    const { result, stderr } = await interrupted(dir, 'edit: { op: edit, help: x }\n', ['edit', 'S-1'], signal, {
      VISUAL: `sh -c 'touch "$0"; exec sleep 5' '${join(dir, 'ready')}'; touch '${join(dir, 'after')}'; :`,
    });
    assert.deepEqual(result, { code: 1, sig: null });
    assert.match(stderr, new RegExp(`the editor exited ${signal === 'SIGINT' ? 130 : 131}\\n`));
    assert.equal(existsSync(join(dir, 'after')), false, 'the editor line stopped');
  });
}

test('runInTerminal writes no line of the command history', async () => {
  const { result, lines } = await recording(() => runInTerminal('true', 'bl x', [], mkTempDir('bl-terminal-')));
  assert.equal(result, 0);
  assert.deepEqual(lines, []);
});
