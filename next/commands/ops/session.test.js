/**
 * The session op (F-157 D3) through `dispatch`: `bl session <prompt> [text…] --agent <profile>`, and
 * `bl agent`, a line that gives it `agent.md`. The words after `--agent` are the op's `text`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sessionBacklog } from '../../test/helpers/session-backlog.js';
import { dispatch } from '../dispatch.js';
import { OPS } from './index.js';

const COMMANDS = [
  'session: { op: session, help: an interactive agent session }',
  'agent: { op: session, args: [agent.md], help: an agent session about the backlog }',
  'opens: { op: session, args: [agent.md, Start the work.], help: a session with first words of its own }',
  '',
].join('\n');

for (const argv of [
  ['session', 'agent.md', '--agent', 'talk', 'how', 'does', 'x'],
  ['agent', '--agent', 'talk', 'how', 'does', 'x'],
]) {
  test(`bl-next ${argv.join(' ')} runs one session with the words after --agent, and gives no records`, async () => {
    const { ctx, fake, tty } = sessionBacklog({ commands: COMMANDS });
    const run = /** @type {import('../dispatch.js').Run} */ (await dispatch(argv, { ...ctx, ops: OPS, tty }));
    assert.deepEqual(run.args.text, ['how', 'does', 'x']);
    assert.deepEqual(run.result, []);
    const calls = fake.calls();
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].argv.slice(-1), ['The starting prompt is: how does x']);
  });
}

// A line's own words come before the caller's, so `bl retro` starts by itself (S-2138).
for (const [words, message] of /** @type {const} */ ([
  [[], 'The starting prompt is: Start the work.'],
  [['on', 'F-1'], 'The starting prompt is: Start the work. on F-1'],
])) {
  test(`a line with words of its own starts the session with '${message}'`, async () => {
    const { ctx, fake, tty } = sessionBacklog({ commands: COMMANDS });
    await dispatch(['opens', '--agent', 'talk', ...words], { ...ctx, ops: OPS, tty });
    assert.deepEqual(fake.calls()[0].argv.slice(-2), ['--', message]);
  });
}

// The help of `text` is true for a line with words of its own and for one without (R1-3).
for (const name of ['agent', 'opens']) {
  test(`bl-next ${name} --help says that the command's own words come first`, async () => {
    const { ctx, tty } = sessionBacklog({ commands: COMMANDS });
    const help = /** @type {import('../dispatch.js').Exit} */ (
      await dispatch([name, '--help'], { ...ctx, ops: OPS, tty })
    );
    assert.equal(help.status, 0);
    assert.match(
      help.stdout.replace(/\s+/g, ' '),
      / text the first message, after the command's own words if it has any; with no words at all, the session waits for you /,
    );
  });
}
