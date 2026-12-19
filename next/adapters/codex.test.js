/**
 * The `codex` adapter of `next/adapters/codex.js` (F-154 D6), against a fake
 * `codex` on the `PATH` (`fake-agent.js`, and `fake-codex.js` for
 * `codex app-server`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import {
  appendFileSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { delimiter, dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { findOnPath, runChild } from '../lib/child.js';
import { FOLLOW_LAST } from '../lib/follow.js';
import { shellWord } from '../lib/shell-word.js';
import { fakeAgent } from '../test/helpers/fake-agent.js';
import { codexSessionEnded, followLive, followOnce, withoutAt } from '../test/helpers/follow.js';
import { PRIMARY_RESET, SECONDARY_RESET, fakeCodexAppServer } from '../test/helpers/fake-codex.js';
import { withEnv } from '../test/helpers/env.js';
import { git, tempRepo } from '../test/helpers/git.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import {
  codex,
  codexArgs,
  codexCapacity,
  codexEventsPath,
  codexGitDirs,
  codexPrefixes,
  codexUsage,
  mergeCodexPrefixRules,
  parseCodexPrefixRules,
} from './codex.js';
import { ADAPTERS } from './index.js';

const ZERO = { input: 0, output: 0, cache_creation: 0, cache_read: 0 };
const THREAD = 'thread-1';
const STARTED = `${JSON.stringify({ type: 'thread.started', thread_id: THREAD })}\n`;
const TURN = (/** @type {number} */ n) =>
  `${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10 * n, cached_input_tokens: 4 * n, output_tokens: 3 * n } })}\n`;

/**
 * A main checkout with a linked worktree (the session's `cwd`), a backlog, a session directory, a
 * fake `codex`, and an AgentRun of them. `ids` records each id given to `onSession`, with the
 * number of calls the fake had then.
 * @param {Parameters<typeof fakeAgent>[1] & { result?: unknown }} [behaviour]
 */
function setup({ result = { outcome: 'success' }, ...behaviour } = {}) {
  const dir = mkTempDir('bl-codex-');
  const main = tempRepo('main').worktree_path;
  const cwd = join(dir, 'wt');
  git(main, 'worktree', 'add', '-q', '-b', 'f1', cwd);
  const backlog = join(dir, 'backlog');
  mkdirSync(backlog);
  const session = join(backlog, '.bl', 'tmp', 'session');
  mkdirSync(session, { recursive: true });
  const resultPath = join(session, 'result.json');
  const fake = fakeAgent('codex', {
    ...behaviour,
    writeResult: result === null ? undefined : { path: resultPath, value: result },
  });
  /** @type {{ id: string|null, calls: number }[]} */
  const ids = [];
  const run = {
    profile: {
      adapter: /** @type {const} */ ('codex'),
      model: 'gpt-5',
      env: { PATH: `${fake.dir}${delimiter}${process.env.PATH}`, CODEX_HOME: join(dir, 'codex-home') },
    },
    prompt: 'implement S-1',
    mode: /** @type {'headless'|'interactive'} */ ('headless'),
    schemaPath: join(session, 'schema.json'),
    resultPath,
    cwd,
    backlogDir: backlog,
    effort: /** @type {string|null} */ ('high'),
    dirs: { read: ['/r'], write: ['/extra', cwd, backlog] },
    permissions: { allow: ['fs:read', 'git status:*', 'npm test'], deny: ['git push:*'] },
    session: /** @type {string|null} */ (null),
    unit: 'T-codex',
    onSession: async (/** @type {string|null} */ id) => {
      ids.push({ id, calls: fake.calls().length });
    },
  };
  return { dir, main, cwd, backlog, session, events: codexEventsPath(run), fake, run, ids };
}

/** The options that `codexArgs` gives every session of `setup()`. */
const optionsOf = (/** @type {ReturnType<typeof setup>} */ s) => [
  '-C',
  s.cwd,
  '-m',
  'gpt-5',
  '-c',
  'model_reasoning_effort=high',
  '--add-dir',
  '/extra',
  '--add-dir',
  s.backlog,
  '--add-dir',
  join(s.main, '.git'),
  '--sandbox',
  'workspace-write',
];

/**
 * The arguments that `codexArgs` gives every headless session of `setup()`, before the profile's
 * `args`: `-c approval_policy="never"` comes once, with the options of `exec` (S-2144).
 */
const headlessOf = (/** @type {ReturnType<typeof setup>} */ s) => [
  'exec',
  ...optionsOf(s),
  '-c',
  'approval_policy="never"',
  '--skip-git-repo-check',
  '--json',
];

test('ADAPTERS holds codex', () => {
  assert.equal(ADAPTERS.codex, codex);
});

test("codexArgs: a headless start and resume, and an interactive start and resume; the worktree's git common dir is a write directory", () => {
  const s = setup();
  const all = (/** @type {{ args: string[], tail: string[] }} */ { args, tail }) => [...args, ...tail];
  const headless = headlessOf(s);
  assert.deepEqual(all(codexArgs(s.run)), [...headless, 'implement S-1']);
  assert.deepEqual(all(codexArgs({ ...s.run, session: 'kept' })), [...headless, 'resume', 'kept', 'implement S-1']);
  const interactive = optionsOf(s);
  assert.deepEqual(all(codexArgs({ ...s.run, mode: 'interactive' })), [...interactive, 'implement S-1']);
  assert.deepEqual(all(codexArgs({ ...s.run, mode: 'interactive', session: 'kept' })), [
    'resume',
    ...interactive,
    'kept',
    'implement S-1',
  ]);
  // The profile's tool approval changes an interactive session only. `--approve-for-me` brings its own
  // sandbox, and codex refuses it beside `--sandbox`.
  const rows = /** @type {const} */ ([
    ['ask', [...optionsOf(s), '--ask-for-approval', 'on-request']],
    ['auto', [...optionsOf(s).slice(0, -2), '--approve-for-me']],
  ]);
  for (const [approval, options] of rows) {
    const run = { ...s.run, profile: { ...s.run.profile, interactive_tool_approval: approval } };
    assert.deepEqual(all(codexArgs({ ...run, mode: 'interactive' })), [...options, 'implement S-1']);
    assert.deepEqual(all(codexArgs({ ...run, mode: 'interactive', session: 'kept' })), [
      'resume',
      ...options,
      'kept',
      'implement S-1',
    ]);
    assert.deepEqual(all(codexArgs(run)), [...headless, 'implement S-1']);
    assert.deepEqual(all(codexArgs({ ...run, session: 'kept' })), [...headless, 'resume', 'kept', 'implement S-1']);
  }
  // No model, no effort, and a main checkout as the only write directory: its .git is inside it.
  const bare = codexArgs({
    ...s.run,
    profile: { adapter: 'codex' },
    effort: null,
    dirs: { read: [], write: [s.main] },
    cwd: s.main,
  });
  assert.deepEqual(all(bare), [
    'exec',
    '-C',
    s.main,
    '--sandbox',
    'workspace-write',
    '-c',
    'approval_policy="never"',
    '--skip-git-repo-check',
    '--json',
    'implement S-1',
  ]);
});

test('codexGitDirsIgnoresInheritedGitSelectors: GIT_DIR, GIT_WORK_TREE and GIT_COMMON_DIR do not change the answer', () => {
  const s = setup();
  const other = tempRepo('other').worktree_path;
  const selectors = [
    { GIT_DIR: join(other, '.git') },
    { GIT_WORK_TREE: other },
    { GIT_COMMON_DIR: join(other, '.git') },
    { GIT_DIR: join(other, '.git'), GIT_WORK_TREE: other, GIT_COMMON_DIR: join(other, '.git') },
  ];
  for (const vars of selectors) {
    withEnv(vars, () => {
      assert.deepEqual(codexGitDirs([s.cwd]), [join(s.main, '.git')], JSON.stringify(vars));
    });
  }
});

test('codexPrefixes gives the words of each allow pattern that is a command, once each', () => {
  assert.deepEqual(
    codexPrefixes([
      'fs:read',
      'fs:write(//a/**)',
      'Edit',
      'WebFetch(domain:x)',
      'git status:*',
      'Bash(git status:*)',
      'npm test',
      'bl:*',
      'VAR=1 make:*',
      'ls | head',
      'git -C *:*',
    ]),
    [['git', 'status'], ['npm', 'test'], ['bl']],
  );
});

test('the allow prefixes go once each into <CODEX_HOME>/rules/default.rules; the lines already there stay', async () => {
  const s = setup();
  const rules = join(s.dir, 'codex-home', 'rules', 'default.rules');
  mkdirSync(join(s.dir, 'codex-home', 'rules'), { recursive: true });
  writeFileSync(rules, '# mine\nprefix_rule(pattern=["npm", "test"], decision="allow")');
  await codex.start(s.run);
  await codex.start(s.run);
  assert.equal(
    readFileSync(rules, 'utf8'),
    '# mine\nprefix_rule(pattern=["npm", "test"], decision="allow")\nprefix_rule(pattern=["git","status"], decision="allow")\n',
  );
  assert.deepEqual(mergeCodexPrefixRules('', [['a', 'b']]), {
    text: 'prefix_rule(pattern=["a","b"], decision="allow")\n',
    added: 1,
  });
});

/**
 * Run `addPrefixRules` in a child for the allow pattern `echo <word>:*`, under `<home>` as
 * `CODEX_HOME`, with a file size limit of `limitKb` KB when it is given.
 * @param {string} home
 * @param {string} word
 * @param {number} [limitKb]
 * @returns {Promise<{ code: number|null, stderr: string }>}
 */
function addInChild(home, word, limitKb) {
  const module = pathToFileURL(join(import.meta.dirname, 'codex.js')).href;
  const code = `import { addPrefixRules } from ${JSON.stringify(module)}; await addPrefixRules({ profile: { env: { CODEX_HOME: ${JSON.stringify(home)} } }, permissions: { allow: [${JSON.stringify(`echo ${word}:*`)}] } });`;
  const node = `${shellWord(process.execPath)} --input-type=module -e ${shellWord(code)}`;
  // `ulimit -f` counts blocks of 512 bytes.
  // A child under the size limit writes no coverage: the limit cuts its V8 coverage file, and a
  // cut file fails the whole coverage run (F-218 Design §2). The shell unsets the variable, because
  // spawn puts NODE_V8_COVERAGE back into an env that lacks it.
  const line =
    limitKb === undefined ? `exec ${node}` : `unset NODE_V8_COVERAGE; ulimit -f ${limitKb * 2}; exec ${node}`;
  // The child's stderr goes to a file, never a pipe (child-stdio-guard.test.js).
  const errPath = join(mkTempDir('bl-codex-child-'), 'stderr');
  const err = openSync(errPath, 'w');
  return new Promise((done, fail) => {
    const child = spawn('sh', ['-c', line], { stdio: ['ignore', 'ignore', err] });
    child.on('error', fail);
    child.on('exit', (exit) => {
      closeSync(err);
      done({ code: exit, stderr: readFileSync(errPath, 'utf8') });
    });
  });
}

test('addPrefixRules_preserves_rules_on_race_and_write_failure: concurrent writers keep every rule', async () => {
  const home = mkTempDir('bl-codex-race-');
  const rules = join(home, 'rules', 'default.rules');
  mkdirSync(dirname(rules));
  // A large file widens the window between one writer's read and its write.
  const mine = `# ${'x'.repeat(2_000_000)}\n`;
  writeFileSync(rules, mine);
  const words = Array.from({ length: 8 }, (_, i) => `w${i}`);
  const exits = await Promise.all(words.map((word) => addInChild(home, word)));
  assert.deepEqual(
    exits.map((x) => x.code),
    words.map(() => 0),
    JSON.stringify(exits),
  );
  const text = readFileSync(rules, 'utf8');
  assert.ok(text.startsWith(mine), 'the lines already there stay');
  const found = parseCodexPrefixRules(text).map((p) => p[1]);
  assert.deepEqual(found.sort(), words);
  assert.deepEqual(readdirSync(dirname(rules)).sort(), ['default.rules', 'default.rules.lock']);
});

test('addPrefixRules_preserves_rules_on_race_and_write_failure: a failed write keeps the old file whole', async () => {
  const home = mkTempDir('bl-codex-efbig-');
  const rules = join(home, 'rules', 'default.rules');
  mkdirSync(dirname(rules));
  const old = `prefix_rule(pattern=["echo","${'x'.repeat(2000)}"], decision="allow")\n`;
  writeFileSync(rules, old);
  // A 1 KB file size limit: the new text cannot be written (EFBIG).
  const r = await addInChild(home, 'new', 1);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /could not add codex's approved command prefixes to /);
  assert.equal(readFileSync(rules, 'utf8'), old);
  assert.deepEqual(readdirSync(dirname(rules)).sort(), ['default.rules', 'default.rules.lock'], 'no staging file');
});

/**
 * A `CODEX_HOME` whose `rules/default.rules` is the file `<shared>/default.rules` by the alias `kind`.
 * @param {string} root
 * @param {string} shared
 * @param {number} i
 * @param {'dir' | 'file' | 'chain' | 'home'} kind
 */
function aliasHome(root, shared, i, kind) {
  const home = join(root, `home-${i}`);
  if (kind === 'home') {
    // CODEX_HOME itself is a symlink to a home whose rules directory is the shared one.
    const real = aliasHome(root, shared, `${i}-real`, 'dir');
    symlinkSync(real, home);
    return home;
  }
  mkdirSync(home);
  if (kind === 'dir') {
    symlinkSync(shared, join(home, 'rules'));
    return home;
  }
  mkdirSync(join(home, 'rules'));
  const to = kind === 'file' ? join(shared, 'default.rules') : join(shared, 'alias.rules');
  symlinkSync(to, join(home, 'rules', 'default.rules'));
  return home;
}

for (const [name, kinds, exists] of [
  [
    'a file symlink, a symlink chain, a symlinked directory and a symlinked home',
    ['dir', 'file', 'chain', 'home'],
    true,
  ],
  ['a new file through a symlinked directory and a symlinked home', ['dir', 'home'], false],
]) {
  test(`addPrefixRules_preserves_rules_through_symlink_aliases: ${name}`, async () => {
    const root = mkTempDir('bl-codex-alias-');
    const shared = join(root, 'shared');
    mkdirSync(shared);
    const rules = join(shared, 'default.rules');
    const mine = exists ? `# ${'x'.repeat(2_000_000)}\n` : '';
    if (exists) {
      writeFileSync(rules, mine);
      symlinkSync(rules, join(shared, 'alias.rules'));
    }
    const words = Array.from({ length: 16 }, (_, i) => `w${String(i).padStart(2, '0')}`);
    const homes = words.map((_, i) => aliasHome(root, shared, i, /** @type {any} */ (kinds[i % kinds.length])));
    const exits = await Promise.all(words.map((word, i) => addInChild(homes[i], word)));
    // Every writer succeeds; a writer that waits says so once, for the one lock beside the file.
    assert.deepEqual(
      exits.map((x) => [x.code, x.stderr.replace(/^warning: Waiting for lock \((.+)\) held by pid \S+…\n$/, '$1')]),
      exits.map((x) => [0, x.stderr === '' ? '' : `${rules}.lock`]),
    );
    const text = readFileSync(rules, 'utf8');
    assert.ok(text.startsWith(mine), 'the lines already there stay');
    assert.deepEqual(
      parseCodexPrefixRules(text)
        .map((p) => p[1])
        .sort(),
      words,
    );
    // One lock, beside the file the aliases resolve to.
    const expected = exists
      ? ['alias.rules', 'default.rules', 'default.rules.lock']
      : ['default.rules', 'default.rules.lock'];
    assert.deepEqual(readdirSync(shared).sort(), expected);
    if (exists) assert.equal(lstatSync(join(shared, 'alias.rules')).isSymbolicLink(), true);
  });
}

test('addPrefixRules writes through a symlink, and keeps the mode of the file', async () => {
  const home = mkTempDir('bl-codex-link-');
  const real = join(home, 'mine.rules');
  writeFileSync(real, '# mine\n', { mode: 0o600 });
  mkdirSync(join(home, 'rules'));
  symlinkSync(real, join(home, 'rules', 'default.rules'));
  const r = await addInChild(home, 'linked');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(lstatSync(join(home, 'rules', 'default.rules')).isSymbolicLink(), true);
  assert.equal(readFileSync(real, 'utf8'), '# mine\nprefix_rule(pattern=["echo","linked"], decision="allow")\n');
  assert.equal(statSync(real).mode & 0o777, 0o600);
});

// [case, start or resume, what the fake does to the event file after it writes the result]
const AFTER_RESULT = [
  ['removed, on a resume', 'resume', 'fs.unlinkSync(e);'],
  ['removed, on a start', 'start', 'fs.unlinkSync(e);'],
  ['a directory, so the follow fails too', 'start', 'fs.unlinkSync(e); fs.mkdirSync(e);'],
];

for (const [name, how, after] of AFTER_RESULT) {
  test(`codexSession_keeps_result_when_events_unreadable: ${name}`, async () => {
    const s = setup();
    appendFileSync(s.fake.program, `\n{ const e = ${JSON.stringify(s.events)}; ${after} }\n`);
    const run = how === 'resume' ? { ...s.run, session: 'kept' } : s.run;
    const ended = await codex[how](run);
    assert.deepEqual(ended, { result: { outcome: 'success' }, error: null, usage: ZERO });
    assert.deepEqual(s.ids, [], 'no thread.started, so no id');
  });
}

test('codexSession_keeps_result_when_events_unreadable: an event file that cannot be opened starts no session', async () => {
  const s = setup();
  mkdirSync(s.events);
  const ended = await codex.start(s.run);
  assert.equal(ended.result, null);
  assert.match(String(ended.error), /^codex could not start: cannot open .*agent-T-codex\.events\.jsonl: EISDIR/);
  assert.deepEqual(s.fake.calls(), []);
  assert.deepEqual(s.ids, []);
});

test("a headless start gives onSession the thread id while codex runs, and reads the result and the events' usage", async () => {
  const s = setup();
  const go = join(s.dir, 'go');
  const fake = fakeAgent('codex', {
    stdout: `${STARTED}${TURN(1)}`,
    waitFor: { path: go, stdout: `not json\n${TURN(2)}` },
    writeResult: { path: s.run.resultPath, value: { outcome: 'success' } },
  });
  const ids = [];
  const run = {
    ...s.run,
    profile: { ...s.run.profile, env: { ...s.run.profile.env, PATH: `${fake.dir}${delimiter}${process.env.PATH}` } },
    onSession: async (/** @type {string|null} */ id) => {
      ids.push(id);
      // The fake waits for this file, so the id arrives while codex still runs.
      writeFileSync(go, '');
    },
  };
  const ended = await codex.start(run);
  assert.deepEqual(ids, [THREAD]);
  assert.deepEqual(ended, {
    result: { outcome: 'success' },
    error: null,
    usage: { input: 18, output: 9, cache_creation: 0, cache_read: 12 },
  });
  const events = readFileSync(s.events, 'utf8');
  assert.equal(events, `${STARTED}${TURN(1)}not json\n${TURN(2)}`);
  const [call] = fake.calls();
  assert.deepEqual(call.argv, [...headlessOf(s), 'implement S-1']);
  assert.equal(call.cwd, s.cwd);
  assert.equal(call.env.BL_HEADLESS, '1');
});

test("resume passes exec … resume <id> <prompt>, after the profile's args, and gives no id", async () => {
  const s = setup({ stdout: `${STARTED}${TURN(1)}` });
  const run = { ...s.run, session: 'kept', profile: { ...s.run.profile, args: ['-c', 'x=1'] } };
  const ended = await codex.resume(run);
  assert.equal(ended.error, null);
  assert.deepEqual(ended.usage, { input: 6, output: 3, cache_creation: 0, cache_read: 4 });
  assert.deepEqual(s.ids, []);
  const headless = headlessOf(s);
  assert.deepEqual(s.fake.calls()[0].argv, [...headless, '-c', 'x=1', 'resume', 'kept', 'implement S-1']);
});

test('a session that exits non-zero gives the error and still the usage of its events', async () => {
  const s = setup({ stdout: `${STARTED}${TURN(1)}`, exit: 2, result: null });
  const ended = await codex.start(s.run);
  assert.equal(ended.error, 'codex exited 2');
  assert.deepEqual(ended.usage, { input: 6, output: 3, cache_creation: 0, cache_read: 4 });
  assert.deepEqual(
    s.ids.map(({ id }) => id),
    [THREAD],
  );
});

test('codex not on the PATH: faults gives one fault, start gives no id, and capacity is unknown', async () => {
  const s = setup();
  const empty = { adapter: /** @type {const} */ ('codex'), env: { PATH: mkTempDir('bl-empty-path-') } };
  assert.deepEqual(codex.faults(empty), ['codex is not on the PATH']);
  assert.deepEqual(codex.faults(s.run.profile), []);
  const ended = await codex.start({ ...s.run, profile: empty });
  assert.deepEqual(ended, { result: null, error: 'codex could not start: codex is not on the PATH', usage: ZERO });
  assert.deepEqual(s.ids, []);
  assert.deepEqual(await codex.capacity(empty), {
    available: true,
    resets_at: null,
    message: 'capacity unknown: codex is not on the PATH',
    windows: [],
  });
});

test('codexUsage sums the usage of the turn.completed events only', () => {
  const other = JSON.stringify({ type: 'item.completed', item: { usage: { input_tokens: 99 } } });
  assert.deepEqual(codexUsage(`${STARTED}${TURN(1)}${other}\n${TURN(1)}`), {
    input: 12,
    output: 6,
    cache_creation: 0,
    cache_read: 8,
  });
  assert.deepEqual(codexUsage(''), ZERO);
});

test('codexUsageAcceptsBothCacheFields: either cache field, in the event usage or a nested turn, payload or item', () => {
  const tokens = { input: 7, output: 2, cache_creation: 0, cache_read: 3 };
  for (const cache of ['cached_input_tokens', 'cache_read_input_tokens']) {
    const usage = { input_tokens: 10, [cache]: 3, output_tokens: 2 };
    for (const event of [{ usage }, { turn: { usage } }, { payload: { usage } }, { item: { usage } }]) {
      const line = JSON.stringify({ type: 'turn.completed', ...event });
      assert.deepEqual(codexUsage(line), tokens, line);
    }
  }
  // The event's own usage counts once, also when a nested one is there too.
  const both = JSON.stringify({
    type: 'turn.completed',
    usage: { input_tokens: 1 },
    turn: { usage: { input_tokens: 5 } },
  });
  assert.deepEqual(codexUsage(both), { ...ZERO, input: 1 });
});

test('codexArgs: system prompt text is developer_instructions, and a run with no prompt has no first message', () => {
  const s = setup();
  const run = { ...s.run, mode: /** @type {const} */ ('interactive'), system: 'You "help".\n' };
  const system = ['-c', 'developer_instructions="You \\"help\\".\\n"'];
  assert.deepEqual(codexArgs(run).tail, [...system, 'implement S-1']);
  assert.deepEqual(codexArgs({ ...run, prompt: null }).tail, system);
});

test('codexUsageFallsBackFromEmptyDirectUsage: an empty or malformed usage gives way to a later one; a zero count does not', () => {
  /** Each place a usage can be, in the order codexUsage reads them. */
  const at = [
    (u) => ({ usage: u }),
    (u) => ({ turn: { usage: u } }),
    (u) => ({ payload: { usage: u } }),
    (u) => ({ item: { usage: u } }),
  ];
  const line = (...parts) => JSON.stringify(Object.assign({ type: 'turn.completed' }, ...parts));
  const good = { input_tokens: 12, cached_input_tokens: 2, output_tokens: 4 };
  const counted = { ...ZERO, input: 10, output: 4, cache_read: 2 };
  const unusable = [{}, [], [good], null, 'x', 5, { input_tokens: '12' }, { input_tokens: null }, { total: 16 }];
  for (let i = 0; i < at.length; i++) {
    for (let j = i + 1; j < at.length; j++) {
      for (const bad of unusable) {
        const text = line(at[i](bad), at[j](good));
        assert.deepEqual(codexUsage(text), counted, text);
      }
      // A usable usage with zero counts is the event's usage: the later one is not read.
      for (const zero of [
        { input_tokens: 0 },
        { output_tokens: 0 },
        { cached_input_tokens: 0 },
        { cache_read_input_tokens: 0 },
      ]) {
        const text = line(at[i](zero), at[j](good));
        assert.deepEqual(codexUsage(text), ZERO, text);
      }
    }
    for (const bad of unusable) assert.deepEqual(codexUsage(line(at[i](bad))), ZERO);
  }
});

test('an interactive session runs on the terminal, gives no id and zero usage', async (t) => {
  if (findOnPath('script', process.env.PATH) === undefined) return t.skip('no script (util-linux) for a terminal');
  const s = setup({ stdout: `on the terminal\n${STARTED}${TURN(1)}` });
  const out = join(s.dir, 'out.json');
  const probe = join(s.dir, 'probe.mjs');
  const run = { ...s.run, mode: 'interactive', onSession: undefined };
  writeFileSync(
    probe,
    [
      "import { writeFileSync } from 'fs';",
      `import { codex } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, 'codex.js')).href)};`,
      'const ids = [];',
      `const run = { ...${JSON.stringify(run)}, onSession: async (id) => { ids.push(id); } };`,
      'const ended = await codex.start(run);',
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
  assert.match(String(r.stdout), /on the terminal/, "codex's stdout goes to the terminal");
  const { ids, ended } = JSON.parse(readFileSync(out, 'utf8'));
  assert.deepEqual(ids, []);
  assert.deepEqual(ended, { result: { outcome: 'success' }, error: null, usage: ZERO });
  const [call] = s.fake.calls();
  assert.equal(call.tty, true);
  assert.deepEqual(call.argv, [...optionsOf(s), 'implement S-1']);
  assert.equal(existsSync(s.events), false);
});

/** The capacity of a profile whose `codex` is the fake app-server in `mode`. */
const capacityIn = async (/** @type {string} */ mode, timeoutMs = 5_000) =>
  await codexCapacity(
    {
      adapter: 'codex',
      env: { PATH: `${fakeCodexAppServer()}${delimiter}${process.env.PATH}`, FAKE_CODEX_MODE: mode },
    },
    { timeoutMs },
  );

const OPEN = [
  { name: 'codex 5h', remaining_percent: 80, resets_at: new Date(PRIMARY_RESET * 1000).toISOString() },
  { name: 'codex 7d', remaining_percent: 87, resets_at: new Date(SECONDARY_RESET * 1000).toISOString() },
];

test('capacity maps the account/rateLimits/read answer to available, resets_at and windows', async () => {
  assert.deepEqual(await capacityIn('open'), { available: true, resets_at: null, message: null, windows: OPEN });
  assert.deepEqual(await capacityIn('legacy'), { available: true, resets_at: null, message: null, windows: OPEN });
  assert.deepEqual(await capacityIn('exhausted'), {
    available: false,
    resets_at: OPEN[0].resets_at,
    message: 'no quota left in codex 5h',
    windows: [{ ...OPEN[0], remaining_percent: 0 }, OPEN[1]],
  });
  assert.deepEqual(await capacityIn('spend'), {
    available: false,
    resets_at: null,
    message: 'spend cap reached (codex)',
    windows: OPEN,
  });
});

test('capacity of a child that fails, times out or gives no windows is capacity unknown', async () => {
  const unknown = (/** @type {string} */ reason) => ({
    available: true,
    resets_at: null,
    message: `capacity unknown: ${reason}`,
    windows: [],
  });
  assert.deepEqual(await capacityIn('error'), unknown('codex app-server: not logged in'));
  assert.deepEqual(await capacityIn('hang', 300), unknown('codex app-server did not answer within 0.3s'));
  assert.deepEqual(await capacityIn('empty'), unknown('codex app-server reported no rate limits for this account'));
  assert.match(String((await capacityIn('exit')).message), /^capacity unknown: codex app-server exited before/);
});

const EVENTS_FIXTURE = fileURLToPath(new URL('../test/fixtures/watch/codex-events.jsonl', import.meta.url));

/** A backlog root with a `.bl/tmp/`, the session `follow` reads, and its item's event file at `path`. */
function followSetup() {
  const dir = mkTempDir('bl-codex-follow-');
  mkdirSync(join(dir, '.bl', 'tmp'), { recursive: true });
  const profile = { adapter: /** @type {const} */ ('codex') };
  const session = { profile, id: THREAD, cwd: dir, backlogDir: dir, unit: 'S-1' };
  return { path: codexEventsPath(session), session };
}

/** A completed `agent_message` item of the event stream. */
const message = (/** @type {string} */ id, /** @type {string} */ text) =>
  `${JSON.stringify({ type: 'item.completed', item: { id, type: 'agent_message', text } })}\n`;

test('follow gives the messages and tool calls of a recorded event stream, on one line; never reasoning or output', async () => {
  const { path, session } = followSetup();
  writeFileSync(path, readFileSync(EVENTS_FIXTURE));
  // The fixture's thread.started record names this thread.
  const recorded = { ...session, id: '0199a213-81c0-7800-8aa1-bbab2a035a53' };
  const events = await followOnce((signal) => codex.follow(recorded, { fromStart: true, signal }));
  assert.deepEqual(withoutAt(events), [
    { kind: 'tool', tool: 'exec_command', summary: "bash -lc 'rg -n followSession src'" },
    { kind: 'text', text: 'The adapter has no follow method yet.' },
    { kind: 'tool', tool: 'apply_patch', summary: '/w/f1-feat/bl/src/agents/provider.js /w/f1-feat/bl/src/watch.js' },
    { kind: 'tool', tool: 'docs.search', summary: '' },
    { kind: 'tool', tool: 'web_search', summary: 'codex exec json events' },
    { kind: 'text', text: 'Done: - the review found nothing.' },
  ]);
  assert.ok(
    events.every((e) => Number.isFinite(Date.parse(e.at))),
    'an event with no time of its own gets the read time',
  );
  assert.ok(!JSON.stringify(events).includes('MUST-NOT-SHOW'));
});

test('follow with results gives the whole output of each command under its call; never reasoning', async () => {
  const { path, session } = followSetup();
  writeFileSync(path, readFileSync(EVENTS_FIXTURE));
  const recorded = { ...session, id: '0199a213-81c0-7800-8aa1-bbab2a035a53' };
  const events = await followOnce((signal) => codex.follow(recorded, { fromStart: true, signal, results: true }));
  const command = "bash -lc 'rg -n followSession src'";
  assert.deepEqual(withoutAt(events).slice(0, 3), [
    { kind: 'tool', tool: 'exec_command', summary: command, call: 'item_1' },
    {
      kind: 'result',
      result: {
        call: 'item_1',
        tool: 'exec_command',
        summary: command,
        text: 'src/agents/provider.js:12: TOOL-OUTPUT-MUST-NOT-SHOW\n',
      },
    },
    { kind: 'text', text: 'The adapter has no follow method yet.' },
  ]);
  assert.deepEqual(
    events.filter((e) => e.kind === 'tool').map((e) => e.call),
    ['item_1', 'item_3', 'item_4', 'item_6'],
  );
  assert.equal(events.filter((e) => e.kind === 'result').length, 1, 'only a command has a result');
  assert.ok(!JSON.stringify(events).includes('THINKING-MUST-NOT-SHOW'));
});

test('follow with results names the call of a command whose start it did not see, and of commands that end in another order', async () => {
  const { path, session } = followSetup();
  const item = (/** @type {string} */ type, /** @type {string} */ id, /** @type {string} */ output) => {
    const command = { id, type: 'command_execution', command: `cmd ${id}`, aggregated_output: output };
    return `${JSON.stringify({ type, item: command })}\n`;
  };
  writeFileSync(
    path,
    STARTED + item('item.started', 'a', '') + item('item.started', 'b', '') + item('item.completed', 'b', 'B\n'),
  );
  appendFileSync(path, item('item.completed', 'a', 'A1\nA2\n') + item('item.completed', 'c', ''));
  const events = await followOnce((signal) => codex.follow(session, { fromStart: true, signal, results: true }));
  assert.deepEqual(withoutAt(events), [
    { kind: 'tool', tool: 'exec_command', summary: 'cmd a', call: 'a' },
    { kind: 'tool', tool: 'exec_command', summary: 'cmd b', call: 'b' },
    { kind: 'result', result: { call: 'b', tool: 'exec_command', summary: 'cmd b', text: 'B\n' } },
    { kind: 'result', result: { call: 'a', tool: 'exec_command', summary: 'cmd a', text: 'A1\nA2\n' } },
    { kind: 'tool', tool: 'exec_command', summary: 'cmd c', call: 'c' },
    { kind: 'result', result: { call: 'c', tool: 'exec_command', summary: 'cmd c', text: '' } },
  ]);
});

test('follow with results names a result by the start of its call, also when the completion holds only the output; an item with no id matches no other', async () => {
  const { path, session } = followSetup();
  const line = (/** @type {string} */ type, /** @type {object} */ item) => `${JSON.stringify({ type, item })}\n`;
  const command = (/** @type {object} */ fields) => ({ type: 'command_execution', ...fields });
  writeFileSync(
    path,
    STARTED +
      line('item.started', command({ id: 'a', command: 'make' })) +
      line('item.completed', command({ id: 'a', aggregated_output: 'OK' })) +
      line('item.started', command({ command: 'first' })) +
      line('item.completed', command({ command: 'second', aggregated_output: 'two' })),
  );
  const events = await followOnce((signal) => codex.follow(session, { fromStart: true, signal, results: true }));
  assert.deepEqual(withoutAt(events), [
    { kind: 'tool', tool: 'exec_command', summary: 'make', call: 'a' },
    { kind: 'result', result: { call: 'a', tool: 'exec_command', summary: 'make', text: 'OK' } },
    { kind: 'tool', tool: 'exec_command', summary: 'first', call: '' },
    { kind: 'tool', tool: 'exec_command', summary: 'second', call: '' },
    { kind: 'result', result: { call: '', tool: 'exec_command', summary: 'second', text: 'two' } },
  ]);
});

test('follow starts with the last FOLLOW_LAST events, or all of them from the start', async () => {
  const { path, session } = followSetup();
  writeFileSync(path, STARTED + Array.from({ length: FOLLOW_LAST + 5 }, (_, i) => message(`i${i}`, `m${i}`)).join(''));
  const tail = await followOnce((signal) => codex.follow(session, { signal }));
  assert.equal(tail.length, FOLLOW_LAST);
  assert.equal(tail[0].text, 'm5');
  assert.equal(
    (await followOnce((signal) => codex.follow(session, { fromStart: true, signal }))).length,
    FOLLOW_LAST + 5,
  );
});

test('follow gives each event appended while it runs, and ends when its signal aborts', async () => {
  const { path, session } = followSetup();
  const live = followLive((signal) => codex.follow(session, { signal, intervalMs: 10 }));
  writeFileSync(path, STARTED + message('a', 'one'));
  await live.until(1);
  appendFileSync(path, message('b', 'two'));
  await live.stop();
  assert.deepEqual(
    live.seen.map((e) => e.text),
    ['one', 'two'],
  );
});

test('follow of an item with no event file yet gives nothing', async () => {
  const { session } = followSetup();
  assert.deepEqual(await followOnce((signal) => codex.follow(session, { signal })), []);
});

// F-157 review 1, Must fix 4 (Decision A4): the item's event file stays after bl removes the session directory.
for (const [name, behaviour] of [
  ['succeeded', {}],
  ['failed', { exit: 2, result: null }],
]) {
  test(`follow_keeps_codex_events_when_session_directory_is_removed: a session that ${name}`, async () => {
    const s = setup({ stdout: `${STARTED}${message('m1', 'kept')}${TURN(1)}`, ...behaviour });
    await codex.start(s.run);
    rmSync(s.session, { recursive: true });
    assert.equal(s.events, join(s.backlog, '.bl', 'tmp', 'agent-T-codex.events.jsonl'));
    const followed = { profile: s.run.profile, id: THREAD, cwd: s.cwd, backlogDir: s.backlog, unit: s.run.unit };
    const events = await followOnce((signal) => codex.follow(followed, { fromStart: true, signal }));
    assert.deepEqual(withoutAt(events), [{ kind: 'text', text: 'kept' }]);
  });
}

test("follow gives a session's events only: from a thread.started of its thread to a thread.started of another", async () => {
  const { path, session } = followSetup();
  const started = (/** @type {string} */ id) => `${JSON.stringify({ type: 'thread.started', thread_id: id })}\n`;
  // An earlier session of the item, this session, the next one, and this session resumed: it starts its thread again.
  writeFileSync(path, `${started('thread-0')}${message('z', 'earlier session')}`);
  appendFileSync(path, `${started(THREAD)}${message('a', 'one')}${started(THREAD)}${message('b', 'two')}`);
  appendFileSync(path, `${started('thread-2')}${message('c', 'next session')}`);
  appendFileSync(path, `${started(THREAD)}${message('d', 'resumed')}`);
  const read = await followOnce((signal) => codex.follow(session, { fromStart: true, signal }));
  assert.deepEqual(
    read.map((e) => e.text),
    ['one', 'two', 'resumed'],
  );
  // A stream with no thread.started of the thread gives nothing.
  writeFileSync(path, message('a', 'one'));
  assert.deepEqual(await followOnce((signal) => codex.follow(session, { fromStart: true, signal })), []);
});

// F-157 review 2, Must fix 2: the item's next session appends to the event file, so the events of
// the session before it stay, and a live follow never gives the next thread's events.
test('codexFollow_replaced_file_preserves_thread_boundary_and_prior_events', async () => {
  const backlog = mkTempDir('bl-codex-next-');
  const followed = (/** @type {string} */ id) => ({ profile: {}, id, cwd: backlog, backlogDir: backlog, unit: 'S-1' });
  const texts = async (/** @type {string} */ id) =>
    (await followOnce((signal) => codex.follow(followed(id), { fromStart: true, signal }))).map((e) => e.text);
  assert.equal(
    await codexSessionEnded(backlog, 'S-1', { thread: 'thread-1', texts: ['old session'], exit: 0 }),
    'thread-1',
  );
  const live = followLive((signal) => codex.follow(followed('thread-1'), { fromStart: true, signal, intervalMs: 10 }));
  await live.until(1);
  // The next session writes more bytes than the first, past the live follow's read offset.
  const next = ['x'.repeat(300), 'next session'];
  assert.equal(await codexSessionEnded(backlog, 'S-1', { thread: 'thread-2', texts: next, exit: 2 }), 'thread-2');
  await new Promise((resolve) => setTimeout(resolve, 50));
  await live.stop();
  assert.deepEqual(
    live.seen.map((e) => e.text),
    ['old session'],
  );
  assert.deepEqual(await texts('thread-1'), ['old session']);
  assert.deepEqual(await texts('thread-2'), next);
});

test("each headless session gives the usage of its own events, after the item's earlier sessions in the file", async () => {
  const s = setup({ stdout: `${STARTED}${TURN(1)}` });
  const one = { input: 6, output: 3, cache_creation: 0, cache_read: 4 };
  assert.deepEqual((await codex.start(s.run)).usage, one);
  assert.deepEqual((await codex.start(s.run)).usage, one);
  assert.deepEqual((await codex.resume({ ...s.run, session: THREAD })).usage, one);
  assert.equal(readFileSync(s.events, 'utf8'), `${STARTED}${TURN(1)}`.repeat(3));
  assert.deepEqual(
    s.ids.map(({ id }) => id),
    [THREAD, THREAD],
  );
});

test('follow, with or without results, reads a command id that is not a text as none, and gives the records after it (F-225 D13)', async () => {
  const { path, session } = followSetup();
  // An object whose conversion to a text throws.
  const odd = { toString: 0 };
  const done = {
    type: 'item.completed',
    item: { id: odd, type: 'command_execution', command: 'ls', aggregated_output: 'O' },
  };
  writeFileSync(path, STARTED + `${JSON.stringify(done)}\n` + message('i1', 'after'));
  const events = await followOnce((signal) => codex.follow(session, { fromStart: true, signal, results: true }));
  const tool = { kind: 'tool', tool: 'exec_command', summary: 'ls' };
  assert.deepEqual(withoutAt(events), [
    { ...tool, call: '' },
    { kind: 'result', result: { call: '', tool: 'exec_command', summary: 'ls', text: 'O' } },
    { kind: 'text', text: 'after' },
  ]);
  const plain = await followOnce((signal) => codex.follow(session, { fromStart: true, signal }));
  assert.deepEqual(withoutAt(plain), [tool, { kind: 'text', text: 'after' }]);
});
