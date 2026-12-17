/**
 * `agentSession` of `bl session` (F-157 D3, Decision A3): an interactive session with no item and no
 * outcome schema, with a fake `claude` on the `PATH` and a file that stands for the terminal.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'path';
import { noReplayPath, replayEnv, scriptOf } from '../test/helpers/replay.js';
import { sessionBacklog } from '../test/helpers/session-backlog.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { agentSession } from './agent-commands.js';

/** A replay profile with no capacity, and one with no replay on its `PATH`. */
const NO_CAPACITY = () => [
  `busy: { adapter: replay, env: ${JSON.stringify(replayEnv(scriptOf([], ['capacity: { available: false, message: quota }'])))} }`,
  `absent: { adapter: replay, env: ${JSON.stringify(noReplayPath())} }`,
];

test('a session of --agent starts claude once, interactive, in the backlog root, with the prompt as system prompt text and the words as the first message', async () => {
  const { ctx, fake, tty } = sessionBacklog();
  await agentSession(ctx, { prompt: 'agent.md', text: ['how', 'does', 'x'], agent: 'talk', tty });
  const calls = fake.calls();
  assert.equal(calls.length, 1);
  const [{ argv, cwd }] = calls;
  assert.equal(cwd, ctx.backlogDir);
  assert.ok(!argv.includes('-p'), 'interactive: no print mode');
  assert.ok(!argv.includes('--add-dir'), 'no session directory');
  // The rendered agent.md has no session key.
  assert.deepEqual(argv.slice(-4), [
    '--append-system-prompt',
    'You help with the backlog.\n',
    '--',
    'The starting prompt is: how does x',
  ]);
});

// Empty words and words of spaces alone are no words (S-2138, R1-2).
for (const text of [[], [''], ['', ''], ['   '], [' ', '\t']]) {
  test(`with the text ${JSON.stringify(text)}, the session gets the prompt as system prompt text and no first message`, async () => {
    const { ctx, fake, tty } = sessionBacklog();
    await agentSession(ctx, { prompt: 'agent.md', text, agent: 'talk', tty });
    const { argv } = fake.calls()[0];
    assert.deepEqual(argv.slice(-2), ['--append-system-prompt', 'You help with the backlog.\n']);
    assert.ok(!argv.includes('--'), 'no first message');
  });
}

// A lone word that names a subcommand of the agent CLI is a message, never that subcommand
// (S-2138, criterion 2).
test('the lone word update goes in the first message after the prefix', async () => {
  const { ctx, fake, tty } = sessionBacklog();
  await agentSession(ctx, { prompt: 'agent.md', text: ['update'], agent: 'talk', tty });
  assert.deepEqual(fake.calls()[0].argv.slice(-2), ['--', 'The starting prompt is: update']);
});

test('words with spaces around them go in the first message as the operator typed them', async () => {
  const { ctx, fake, tty } = sessionBacklog();
  await agentSession(ctx, { prompt: 'agent.md', text: [' how ', 'x  '], agent: 'talk', tty });
  assert.deepEqual(fake.calls()[0].argv.slice(-2), ['--', 'The starting prompt is:  how  x  ']);
});

test('without --agent, the session takes the first profile with capacity, in the order of agents.yaml', async () => {
  const { ctx, fake, tty } = sessionBacklog({ before: NO_CAPACITY() });
  await agentSession(ctx, { prompt: 'agent.md', text: [], agent: null, tty });
  assert.equal(fake.calls().length, 1);
});

test("without --agent and no profile with capacity, the op fails with each profile's reason", async () => {
  const { ctx, fake, tty } = sessionBacklog({ before: NO_CAPACITY(), talk: false });
  await assert.rejects(agentSession(ctx, { prompt: 'agent.md', text: [], agent: null, tty }), {
    message:
      'no profile of config/agents.yaml has capacity: busy: no capacity: quota; absent: no capacity: replay is not on the PATH',
  });
  assert.equal(fake.calls().length, 0);
});

test('an unknown profile, a missing prompt file or no terminal fails with one line, and nothing starts', async () => {
  const { ctx, fake, tty } = sessionBacklog();
  const cases = [
    [{ prompt: 'agent.md', agent: 'nope', tty }, "the profile 'nope' is not in config/agents.yaml"],
    [{ prompt: 'nope.md', agent: 'talk', tty }, 'the prompt file config/prompts/nope.md does not exist'],
    [{ prompt: 'agent.md', agent: 'talk', tty: join(mkTempDir('bl-no-tty-'), 'tty') }, 'bl session needs a terminal'],
  ];
  for (const [args, message] of /** @type {const} */ (cases)) {
    await assert.rejects(agentSession(ctx, { text: ['x'], ...args }), { message });
  }
  assert.equal(fake.calls().length, 0);
});

test('a session that exits 0 with no result file gives nothing; another exit fails with the profile and the exit', async () => {
  const ok = sessionBacklog();
  assert.equal(await agentSession(ok.ctx, { prompt: 'agent.md', text: [], agent: 'talk', tty: ok.tty }), undefined);
  const failed = sessionBacklog({ exit: 3 });
  await assert.rejects(agentSession(failed.ctx, { prompt: 'agent.md', text: [], agent: 'talk', tty: failed.tty }), {
    message: 'talk: claude exited 3',
  });
});
