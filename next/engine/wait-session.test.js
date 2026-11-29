// The interactive session at a wait box (F-156 D3, Decision A2), on a fixture task flow beside the
// uTop flow set, with the real step catalogue and the replay dev dependency. The session is
// interactive, so the tests that run one run `session-child.js` under a pseudo-terminal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import pty from 'node-pty';
import { ensureLockDir, sessionLockPath } from '../lib/lock.js';
import { STEPS } from '../steps/index.js';
import { existingItem, itemDir } from '../store/items.js';
import { createItems, engineBacklog } from '../test/helpers/engine-backlog.js';
import { UTOP_STEPS } from '../test/helpers/flow-fixture.js';
import { git } from '../test/helpers/git.js';
import { holdLockInChild } from '../test/helpers/hold-lock.js';
import { replayEnv } from '../test/helpers/replay.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { recordOutcome } from './outcome.js';
import { flowWrite } from './runner.js';
import { openSession } from './wait-session.js';

const CATALOGUE = { ...UTOP_STEPS, ...STEPS };
const SESSION_CHILD = join(import.meta.dirname, '..', 'test', 'helpers', 'session-child.js');

/** A task flow whose box `hold` is a wait box with the session's `agents` `list`. */
const taskFlow = (/** @type {string} */ list) =>
  [
    'flows:',
    '  task:',
    '    initial: draft',
    '    statuses: { draft: {}, done: {}, superseded: {} }',
    '    entries:',
    '      run: { from: [draft], start: hold }',
    '    steps:',
    `      hold: { use: wait, with: { agents: [${list}], prompt: work.md, schema: implement.json }, ` +
      'success: { status: done, next: stop }, failure: { status: superseded, next: stop } }',
    '',
  ].join('\n');

/** A backlog with the task flow of `list`, and one task that waits at `hold`. */
async function waitingTask(list = 'replay') {
  const base = engineBacklog({ 'task.yaml': taskFlow(list) }, undefined, CATALOGUE, {
    'config/prompts/work.md': 'Work {{item_id}} at the wait box\n',
  });
  const ctx = { ...base, bl: async (/** @type {string} */ line) => `[${line}]` };
  const [id] = await createItems(ctx, [{ type: 'task', state: { status: 'draft', run: 'waiting: hold' } }]);
  return { ctx, id };
}

/**
 * A replay script with one entry per `[match, turns]` of `entries`, each turn as YAML flow text.
 * @param {Array<[string, string[]]>} entries
 */
function scriptOf(entries) {
  const path = join(mkTempDir('bl-session-script-'), 'script.yaml');
  const lines = entries.flatMap(([match, turns]) => [
    `  - match: '${match}'`,
    '    turns:',
    ...turns.map((turn) => `      - ${turn}`),
  ]);
  writeFileSync(path, ['entries:', ...lines, ''].join('\n'));
  return path;
}

/** The usage entry of one replay session at `hold`, without its `at`: replay counts no tokens. */
const USAGE = { step: 'hold', agent: 'replay', input: 0, output: 0, cache_creation: 0, cache_read: 0 };

const result = (/** @type {string} */ outcome) => `result: { outcome: ${outcome}, summary: done }`;
const logTurn = (/** @type {string} */ log, /** @type {string} */ text) => `run: [sh, -c, 'echo ${text} >> ${log}']`;
const ASK =
  "ask: { question: 'Ship it?', choices: { yes: [{ result: { outcome: success, summary: shipped } }], " +
  'no: [{ result: { outcome: failure, summary: held } }] } }';

/**
 * Run `session-child.js` on the item `id` under a pseudo-terminal, with the replay variables
 * `env`. `until(text)` resolves once the terminal shows `text`; `ended` gives the exit code, the
 * terminal's output and the child's result.
 */
function sessionUnderPty(/** @type {any} */ ctx, /** @type {string} */ id, /** @type {Record<string, string>} */ env) {
  const resultFile = join(mkTempDir('bl-session-pty-'), 'result.json');
  const term = pty.spawn(process.execPath, [SESSION_CHILD, ctx.backlogDir, id, resultFile], {
    env: { ...process.env, ...env },
    cols: 200,
  });
  let output = '';
  /** @type {Array<() => void>} */
  const checks = [];
  term.onData((data) => {
    output += data;
    for (const check of checks) check();
  });
  const exited = new Promise((resolve) => term.onExit(({ exitCode }) => resolve(exitCode)));
  return {
    term,
    until: (/** @type {string} */ text) =>
      new Promise((resolve) => {
        const check = () => output.includes(text) && resolve(undefined);
        checks.push(check);
        check();
      }),
    ended: async () => {
      const code = await exited;
      return { code, output, result: JSON.parse(readFileSync(resultFile, 'utf8')) };
    },
  };
}

/** The task's file `file` at the commit `rev`, or null when the commit has none. */
function fileAt(/** @type {any} */ ctx, /** @type {string} */ id, /** @type {string} */ file, rev = 'HEAD') {
  const path = `${itemDir(ctx, id).path}/${file}`;
  if (!git(ctx.backlogDir, 'ls-tree', '--name-only', rev, path)) return null;
  return git(ctx.backlogDir, 'show', `${rev}:${path}`);
}
const stateAt = (/** @type {any} */ ctx, /** @type {string} */ id, rev = 'HEAD') =>
  JSON.parse(/** @type {string} */ (fileAt(ctx, id, 'state.json', rev)));
/** The task's JSON Lines file `file` at `rev`, each entry without its `at`. */
const linesAt = (/** @type {any} */ ctx, /** @type {string} */ id, /** @type {string} */ file, rev = 'HEAD') =>
  (fileAt(ctx, id, file, rev) ?? '')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const { at, ...rest } = JSON.parse(line);
      return rest;
    });
const subjectAt = (/** @type {any} */ ctx, rev = 'HEAD') => git(ctx.backlogDir, 'log', '-1', '--format=%s', rev);
const headOf = (/** @type {any} */ ctx) => git(ctx.backlogDir, 'rev-parse', 'HEAD');
/** The paths that the commit `rev` changed, under the task's directory. */
const changedAt = (/** @type {any} */ ctx, /** @type {string} */ id, rev = 'HEAD') =>
  git(ctx.backlogDir, 'show', '--name-only', '--format=', rev)
    .split('\n')
    .filter(Boolean)
    .map((path) => path.slice(itemDir(ctx, id).path.length + 1))
    .sort();

test('with no terminal, openSession throws how to end the wait and writes nothing', async () => {
  const { ctx, id } = await waitingTask();
  const before = headOf(ctx);
  await assert.rejects(openSession(ctx, existingItem(ctx, id), { catalogue: CATALOGUE, tty: '/nonexistent/tty' }), {
    message:
      `${id}: waits at hold; the session needs a terminal: run bl resume ${id} on a terminal, ` +
      `or record the outcome with bl outcome ${id} success|failure`,
  });
  assert.equal(headOf(ctx), before);
});

test('with the session lock held by another process, openSession throws its pid and writes nothing', async () => {
  const { ctx, id } = await waitingTask();
  const before = headOf(ctx);
  // A readable file stands for the terminal (`hasTerminal`).
  const tty = join(mkTempDir('bl-session-tty-'), 'tty');
  writeFileSync(tty, '');
  ensureLockDir(ctx.backlogDir);
  const child = await holdLockInChild(sessionLockPath(ctx.backlogDir, id));
  try {
    await assert.rejects(openSession(ctx, existingItem(ctx, id), { catalogue: CATALOGUE, tty }), {
      message: `${id}: a session at hold runs in process ${child.pid}`,
    });
  } finally {
    await child.kill();
  }
  assert.equal(headOf(ctx), before);
});

test('openSession refuses an item that does not wait, or whose wait box has an outcome, and writes nothing', async () => {
  const { ctx, id } = await waitingTask();
  const tty = join(mkTempDir('bl-session-tty-'), 'tty');
  writeFileSync(tty, '');
  await flowWrite(ctx, 'task', `${id}: hold success (bl outcome)`, 'hold', (w) =>
    recordOutcome(w, id, 'hold', 'success'),
  );
  const before = headOf(ctx);
  await assert.rejects(openSession(ctx, existingItem(ctx, id), { catalogue: CATALOGUE, tty }), {
    message: `${id}: hold has the outcome success; no session opens`,
  });
  const [idle] = await createItems(ctx, [{ type: 'task', state: { status: 'draft', run: 'idle' } }]);
  await assert.rejects(openSession(ctx, existingItem(ctx, idle), { catalogue: CATALOGUE, tty }), {
    message: `${idle}: the run state is idle; a session opens only at the wait box an item waits at`,
  });
  assert.equal(git(ctx.backlogDir, 'rev-parse', 'HEAD~1'), before, 'only the commit of the new item');
});

test("a session that gives success or failure commits its usage, the box's outcome and state.json without session, in one store write", async () => {
  for (const outcome of ['success', 'failure']) {
    const { ctx, id } = await waitingTask();
    const session = sessionUnderPty(ctx, id, replayEnv(scriptOf([['^Work T-1 at the wait box', [result(outcome)]]])));
    const { code, output, result: given } = await session.ended();
    assert.equal(code, 0, output);
    const note = 'the interactive session (replay)';
    const entry = { event: 'outcome', box: 'hold', outcome, note, by: 'operator' };
    assert.deepEqual(
      { ...given, records: given.records.map((/** @type {any} */ { at, ...rest }) => rest) },
      {
        outcome,
        records: [
          { item_id: id, ...USAGE },
          { item_id: id, ...entry },
        ],
      },
      outcome,
    );
    // HEAD~1 is the session's commit, which keeps its id beside waiting: hold.
    const kept = stateAt(ctx, id, 'HEAD~1');
    assert.equal(subjectAt(ctx, 'HEAD~1'), `${id}: hold session ${kept.session.id}`);
    assert.deepEqual(kept, { status: 'draft', run: 'waiting: hold', session: { ...kept.session, box: 'hold' } });
    assert.equal(kept.session.profile, 'replay');
    // HEAD is the one end commit: the usage, the outcome entry, and state.json without session.
    assert.equal(subjectAt(ctx), `${id}: hold ${outcome} (the interactive session)`);
    assert.deepEqual(changedAt(ctx, id), ['log.jsonl', 'state.json', 'usage.jsonl']);
    assert.deepEqual(stateAt(ctx, id), { status: 'draft', run: 'waiting: hold' });
    assert.deepEqual(linesAt(ctx, id, 'log.jsonl').at(-1), entry);
    assert.deepEqual(linesAt(ctx, id, 'usage.jsonl'), [USAGE]);
  }
});

test('a session with no valid result keeps session beside waiting, tries no other entry, and the next openSession resumes it', async () => {
  const { ctx, id } = await waitingTask('replay, replay-b');
  const log = join(mkTempDir('bl-session-log-'), 'log');
  // One script and one replay state for both sessions, so the second resumes the first.
  const env = replayEnv(
    scriptOf([
      ['^Work', [logTurn(log, 'before'), 'exit: 3', logTurn(log, 'after'), result('success')]],
      ['^Work', [logTurn(log, 'another entry'), result('failure')]],
    ]),
  );
  const first = await sessionUnderPty(ctx, id, env).ended();
  assert.equal(first.code, 0, first.output);
  assert.deepEqual(
    { ...first.result, records: first.result.records.map((/** @type {any} */ { at, ...rest }) => rest) },
    { outcome: null, records: [{ item_id: id, ...USAGE }] },
  );
  const { session } = stateAt(ctx, id);
  assert.deepEqual(stateAt(ctx, id), { status: 'draft', run: 'waiting: hold', session });
  assert.deepEqual({ ...session, id: '' }, { box: 'hold', profile: 'replay', id: '' });
  assert.equal(subjectAt(ctx), `${id}: hold no outcome (the interactive session)`);
  assert.deepEqual(changedAt(ctx, id), ['usage.jsonl']);
  assert.deepEqual(linesAt(ctx, id, 'usage.jsonl'), [USAGE], 'replay-b did not run');
  assert.equal(linesAt(ctx, id, 'log.jsonl').filter(({ event }) => event === 'outcome').length, 0);

  const second = await sessionUnderPty(ctx, id, env).ended();
  assert.equal(second.code, 0, second.output);
  assert.equal(second.result.outcome, 'success');
  // The turn before the exit: ran once, in the first session; the second continued after it.
  assert.deepEqual(readFileSync(log, 'utf8').split('\n'), ['before', 'after', '']);
  assert.deepEqual(stateAt(ctx, id), { status: 'draft', run: 'waiting: hold' });
  assert.deepEqual(linesAt(ctx, id, 'usage.jsonl'), [USAGE, USAGE]);
  assert.equal(subjectAt(ctx, 'HEAD~1'), `${id}: hold no outcome (the interactive session)`, 'a resume commits no id');
});

test('an outcome that bl outcome records during the session wins: the session records none, and says so', async () => {
  const { ctx, id } = await waitingTask();
  const session = sessionUnderPty(ctx, id, replayEnv(scriptOf([['^Work', [ASK]]])));
  await session.until('Ship it? [yes/no]');
  // What `bl outcome` writes (`commands/ops/outcome.js`), while the session waits for its answer.
  await flowWrite(ctx, 'task', `${id}: hold failure (bl outcome)`, 'hold', (w) =>
    recordOutcome(w, id, 'hold', 'failure'),
  );
  const outcomeCommit = headOf(ctx);
  session.term.write('yes\r');
  const { code, output, result: given } = await session.ended();
  assert.equal(code, 0, output);
  assert.match(output, new RegExp(`${id}: the item moved on during the session; nothing recorded`));
  assert.deepEqual(
    { ...given, records: given.records.map((/** @type {any} */ { at, ...rest }) => rest) },
    { outcome: 'success', records: [{ item_id: id, ...USAGE }] },
  );
  assert.equal(git(ctx.backlogDir, 'rev-parse', 'HEAD~1'), outcomeCommit);
  assert.deepEqual(changedAt(ctx, id), ['usage.jsonl']);
  const outcomes = linesAt(ctx, id, 'log.jsonl').filter(({ event }) => event === 'outcome');
  assert.deepEqual(outcomes, [{ event: 'outcome', box: 'hold', outcome: 'failure', by: 'operator' }]);
  // The run state stayed waiting: hold; the item goes on from the recorded outcome.
  assert.equal(stateAt(ctx, id).run, 'waiting: hold');
});
