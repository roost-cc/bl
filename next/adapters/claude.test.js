/**
 * The `claude` adapter of `next/adapters/claude.js` (F-154 D5), against a
 * fake `claude` on the `PATH` (`fake-agent.js`) and a local usage endpoint.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import { delimiter, dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { findOnPath, runChild } from '../lib/child.js';
import { spawnSyncFiles } from '../lib/child-stdio.js';
import { shellWord } from '../lib/shell-word.js';
import { answer, credentialsFile, usageFixture, usageServer } from '../test/helpers/claude-usage.js';
import { withEnv } from '../test/helpers/env.js';
import { fakeAgent } from '../test/helpers/fake-agent.js';
import { followLive, followOnce, withoutAt } from '../test/helpers/follow.js';
import { FOLLOW_LAST } from '../lib/follow.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { assertToolApproval } from '../test/helpers/tool-approval.js';
import {
  GUARD_SETTINGS,
  claude,
  claudeArgs,
  claudeCapacity,
  claudeScopeRules,
  claudeSession,
  claudeSuggest,
  claudeTools,
  denialsOf,
  transcriptPath,
  transcriptUsage,
  usageOf,
} from './claude.js';
import { ADAPTERS } from './index.js';

const ZERO = { input: 0, output: 0, cache_creation: 0, cache_read: 0 };
const PRINTED = JSON.stringify({
  type: 'result',
  result: 'done',
  usage: { input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 30, cache_read_input_tokens: 40 },
});

/**
 * A fake `claude`, a worktree, a backlog and an AgentRun of them; `ids` records each id given to
 * `onSession`, with the number of calls the fake had then.
 * @param {{ stdout?: string, exit?: number, result?: unknown }} [behaviour]
 */
function setup({ stdout = PRINTED, exit = 0, result = { outcome: 'success' } } = {}) {
  const dir = mkTempDir('bl-claude-');
  const cwd = join(dir, 'wt');
  const backlog = join(dir, 'backlog');
  mkdirSync(cwd);
  mkdirSync(backlog);
  const resultPath = join(dir, 'result.json');
  const fake = fakeAgent('claude', {
    stdout,
    exit,
    writeResult: result === null ? undefined : { path: resultPath, value: result },
  });
  /** @type {{ id: string|null, calls: number }[]} */
  const ids = [];
  const run = {
    profile: {
      adapter: /** @type {const} */ ('claude'),
      model: 'opus',
      env: { PATH: `${fake.dir}${delimiter}${process.env.PATH}`, CLAUDE_CONFIG_DIR: join(dir, 'config') },
    },
    prompt: 'implement S-1',
    mode: /** @type {'headless'|'interactive'} */ ('headless'),
    schemaPath: join(dir, 'schema.json'),
    resultPath,
    cwd,
    backlogDir: backlog,
    effort: /** @type {string|null} */ ('high'),
    dirs: { read: ['/r'], write: ['/extra', cwd, backlog] },
    permissions: { allow: ['fs:read', 'git status:*'], deny: ['git push:*'] },
    session: /** @type {string|null} */ (null),
    unit: 'T-claude',
    onSession: async (/** @type {string|null} */ id) => {
      ids.push({ id, calls: fake.calls().length });
    },
  };
  return { dir, cwd, backlog, fake, run, ids };
}

/**
 * The arguments that `claudeArgs` gives a session of `setup()`, with `flag`
 * (`--session-id` or `--resume`) and `id`: in headless mode with
 * `-p --output-format json` first and the guard's `--settings` last before the prompt.
 */
function expectedArgs(
  /** @type {ReturnType<typeof setup>} */ { cwd, backlog },
  /** @type {string} */ flag,
  /** @type {string} */ id,
  /** @type {'headless'|'interactive'} */ mode = 'headless',
) {
  const headless = mode === 'headless';
  return [
    ...(headless ? ['-p', '--output-format', 'json'] : []),
    flag,
    id,
    ...(headless ? ['--permission-mode', 'acceptEdits'] : []),
    '--model',
    'opus',
    '--effort',
    'high',
    '--add-dir',
    '/extra',
    '--add-dir',
    backlog,
    '--allowedTools',
    'Read',
    'Bash(git status:*)',
    'Read(//r/**)',
    'Glob(//r/**)',
    'Grep(//r/**)',
    'Bash(git -C /r:*)',
    'Bash(git -C /extra:*)',
    `Bash(git -C ${cwd}:*)`,
    `Bash(git -C ${backlog}:*)`,
    '--disallowedTools',
    'Bash(git push:*)',
    ...(headless ? ['--settings', GUARD_SETTINGS] : []),
    '--',
    'implement S-1',
  ];
}

test('ADAPTERS holds claude', () => {
  assert.equal(ADAPTERS.claude, claude);
});

test('claudeTools translates the CLI-neutral patterns; claudeScopeRules gives the directory rules', () => {
  assert.deepEqual(
    claudeTools(['fs:read', 'fs:write(//a/**)', 'agent:spawn', 'Edit', 'WebFetch(domain:x)', 'git status:*', 'ls']),
    ['Read', 'Write(//a/**)', 'Agent', 'Edit', 'WebFetch(domain:x)', 'Bash(git status:*)', 'Bash(ls)'],
  );
  assert.deepEqual(claudeScopeRules({ read: ['/r'], write: ['/w', '/r'] }), [
    'Read(//r/**)',
    'Glob(//r/**)',
    'Grep(//r/**)',
    'Bash(git -C /r:*)',
    'Bash(git -C /w:*)',
  ]);
});

test('claudeArgs: a headless start, a resume, and an interactive session', () => {
  const s = setup();
  const { args, tail } = claudeArgs(s.run, { id: 'id-1' });
  assert.deepEqual([...args, ...tail], expectedArgs(s, '--session-id', 'id-1'));
  const resumed = claudeArgs({ ...s.run, session: 'kept' }, { id: 'kept' });
  assert.deepEqual([...resumed.args, ...resumed.tail], expectedArgs(s, '--resume', 'kept'));
  // Interactive: no -p --output-format json, and no --settings.
  const interactive = claudeArgs({ ...s.run, mode: 'interactive' }, { id: 'id-1' });
  assert.deepEqual([...interactive.args, ...interactive.tail], expectedArgs(s, '--session-id', 'id-1', 'interactive'));
  assert.ok(!interactive.args.includes('--settings'));
});

test("--permission-mode: acceptEdits when headless; when interactive, the mode of the profile's tool approval, or no flag", async () => {
  const s = setup();
  await assertToolApproval(async (mode, session, approval) => {
    const own = approval === undefined ? {} : { interactive_tool_approval: approval };
    const run = { ...s.run, mode, session, profile: { ...s.run.profile, ...own } };
    const id = session ?? 'id-1';
    const { args, tail } = claudeArgs(run, { id });
    return { argv: [...args, ...tail], id };
  });
});

test('claudeArgs: system prompt text comes after the profile args, and a run with no prompt has no first message', () => {
  const s = setup();
  const run = { ...s.run, mode: /** @type {const} */ ('interactive'), system: 'You help.\n' };
  const system = ['--append-system-prompt', 'You help.\n'];
  assert.deepEqual(claudeArgs(run, { id: 'id-1' }).tail, [...system, '--', 'implement S-1']);
  assert.deepEqual(claudeArgs({ ...run, prompt: null }, { id: 'id-1' }).tail, system);
});

test('the headless settings hold one PreToolUse hook for Bash, which runs node on next/hooks/bash-guard.js', () => {
  const script = fileURLToPath(new URL('../hooks/bash-guard.js', import.meta.url));
  assert.deepEqual(JSON.parse(GUARD_SETTINGS), {
    hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `node ${shellWord(script)}` }] }] },
  });
});

// F-154 D7 and Decision A5: the guard runs per headless session, from --settings, with its
// messages in the backlog's partials guard-<rule>; nothing is written under ~/.claude/.
test("a headless session's guard hook rewrites cd x && git status to git -C, and denies another cd-git shape with guard-cd-git", async () => {
  const s = setup();
  const home = mkTempDir('bl-claude-home-');
  const run = { ...s.run, profile: { ...s.run.profile, env: { ...s.run.profile.env, HOME: home } } };
  await withEnv({ HOME: home }, async () => await claude.start(run));
  const [call] = s.fake.calls();
  const settings = JSON.parse(call.argv[call.argv.indexOf('--settings') + 1]);
  const [{ matcher, hooks }] = settings.hooks.PreToolUse;
  assert.equal(matcher, 'Bash');
  // Claude Code runs the hook's command through a shell, in the session's environment.
  const hook = (/** @type {string} */ command) =>
    spawnSyncFiles('sh', ['-c', hooks[0].command], {
      input: JSON.stringify({ tool_name: 'Bash', cwd: s.cwd, tool_input: { command } }),
      encoding: 'utf8',
      env: { ...call.env, XDG_CONFIG_HOME: join(home, 'xdg') },
      stdio: 'pipe',
    });
  const rewrite = {
    hookEventName: 'PreToolUse',
    updatedInput: { command: `git -C ${shellWord(join(s.cwd, 'x'))} status` },
  };
  const rewritten = () => {
    const r = hook('cd x && git status');
    assert.deepEqual([r.status, r.stderr], [0, '']);
    assert.deepEqual(JSON.parse(String(r.stdout)).hookSpecificOutput, rewrite);
  };
  rewritten();
  const allowed = hook('cd x && git status && npm test');
  assert.deepEqual([allowed.status, allowed.stdout, allowed.stderr], [0, '', '']);
  mkdirSync(join(s.backlog, 'config', 'partials'), { recursive: true });
  writeFileSync(join(s.backlog, 'config', 'partials', 'guard-cd-git.mustache'), 'Use git -C {{backlog_dir}}.\n');
  rewritten();
  const denied = hook('cd x && git status && npm test');
  assert.equal(denied.status, 0);
  assert.deepEqual(JSON.parse(String(denied.stdout)).hookSpecificOutput, {
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason: `Use git -C ${s.backlog}.`,
  });
  assert.deepEqual(readdirSync(home), [], 'nothing is written under HOME');
});

test('claudeArgs leaves out --model, --effort, --add-dir and --disallowedTools when the run has none', () => {
  const s = setup();
  const run = {
    ...s.run,
    profile: { adapter: /** @type {const} */ ('claude') },
    effort: null,
    dirs: { read: [], write: [s.cwd] },
    permissions: { allow: [], deny: [] },
  };
  const { args, tail } = claudeArgs(run, { id: 'id-1' });
  assert.deepEqual(
    [...args, ...tail],
    [
      '-p',
      '--output-format',
      'json',
      '--session-id',
      'id-1',
      '--permission-mode',
      'acceptEdits',
      '--allowedTools',
      `Bash(git -C ${s.cwd}:*)`,
      '--settings',
      GUARD_SETTINGS,
      '--',
      'implement S-1',
    ],
  );
});

test("a headless start gives onSession the id before the launch, and reads the result file and stdout's usage", async () => {
  const s = setup();
  const ended = await claude.start(s.run);
  assert.deepEqual(ended, {
    result: { outcome: 'success' },
    error: null,
    usage: { input: 10, output: 20, cache_creation: 30, cache_read: 40 },
    denials: [],
  });
  assert.equal(s.ids.length, 1);
  const { id } = s.ids[0];
  assert.match(String(id), /^[0-9a-f-]{36}$/);
  assert.equal(s.ids[0].calls, 0, 'onSession runs before claude starts');
  const [call] = s.fake.calls();
  assert.deepEqual(call.argv, expectedArgs(s, '--session-id', String(id)));
  assert.equal(call.cwd, s.cwd);
  assert.equal(call.env.BL_HEADLESS, '1');
  assert.equal(call.env.BL_BACKLOG_DIR, s.backlog);
  assert.equal(call.stdin, '');
});

test("resume passes --resume <id>; the profile's args come before the prompt", async () => {
  const s = setup();
  const run = { ...s.run, session: 'kept', profile: { ...s.run.profile, args: ['--verbose'] } };
  const ended = await claude.resume(run);
  assert.equal(ended.error, null);
  assert.deepEqual(s.ids, [], 'a resume gives no id');
  const argv = s.fake.calls()[0].argv;
  const expected = expectedArgs(s, '--resume', 'kept');
  assert.deepEqual(argv, [...expected.slice(0, -2), '--verbose', '--', 'implement S-1']);
});

test('a session that exits non-zero, or writes no result, gives the error and still the usage', async () => {
  const failed = setup({ exit: 2, result: null });
  const ended = await claude.start(failed.run);
  assert.equal(ended.result, null);
  assert.equal(ended.error, 'claude exited 2');
  assert.deepEqual(ended.usage, { input: 10, output: 20, cache_creation: 30, cache_read: 40 });
  const none = setup({ result: null, stdout: 'not json' });
  const missing = await claude.start(none.run);
  assert.match(String(missing.error), /^could not read the result /);
  assert.deepEqual(missing.usage, ZERO);
});

test('claude not on the PATH: faults gives one fault, and start gives no id', async () => {
  const s = setup();
  const empty = { adapter: /** @type {const} */ ('claude'), env: { PATH: mkTempDir('bl-empty-path-') } };
  assert.deepEqual(claude.faults(empty), ['claude is not on the PATH']);
  assert.deepEqual(claude.faults(s.run.profile), []);
  const ended = await claude.start({ ...s.run, profile: empty });
  assert.deepEqual(ended, { result: null, error: 'claude could not start: claude is not on the PATH', usage: ZERO });
  assert.deepEqual(s.ids, []);
});

test('usageOf reads the printed object, the last object of a noisy stdout, or the last result of a stream', () => {
  const u = { input_tokens: 1, output_tokens: 2, cache_creation_input_tokens: 3, cache_read_input_tokens: 4 };
  const four = { input: 1, output: 2, cache_creation: 3, cache_read: 4 };
  assert.deepEqual(usageOf(JSON.stringify({ usage: u })), four);
  assert.deepEqual(usageOf(`a warning\n${JSON.stringify({ usage: u })}\n`), four);
  assert.deepEqual(usageOf(JSON.stringify([{ type: 'system' }, { type: 'result', usage: u }, { type: 'x' }])), four);
  assert.deepEqual(usageOf(JSON.stringify({ usage: { input_tokens: 'many' } })), ZERO);
  for (const out of ['', 'not json', '{}', 'null', '[]']) assert.deepEqual(usageOf(out), ZERO, out);
});

test('denialsOf_keeps_every_denial_with_documented_defaults: a missing or bad tool_name is unknown, a missing or bad tool_input is {}, and such a line gives no pattern (F-157 review 2)', () => {
  const groups = new Set();
  // [the permission_denials entry, the logged denial, the pattern that suggest gives for it]
  const cases = [
    [
      { tool_name: 'Bash', tool_use_id: 't1', tool_input: { command: 'touch /etc/x' } },
      { tool: 'Bash', input: { command: 'touch /etc/x' } },
      'touch:*',
    ],
    [
      { tool_name: 'Write', tool_input: { file_path: '/outside/a.md' } },
      { tool: 'Write', input: { file_path: '/outside/a.md' } },
      'Write(//outside/**)',
    ],
    [{ tool_name: 'mcp__srv__fetch', tool_input: {} }, { tool: 'mcp__srv__fetch', input: {} }, 'mcp__srv__fetch(*)'],
    // an MCP server name may hold a hyphen
    [
      { tool_name: 'mcp__my-srv__fetch', tool_input: {} },
      { tool: 'mcp__my-srv__fetch', input: {} },
      'mcp__my-srv__fetch(*)',
    ],
    // tool_input missing, null, an array or not an object
    [{ tool_name: 'Bash' }, { tool: 'Bash', input: {} }, null],
    [{ tool_name: 'Read', tool_input: null }, { tool: 'Read', input: {} }, null],
    [{ tool_name: 'Bash', tool_input: ['ls'] }, { tool: 'Bash', input: {} }, null],
    [{ tool_name: 'Bash', tool_input: 'ls' }, { tool: 'Bash', input: {} }, null],
    // tool_name missing, null or not a string
    [{ tool_input: { command: 'pwd' } }, { tool: 'unknown', input: { command: 'pwd' } }, null],
    [{ tool_name: null, tool_input: { command: 'pwd' } }, { tool: 'unknown', input: { command: 'pwd' } }, null],
    [{ tool_name: 2, tool_input: {} }, { tool: 'unknown', input: {} }, null],
    [{ tool_name: ['Bash'], tool_input: {} }, { tool: 'unknown', input: {} }, null],
    // a string that is not a tool name stays as it is, and gives no pattern
    [{ tool_name: '', tool_input: {} }, { tool: '', input: {} }, null],
    [{ tool_name: 'Read(x)', tool_input: {} }, { tool: 'Read(x)', input: {} }, null],
    // an entry that is not an object
    [null, { tool: 'unknown', input: {} }, null],
    ['Bash', { tool: 'unknown', input: {} }, null],
  ];
  const denials = cases.map(([entry]) => entry);
  const expected = cases.map(([, denial]) => denial);
  assert.deepEqual(denialsOf(JSON.stringify({ permission_denials: denials })), expected);
  for (const [, denial, pattern] of cases) {
    assert.equal(claudeSuggest(denial, groups), pattern, JSON.stringify(denial));
    assert.equal(ADAPTERS.local.suggest?.(denial, groups), pattern, JSON.stringify(denial));
  }
  assert.deepEqual(denialsOf(`a warning\n${JSON.stringify({ permission_denials: denials })}\n`), expected);
  const stream = [{ type: 'system' }, { type: 'result', permission_denials: denials }];
  assert.deepEqual(denialsOf(JSON.stringify(stream)), expected);
  for (const out of ['', 'not json', '{}', 'null', '[]', '{"permission_denials":"x"}']) {
    assert.deepEqual(denialsOf(out), [], out);
  }
});

test('a headless session gives the denials of its stdout; an interactive one gives none', async () => {
  const stdout = JSON.stringify({
    type: 'result',
    permission_denials: [{ tool_name: 'Bash', tool_input: { command: 'ls /' } }],
  });
  const s = setup({ stdout });
  const ended = await claude.start(s.run);
  assert.equal(ended.error, null);
  assert.deepEqual(ended.denials, [{ tool: 'Bash', input: { command: 'ls /' } }]);
  const interactive = { ...s.run, mode: /** @type {const} */ ('interactive') };
  const session = await claudeSession(interactive)({ program: s.fake.program, tty: null }, 'id-1');
  assert.equal(session.ended.denials, undefined);
});

test('suggest gives the pattern of each kind of denial, with the two-word groups; local suggests as claude does', () => {
  const groups = new Set(['git push', 'gh pr']);
  const cases = [
    [{ tool: 'Read', input: { file_path: '/home/x/notes/a.md' } }, 'Read(//home/x/notes/**)'],
    [{ tool: 'Edit', input: { file_path: '/etc/hosts' } }, 'Edit(//etc/**)'],
    [{ tool: 'Grep', input: { pattern: 'x', path: '/srv/data' } }, 'Grep(//srv/**)'],
    [{ tool: 'Write', input: { file_path: '/srv//data/../logs/a.md' } }, 'Write(//srv/logs/**)'],
    [{ tool: 'Agent', input: { prompt: 'look' } }, 'agent:spawn'],
    [{ tool: 'ExitPlanMode', input: {} }, 'plan:exit'],
    [{ tool: 'WebFetch', input: { url: 'https://x' } }, 'WebFetch(*)'],
    [{ tool: 'Bash', input: { command: 'FOO=1 make test' } }, 'env:*'],
    [{ tool: 'Bash', input: { command: 'cd /tmp && ls' } }, 'cd:*'],
    [{ tool: 'Bash', input: { command: 'git push origin main' } }, 'git push:*'],
    [{ tool: 'Bash', input: { command: 'gh pr view 3' } }, 'gh pr:*'],
    [{ tool: 'Bash', input: { command: 'git status --short' } }, 'git:*'],
    [{ tool: 'Bash', input: { command: 'make' } }, 'make:*'],
  ];
  for (const [denial, pattern] of cases) {
    assert.equal(ADAPTERS.claude.suggest?.(denial, groups), pattern, JSON.stringify(denial));
    assert.equal(ADAPTERS.local.suggest?.(denial, groups), pattern, JSON.stringify(denial));
  }
  // A pattern of the reverse map is one that `claudeTools` maps back to the denied tool.
  assert.deepEqual(claudeTools(['agent:spawn', 'plan:exit']), ['Agent', 'ExitPlanMode']);
  assert.equal(ADAPTERS.codex.suggest, undefined);
  assert.equal(ADAPTERS.replay.suggest, undefined);
});

test('claudeSuggest normalizes shell words before the group lookup: whitespace never changes a suggestion (F-157 review 1)', () => {
  const groups = new Set(['git push']);
  // [the command with one space, the pattern]; each command is also tried with other whitespace.
  const cases = [
    ['git push origin', 'git push:*'],
    ['git push', 'git push:*'],
    ['git status --short', 'git:*'],
    ['make', 'make:*'],
    ['FOO=1 make test', 'env:*'],
    ['cd /tmp && ls', 'cd:*'],
  ];
  const variants = (/** @type {string} */ command) => [
    command,
    command.replaceAll(' ', '  '),
    command.replaceAll(' ', '\t'),
    command.replaceAll(' ', ' \n '),
    ` ${command}`,
    `\t${command}\n`,
  ];
  for (const [command, pattern] of cases) {
    for (const variant of variants(command)) {
      const denial = { tool: 'Bash', input: { command: variant } };
      assert.equal(claudeSuggest(denial, groups), pattern, JSON.stringify(variant));
      assert.equal(ADAPTERS.local.suggest?.(denial, groups), pattern, JSON.stringify(variant));
    }
  }
});

test('suggest gives null for a denial with no usable tool call, and never a wider pattern (F-157 review 1)', () => {
  const groups = new Set(['git push']);
  const denials = [
    // no tool name, or one that is not a tool name
    { input: { command: 'ls' } },
    { tool: undefined, input: {} },
    { tool: '', input: {} },
    { tool: 12, input: {} },
    { tool: 'Read(x)', input: {} },
    // no input object
    { tool: 'Bash' },
    { tool: 'Bash', input: null },
    { tool: 'Bash', input: 'ls' },
    { tool: 'Bash', input: ['ls'] },
    // a command that is missing, not a string, or empty
    { tool: 'Bash', input: {} },
    { tool: 'Bash', input: { command: 12 } },
    { tool: 'Bash', input: { command: '' } },
    { tool: 'Bash', input: { command: ' \t\n' } },
    // a path tool with no string path, a relative path, or a file in `/`
    { tool: 'Read', input: {} },
    { tool: 'Edit', input: { file_path: 12 } },
    { tool: 'Glob', input: { pattern: '**/*.js' } },
    { tool: 'Write', input: { file_path: 'rel/a.md' } },
    { tool: 'Read', input: { file_path: '' } },
    { tool: 'Read', input: { file_path: '/a.txt' } },
    { tool: 'Grep', input: { pattern: 'x', path: '/' } },
  ];
  for (const denial of denials) {
    assert.equal(ADAPTERS.claude.suggest?.(denial, groups), null, JSON.stringify(denial));
    assert.equal(ADAPTERS.local.suggest?.(denial, groups), null, JSON.stringify(denial));
  }
});

test('transcriptUsage sums the usage of each message once, and is zeros without a transcript', () => {
  const dir = mkTempDir('bl-claude-transcript-');
  const path = join(dir, 'id.jsonl');
  assert.deepEqual(transcriptUsage(path), ZERO);
  const u = (/** @type {number} */ n) => ({
    input_tokens: n,
    output_tokens: n,
    cache_creation_input_tokens: n,
    cache_read_input_tokens: n,
  });
  writeFileSync(
    path,
    [
      { type: 'user', message: { content: 'hi' } },
      { type: 'assistant', message: { id: 'm1', usage: u(1) } },
      { type: 'assistant', message: { id: 'm1', usage: u(1) } },
      { type: 'assistant', message: { id: 'm2', usage: u(2) } },
      { usage: u(4) },
    ]
      .map((r) => JSON.stringify(r))
      .concat(['not json', ''])
      .join('\n'),
  );
  assert.deepEqual(transcriptUsage(path), { input: 7, output: 7, cache_creation: 7, cache_read: 7 });
  assert.equal(
    transcriptPath({ CLAUDE_CONFIG_DIR: '/c' }, '/home/a/app.x_y', 'id'),
    '/c/projects/-home-a-app-x-y/id.jsonl',
  );
});

test('an interactive session runs on the terminal, and its usage is the sum over its transcript', async (t) => {
  if (findOnPath('script', process.env.PATH) === undefined) return t.skip('no script (util-linux) for a terminal');
  const s = setup({ stdout: 'on the terminal\n' });
  const out = join(s.dir, 'out.json');
  const usage = { input_tokens: 5, output_tokens: 6, cache_creation_input_tokens: 7, cache_read_input_tokens: 8 };
  const probe = join(s.dir, 'probe.mjs');
  const run = { ...s.run, mode: 'interactive', onSession: undefined };
  writeFileSync(
    probe,
    [
      "import { mkdirSync, writeFileSync } from 'fs';",
      "import { dirname } from 'path';",
      `import { claude, transcriptPath } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, 'claude.js')).href)};`,
      'const ids = [];',
      `const run = { ...${JSON.stringify(run)}, onSession: async (id) => {`,
      '  ids.push(id);',
      '  const path = transcriptPath(run.profile.env, run.cwd, id);',
      '  mkdirSync(dirname(path), { recursive: true });',
      `  writeFileSync(path, JSON.stringify({ type: 'assistant', message: { id: 'm', usage: ${JSON.stringify(usage)} } }) + '\\n');`,
      '} };',
      'const ended = await claude.start(run);',
      `writeFileSync(${JSON.stringify(out)}, JSON.stringify({ ids, ended }));`,
    ].join('\n'),
  );
  const { BL_HEADLESS: _headless, ...env } = process.env;
  const r = runChild('script', ['-qec', `${process.execPath} ${probe}`, '/dev/null'], {
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  assert.match(String(r.stdout), /on the terminal/, "claude's stdout goes to the terminal");
  const { ids, ended } = JSON.parse(readFileSync(out, 'utf8'));
  assert.deepEqual(ended, {
    result: { outcome: 'success' },
    error: null,
    usage: { input: 5, output: 6, cache_creation: 7, cache_read: 8 },
  });
  const [call] = s.fake.calls();
  assert.equal(call.tty, true);
  assert.deepEqual(call.argv, expectedArgs(s, '--session-id', ids[0], 'interactive'));
  assert.equal(call.env.BL_HEADLESS, undefined);
  assert.equal(
    dirname(transcriptPath(run.profile.env, s.cwd, ids[0])),
    join(s.dir, 'config', 'projects', s.cwd.replace(/[^A-Za-z0-9]/g, '-')),
  );
});

// A transcript that is gone, is a directory, or cannot be read: the result stays, the usage is zeros.
const TRANSCRIPTS = [
  ['removed', () => {}],
  ['a directory', (/** @type {string} */ path) => mkdirSync(path, { recursive: true })],
  [
    'unreadable',
    (/** @type {string} */ path) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, '{}\n', { mode: 0o000 });
    },
  ],
];

for (const [name, make] of TRANSCRIPTS) {
  test(`claudeSession_keeps_result_when_transcript_unreadable: ${name}`, async () => {
    const s = setup();
    const run = { ...s.run, mode: /** @type {const} */ ('interactive') };
    make(transcriptPath(run.profile.env, run.cwd, 'id-1'));
    const session = await claudeSession(run)({ program: s.fake.program, tty: null }, 'id-1');
    assert.deepEqual(session.ended, { result: { outcome: 'success' }, error: null, usage: ZERO });
  });
}

test('capacity maps a used-up window to no capacity until its latest reset, with every window', async () => {
  const body = JSON.parse(usageFixture('2026-10-29'));
  body.limits[0].percent = 100;
  body.limits[1].percent = 100;
  const server = await usageServer(answer(200, JSON.stringify(body)));
  try {
    const profile = {
      adapter: /** @type {const} */ ('claude'),
      env: { CLAUDE_CONFIG_DIR: dirname(credentialsFile()) },
    };
    assert.deepEqual(await claudeCapacity(profile, { url: server.url }), {
      available: false,
      resets_at: '2026-10-30T13:00:00.371Z',
      message: 'no quota left in claude 5h, claude 7d',
      windows: [
        { name: 'claude 5h', remaining_percent: 0, resets_at: '2026-10-29T19:50:00.371Z' },
        { name: 'claude 7d', remaining_percent: 0, resets_at: '2026-10-30T13:00:00.371Z' },
      ],
    });
    body.limits[1].resets_at = null;
    const noReset = await usageServer(answer(200, JSON.stringify(body)));
    try {
      const r = await claudeCapacity(profile, { url: noReset.url });
      assert.deepEqual([r.available, r.resets_at], [false, null], 'a used-up window with no reset');
    } finally {
      await noReset.close();
    }
    const fine = await usageServer(answer(200, usageFixture('2026-11-10')));
    try {
      assert.deepEqual(await claudeCapacity({ ...profile, model: 'fable' }, { url: fine.url }), {
        available: true,
        resets_at: null,
        message: null,
        windows: [
          { name: 'claude 7d', remaining_percent: 34, resets_at: '2026-11-13T12:59:59.825Z' },
          { name: 'claude 7d Fable', remaining_percent: 86, resets_at: '2026-11-13T12:59:59.825Z' },
        ],
      });
    } finally {
      await fine.close();
    }
  } finally {
    await server.close();
  }
});

test('capacity with no credentials, a failed request or an unreadable answer is capacity unknown, with capacity', async () => {
  const unknown = (/** @type {string} */ reason) => ({
    available: true,
    resets_at: null,
    message: `capacity unknown: ${reason}`,
    windows: [],
  });
  const none = mkTempDir('bl-claude-config-');
  assert.deepEqual(
    await claude.capacity({ adapter: 'claude', env: { CLAUDE_CONFIG_DIR: none } }),
    unknown(`no Claude credentials at ${none}/.credentials.json; run claude to log in`),
  );
  const profile = { adapter: /** @type {const} */ ('claude'), env: { CLAUDE_CONFIG_DIR: dirname(credentialsFile()) } };
  const refused = await usageServer(answer(503, ''));
  const empty = await usageServer(answer(200, '{"limits":[]}'));
  try {
    assert.deepEqual(
      await claudeCapacity(profile, { url: refused.url }),
      unknown('the Claude usage endpoint answered HTTP 503'),
    );
    assert.deepEqual(
      await claudeCapacity(profile, { url: empty.url }),
      unknown('the Claude usage endpoint reported no quota windows'),
    );
  } finally {
    await refused.close();
    await empty.close();
  }
});

const TRANSCRIPT_FIXTURE = fileURLToPath(new URL('../test/fixtures/watch/claude-transcript.jsonl', import.meta.url));

/**
 * A `claude` profile with its own config directory, the transcript path of the session `id` in
 * `cwd`, and that file's directory made.
 * @param {string} [id]
 */
function followSetup(id = 'sess-1') {
  const dir = mkTempDir('bl-claude-follow-');
  const profile = { adapter: /** @type {const} */ ('claude'), env: { CLAUDE_CONFIG_DIR: join(dir, 'config') } };
  const cwd = join(dir, 'wt');
  const path = transcriptPath(profile.env, cwd, id);
  mkdirSync(dirname(path), { recursive: true });
  return { profile, cwd, path, session: { profile, id, cwd, backlogDir: dir, unit: 'S-1' } };
}

/** A transcript record of `type` with `content`, as Claude Code writes it. */
const record = (/** @type {string} */ type, /** @type {object[]} */ content, extra = {}) =>
  `${JSON.stringify({ type, timestamp: '2026-11-30T10:00:00.000Z', message: { content }, ...extra })}\n`;
/** An assistant transcript record with one text block. */
const said = (/** @type {string} */ text) => record('assistant', [{ type: 'text', text }]);

test('follow gives the text and tool calls of a recorded transcript, on one line; never thinking, tool output or a subagent', async () => {
  const { path, session } = followSetup();
  copyFileSync(TRANSCRIPT_FIXTURE, path);
  const events = await followOnce((signal) => claude.follow(session, { fromStart: true, signal }));
  assert.deepEqual(withoutAt(events), [
    { kind: 'text', text: "I'll read the story first." },
    { kind: 'tool', tool: 'Read', summary: '/w/backlog/stories/S1-first/index.md' },
    { kind: 'tool', tool: 'Grep', summary: 'followSession' },
    { kind: 'tool', tool: 'Bash', summary: 'Run the unit tests' },
    { kind: 'text', text: 'Done. All unit tests pass.' },
  ]);
  assert.deepEqual(
    events.map((e) => e.at),
    [
      '2026-11-12T01:17:34.000Z',
      '2026-11-12T01:17:35.000Z',
      '2026-11-12T01:17:40.000Z',
      '2026-11-12T01:17:50.000Z',
      '2026-11-12T01:18:25.000Z',
    ],
    "each event's time is its record's",
  );
  assert.ok(!JSON.stringify(events).includes('MUST-NOT-SHOW'));
  // `local` runs claude's sessions, so it follows them the same way.
  const viaLocal = await followOnce((signal) => ADAPTERS.local.follow(session, { fromStart: true, signal }));
  assert.deepEqual(viaLocal, events);
});

test('follow starts with the last FOLLOW_LAST events, or all of them from the start', async () => {
  const { path, session } = followSetup();
  writeFileSync(path, Array.from({ length: FOLLOW_LAST + 5 }, (_, i) => said(`m${i}`)).join(''));
  const tail = await followOnce((signal) => claude.follow(session, { signal }));
  assert.equal(tail.length, FOLLOW_LAST);
  assert.equal(tail[0].text, 'm5');
  assert.equal(
    (await followOnce((signal) => claude.follow(session, { fromStart: true, signal }))).length,
    FOLLOW_LAST + 5,
  );
});

test('follow gives each record appended to the transcript while it runs, and ends when its signal aborts', async () => {
  const { path, session } = followSetup();
  const live = followLive((signal) => claude.follow(session, { signal, intervalMs: 10 }));
  // The transcript appears after the follow started: all of it is new.
  writeFileSync(path, said('one'));
  await live.until(1);
  appendFileSync(path, said('two\nlines'));
  await live.until(2);
  // A record written just before the stop is still read.
  appendFileSync(path, said('three'));
  await live.stop();
  assert.deepEqual(
    live.seen.map((e) => e.text),
    ['one', 'two lines', 'three'],
  );
});

/** A `tool_use` block of the call `id`. */
const use = (/** @type {string} */ id, /** @type {string} */ name, /** @type {object} */ input) => ({
  type: 'tool_use',
  id,
  name,
  input,
});
/** A `tool_result` block of the call `id`. */
const answered = (/** @type {string} */ id, /** @type {unknown} */ content) => ({
  type: 'tool_result',
  tool_use_id: id,
  content,
});

test('follow with results gives each tool result whole, under the call it names; never thinking or a subagent', async () => {
  const { path, session } = followSetup();
  copyFileSync(TRANSCRIPT_FIXTURE, path);
  const events = await followOnce((signal) => claude.follow(session, { fromStart: true, signal, results: true }));
  assert.deepEqual(withoutAt(events), [
    { kind: 'text', text: "I'll read the story first." },
    { kind: 'tool', tool: 'Read', summary: '/w/backlog/stories/S1-first/index.md', call: 'toolu_1' },
    {
      kind: 'result',
      result: {
        call: 'toolu_1',
        tool: 'Read',
        summary: '/w/backlog/stories/S1-first/index.md',
        text: 'TOOL-OUTPUT-MUST-NOT-SHOW',
      },
    },
    { kind: 'tool', tool: 'Grep', summary: 'followSession', call: 'toolu_2' },
    { kind: 'tool', tool: 'Bash', summary: 'Run the unit tests', call: 'toolu_3' },
    {
      kind: 'result',
      result: {
        call: 'toolu_3',
        tool: 'Bash',
        summary: 'Run the unit tests',
        text: 'ok 1 - TOOL-OUTPUT-MUST-NOT-SHOW',
      },
    },
    { kind: 'text', text: 'Done. All unit tests pass.' },
  ]);
  assert.equal(events[2].at, '2026-11-12T01:17:35.500Z', "a result's time is its record's");
  const shown = JSON.stringify(events);
  for (const hidden of ['THINKING', 'SIDECHAIN', 'BLOB']) assert.ok(!shown.includes(`${hidden}-MUST-NOT-SHOW`), hidden);
  // Without results, the follow gives what it gave before: no result and no call.
  const plain = await followOnce((signal) => claude.follow(session, { fromStart: true, signal }));
  assert.ok(plain.every((e) => e.kind !== 'result' && !('call' in e)));
  assert.ok(!JSON.stringify(plain).includes('TOOL-OUTPUT'));
});

test('follow with results names the right call for results in another order, and gives a part that is not text as its type', async () => {
  const { path, session } = followSetup();
  const parts = [
    { type: 'text', text: 'one\ntwo' },
    { type: 'image', source: {} },
    { type: 'text', text: 'three' },
  ];
  const calls = [use('a', 'Bash', { command: 'ls', description: 'List' }), use('b', 'Read', { file_path: '/x' })];
  writeFileSync(
    path,
    record('assistant', calls) +
      record('user', [answered('b', parts)]) +
      // A subagent's result never shows.
      record('user', [answered('a', 'SUBAGENT')], { isSidechain: true }) +
      record('user', [answered('a', 'file\n')]),
  );
  const events = await followOnce((signal) => claude.follow(session, { fromStart: true, signal, results: true }));
  assert.deepEqual(
    events.filter((e) => e.kind === 'result').map((e) => e.result),
    [
      { call: 'b', tool: 'Read', summary: '/x', text: 'one\ntwo\n[image]\nthree' },
      { call: 'a', tool: 'Bash', summary: 'List', text: 'file\n' },
    ],
  );
});

test('follow with results names the call of a result whose call is older than the events it starts with', async () => {
  const { path, session } = followSetup();
  writeFileSync(
    path,
    record('assistant', [use('old', 'Bash', { command: 'npm test' })]) +
      Array.from({ length: FOLLOW_LAST + 5 }, (_, i) => said(`m${i}`)).join('') +
      record('user', [answered('old', 'ok')]),
  );
  const events = await followOnce((signal) => claude.follow(session, { signal, results: true }));
  assert.equal(events.length, FOLLOW_LAST);
  assert.deepEqual(events.at(-1).result, { call: 'old', tool: 'Bash', summary: 'npm test', text: 'ok' });
});

test('follow with results names no tool for a result whose call id is not a text, missing or empty, though other calls have such ids', async () => {
  const { path, session } = followSetup();
  // Ids that are numbers, as another program could write them.
  const [one, two] = /** @type {any[]} */ ([1, 2]);
  const calls = [use(one, 'A', { command: 'a' }), use(two, 'B', { command: 'b' }), use('', 'C', { command: 'c' })];
  const { id: _id, ...noId } = use('x', 'D', { command: 'd' });
  writeFileSync(
    path,
    record('assistant', [...calls, noId]) +
      record('user', [answered(one, 'output A'), answered('', 'output C')]) +
      record('user', [{ type: 'tool_result', content: 'output D' }]),
  );
  const events = await followOnce((signal) => claude.follow(session, { fromStart: true, signal, results: true }));
  const unnamed = (/** @type {string} */ text) => ({ call: '', tool: '', summary: '', text });
  assert.deepEqual(
    events.filter((e) => e.kind === 'result').map((e) => e.result),
    [unnamed('output A'), unnamed('output C'), unnamed('output D')],
  );
});

test('follow, with or without results, reads a field that is not a text as none, and gives the records after it (F-225 D13)', async () => {
  const { path, session } = followSetup();
  // An object whose conversion to a text throws.
  const odd = /** @type {any} */ ({ toString: 0 });
  writeFileSync(
    path,
    record('assistant', [use(odd, 'Bash', { command: 'ls' })]) +
      record('user', [answered(odd, [{ type: 'text', text: odd }, { type: odd }])]) +
      record('user', [answered('a', 'late')], { timestamp: '' }) +
      said('after'),
  );
  const events = await followOnce((signal) => claude.follow(session, { fromStart: true, signal, results: true }));
  const tool = { kind: 'tool', tool: 'Bash', summary: 'ls' };
  assert.deepEqual(withoutAt(events), [
    { ...tool, call: '' },
    { kind: 'result', result: { call: '', tool: '', summary: '', text: '\n[unknown]' } },
    { kind: 'result', result: { call: 'a', tool: '', summary: '', text: 'late' } },
    { kind: 'text', text: 'after' },
  ]);
  assert.ok(Number.isFinite(Date.parse(events[2].at)), 'an empty timestamp gives the read time');
  const plain = await followOnce((signal) => claude.follow(session, { fromStart: true, signal }));
  assert.deepEqual(withoutAt(plain), [tool, { kind: 'text', text: 'after' }]);
});
