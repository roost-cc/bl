// The interactive session at a wait box (F-156 D3, Decision A2), on a fixture task flow beside the
// uTop flow set, with the real step catalogue and the replay dev dependency. The session is
// interactive, so the tests that run one run `session-child.js` under a pseudo-terminal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { ConfigurationFaults } from '../config/check.js';
import { ensureLockDir, sessionLockPath } from '../lib/lock.js';
import { STEPS } from '../steps/index.js';
import { existingItem, itemDir } from '../store/items.js';
import { now, storeWrite } from '../store/write.js';
import { createItems, engineBacklog } from '../test/helpers/engine-backlog.js';
import { UTOP_STEPS } from '../test/helpers/flow-fixture.js';
import { git } from '../test/helpers/git.js';
import { holdLockInChild } from '../test/helpers/hold-lock.js';
import { underPty } from '../test/helpers/pty.js';
import { replayEnv, replaySessions, scriptOf } from '../test/helpers/replay.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { utopText } from '../test/helpers/utop-pattern.js';
import { recordOutcome } from './outcome.js';
import { flowWrite, runFlow } from './runner.js';
import { openSession } from './wait-session.js';

const CATALOGUE = { ...UTOP_STEPS, ...STEPS };
const SESSION_CHILD = join(import.meta.dirname, '..', 'test', 'helpers', 'session-child.js');

/** A task flow whose box `hold` is a wait box with the session's `agents` `list`. */
const taskFlow = (/** @type {string} */ list) =>
  [
    'flows:',
    '  task:',
    '    entries:',
    '      run: { from: [draft], start: hold }',
    '    steps:',
    `      hold: { use: wait, with: { agents: [${list}], prompt: work.md, schema: implement.json }, ` +
      'success: { status: done, next: stop }, failure: { status: superseded, next: stop } }',
    '',
  ].join('\n');

/** The entry of the gated flow's entry gate that the agent of the session makes true. */
const FIXED = 'title == "Fixed"';

/**
 * A task flow whose wait box `hold` runs the session of the fixture `operator-session` files, and
 * whose `success` arrow sets `ready` and enters the subflow `check` at its agent box `look`, of the
 * defined step `looking`. The entry gate of `check` holds until the task's title is `Fixed` and
 * its status is `ready`; the code step `agent` adds `has_capacity()` (uTop's
 * `step_gates`), which reads the `agents` of `look`.
 */
const GATED_FLOW = [
  'flows:',
  '  task:',
  '    entries:',
  '      run: { from: [draft], start: hold }',
  '    steps:',
  '      hold: { use: wait, with: { agents: [replay], prompt: operator-session.md, schema: operator-session.json }, ' +
    'success: { status: ready, next: check }, failure: { status: superseded, next: stop } }',
  '      check: { success: { status: done, next: stop }, failure: { status: superseded, next: stop } }',
  'subflows:',
  '  check:',
  '    start: look',
  '    steps:',
  '      look: { use: looking, success: { return: success }, failure: { return: failure } }',
  'defined_steps:',
  '  looking: { use: agent, with: { agents: [replay], prompt: implement.md, schema: implement.json, mode: headless } }',
  'step_gates:',
  `  check: ['${FIXED}', 'status == "ready"']`,
  '',
].join('\n');

/**
 * A backlog with the task flow of `list`, and one task that waits at `hold`. The task's item
 * definition gives the status `ready`, which `GATED_FLOW` sets (F-191 D1).
 */
async function waitingTask(list = 'replay', flow = taskFlow(list)) {
  const base = engineBacklog({ 'task.yaml': flow }, undefined, CATALOGUE, {
    'config/items/task.yaml':
      'dir: tasks\ninitial: draft\nstatuses: { open: [draft, ready], closed: [done, superseded] }\n',
    'config/prompts/work.md': 'Work {{item_id}} at the wait box\n',
    // A profile with no capacity: its PATH holds no replay (D-479).
    // A profile with a fault: replay takes no model.
    'config/agents.yaml':
      `${utopText('config/agents.yaml')}offline: { adapter: replay, env: { PATH: /nonexistent } }\n` +
      'modelled: { adapter: replay, model: big }\n',
  });
  const ctx = { ...base, bl: async (/** @type {string} */ line) => `[${line}]` };
  const [id] = await createItems(ctx, [{ type: 'task', state: { status: 'draft', run: 'waiting: hold' } }]);
  return { ctx, id };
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
 * `env`, and the overrides `overrides`. `until(text)` resolves once the terminal shows `text`;
 * `ended` gives the exit code, the terminal's output and the child's result.
 */
function sessionUnderPty(
  /** @type {any} */ ctx,
  /** @type {string} */ id,
  /** @type {Record<string, string>} */ env,
  /** @type {object[]} */ overrides = [],
) {
  const resultFile = join(mkTempDir('bl-session-pty-'), 'result.json');
  const args = [SESSION_CHILD, ctx.backlogDir, id, resultFile, JSON.stringify(overrides)];
  const session = underPty(args, { env: { ...process.env, ...env } });
  return {
    ...session,
    ended: async () => ({ ...(await session.ended()), result: JSON.parse(readFileSync(resultFile, 'utf8')) }),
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

/** A task flow whose wait boxes `hold` and `again` both run the defined step `session_step`. */
const TWO_BOXES_FLOW = [
  'flows:',
  '  task:',
  '    entries:',
  '      run: { from: [draft], start: hold }',
  '    steps:',
  '      hold: { use: session_step, success: { next: again }, failure: { status: superseded, next: stop } }',
  '      again: { use: session_step, success: { next: stop }, failure: { next: stop } }',
  'defined_steps:',
  '  session_step: { use: wait, with: { agents: [replay], prompt: work.md, schema: implement.json } }',
  '',
].join('\n');

test('openSession_checks_agent_override_before_capacity: an override fault at any box of the defined step throws ConfigurationFaults before the session takes capacity, and writes nothing', async () => {
  const { ctx, id } = await waitingTask('replay', TWO_BOXES_FLOW);
  const before = headOf(ctx);
  const { nodes } = ctx.flowSet.flows.task;
  const at = (/** @type {string} */ box, /** @type {string} */ fault) =>
    `${nodes[box].source.path}: the override of with.agents: ${fault}`;
  const cases = [
    ['an unknown profile', 'missing', "the profile 'missing' is not in config/agents.yaml"],
    [
      'a configured profile with a fault',
      'modelled',
      "the profile 'modelled': the replay adapter takes no model, and this profile gives 'big'",
    ],
  ];
  for (const [name, profile, fault] of cases) {
    const overrides = [{ sets: 'agents', value: [profile], steps: ['session_step'] }];
    // No terminal: the override is checked first, so no check of a later step runs.
    await assert.rejects(
      openSession(ctx, existingItem(ctx, id), { catalogue: CATALOGUE, overrides, tty: '/nonexistent/tty' }),
      (/** @type {any} */ error) => {
        assert.ok(error instanceof ConfigurationFaults, `${name}: ${error.stack}`);
        assert.deepEqual(
          error.faults.map((/** @type {any} */ f) => `${f.path}: ${f.message}`).sort(),
          [at('again', fault), at('hold', fault)].sort(),
          name,
        );
        return true;
      },
    );
  }
  // A defined profile with no fault passes on to the next check.
  const overrides = [{ sets: 'agents', value: ['offline'], steps: ['session_step'] }];
  await assert.rejects(
    openSession(ctx, existingItem(ctx, id), { catalogue: CATALOGUE, overrides, tty: '/nonexistent/tty' }),
    { message: new RegExp(`^${id}: waits at hold; the session needs a terminal`) },
  );
  assert.equal(headOf(ctx), before);
});

test('openSession_reports_missing_flow: when the configuration no longer has the flow of a waiting item, openSession names it and writes nothing', async () => {
  const { ctx, id } = await waitingTask();
  const before = headOf(ctx);
  const tty = join(mkTempDir('bl-session-tty-'), 'tty');
  writeFileSync(tty, '');
  const removed = { ...ctx, flowSet: { ...ctx.flowSet, flows: {} } };
  await assert.rejects(openSession(removed, existingItem(ctx, id), { catalogue: CATALOGUE, tty }), {
    message: `${id}: the item type task has no flow`,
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

test("a session that gives success or failure commits its usage, the box's outcome and state.json without session, in one store write; at stop no gate check reopens it", async () => {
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
        ended: outcome,
        pending: true,
        run: 'waiting: hold',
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

test('a session with no valid result keeps session beside waiting, tries no other entry, and the next openSession resumes it, whether it exits 3 or 0 with no result file (S-2136)', async () => {
  for (const exit of [3, 0]) {
    const { ctx, id } = await waitingTask('replay, replay-b');
    const log = join(mkTempDir('bl-session-log-'), 'log');
    // One script and one replay state for both sessions, so the second resumes the first.
    const env = replayEnv(
      scriptOf([
        ['^Work', [logTurn(log, 'before'), `exit: ${exit}`, logTurn(log, 'after'), result('success')]],
        ['^Work', [logTurn(log, 'another entry'), result('failure')]],
      ]),
    );
    const first = await sessionUnderPty(ctx, id, env).ended();
    assert.equal(first.code, 0, `exit ${exit}: ${first.output}`);
    assert.deepEqual(
      { ...first.result, records: first.result.records.map((/** @type {any} */ { at, ...rest }) => rest) },
      { outcome: null, ended: null, pending: false, run: 'waiting: hold', records: [{ item_id: id, ...USAGE }] },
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
    assert.equal(
      subjectAt(ctx, 'HEAD~1'),
      `${id}: hold no outcome (the interactive session)`,
      'a resume commits no id',
    );
  }
});

/** An ask whose answer `yes` ends the session with no valid result, and `no` with `failure`. */
const ASK_NONE =
  "ask: { question: 'Ship it?', choices: { yes: [{ exit: 3 }], no: [{ result: { outcome: failure, summary: held } }] } }";

test('an outcome that bl outcome records during the session wins: the session records none, says so, and leaves no session beside it', async () => {
  const cases = [
    // [the session's script, its answer, the session's result, the outcome of bl outcome]
    [ASK, 'yes', 'success', 'failure'],
    [ASK, 'no', 'failure', 'success'],
    [ASK_NONE, 'yes', null, 'failure'],
    [ASK_NONE, 'yes', null, 'success'],
  ];
  for (const [script, answer, outcome, logged] of cases) {
    const name = `session ${outcome}, bl outcome ${logged}`;
    const { ctx, id } = await waitingTask();
    const session = sessionUnderPty(ctx, id, replayEnv(scriptOf([['^Work', [/** @type {string} */ (script)]]])));
    await session.until('Ship it? [yes/no]');
    assert.ok(stateAt(ctx, id).session, `${name}: the session's id is committed`);
    // What `bl outcome` writes (`commands/ops/outcome.js`), while the session waits for its answer.
    await flowWrite(ctx, 'task', `${id}: hold ${logged} (bl outcome)`, 'hold', (w) =>
      recordOutcome(w, id, 'hold', /** @type {string} */ (logged)),
    );
    const outcomeCommit = headOf(ctx);
    session.term.write(`${answer}\r`);
    const { code, output, result: given } = await session.ended();
    assert.equal(code, 0, output);
    assert.equal(
      output.includes(`${id}: the item moved on during the session; nothing recorded`),
      outcome !== null,
      `${name}: ${output}`,
    );
    assert.deepEqual(
      { ...given, records: given.records.map((/** @type {any} */ { at, ...rest }) => rest) },
      { outcome, ended: logged, pending: true, run: 'waiting: hold', records: [{ item_id: id, ...USAGE }] },
      name,
    );
    assert.equal(git(ctx.backlogDir, 'rev-parse', 'HEAD~1'), outcomeCommit, name);
    assert.deepEqual(changedAt(ctx, id), ['state.json', 'usage.jsonl'], name);
    const outcomes = linesAt(ctx, id, 'log.jsonl').filter(({ event }) => event === 'outcome');
    assert.deepEqual(outcomes, [{ event: 'outcome', box: 'hold', outcome: logged, by: 'operator' }], name);
    // The run state stayed waiting: hold with no session; the item goes on from the recorded outcome.
    assert.deepEqual(stateAt(ctx, id), { status: 'draft', run: 'waiting: hold' }, name);
  }
});

/** `closedRefusal`'s message for the task `id` at the closed status `status` (D-768). */
const closedMessage = (/** @type {string} */ id, /** @type {string} */ status) =>
  `${id} is closed (status ${status}); no flow runs on a closed item; bl force ${id} /status <open status> reopens it`;

test('openSession_refuses_a_closed_item_at_its_start: on a task that waits at hold with a closed status, openSession throws closedRefusal and writes nothing, before the terminal check', async () => {
  const { ctx } = await waitingTask();
  const tty = join(mkTempDir('bl-session-tty-'), 'tty');
  writeFileSync(tty, '');
  for (const status of ['done', 'superseded']) {
    const [id] = await createItems(ctx, [{ type: 'task', state: { status, run: 'waiting: hold' } }]);
    const before = headOf(ctx);
    for (const terminal of [tty, '/nonexistent/tty']) {
      await assert.rejects(openSession(ctx, existingItem(ctx, id), { catalogue: CATALOGUE, tty: terminal }), {
        message: closedMessage(id, status),
      });
    }
    assert.equal(headOf(ctx), before, status);
  }
});

/** The first session's entry of the gated flow: the prompt has no gate section, and the result is `success`. */
const FIRST = /** @type {[string, string[]]} */ ([
  '^T-1 waits at a wait box(?![\\s\\S]*still fails)',
  [result('success')],
]);

/** The match of the prompt whose gate section names `check/look` and the failing entries `failing`. */
const gatePrompt = (/** @type {string[]} */ failing) =>
  `The step gate of check/look still fails:${failing.map((text) => `\\n- ${text.replace(/[()]/g, '\\$&')}`).join('')}\\n?$`;

/** The usage entries of two runs of the session, and then the outcome entry `outcome` of `hold`. */
const twoRunsThen = (/** @type {string} */ id, /** @type {string} */ outcome) => [
  { item_id: id, ...USAGE },
  { item_id: id, ...USAGE },
  { item_id: id, event: 'outcome', box: 'hold', outcome, note: 'the interactive session (replay)', by: 'operator' },
];
/** The result fields of a session that recorded `outcome`, and the item still waits with it. */
const recordedResult = (/** @type {string} */ outcome) => ({
  outcome,
  ended: outcome,
  pending: true,
  run: 'waiting: hold',
});
const withoutAt = (/** @type {any} */ given) => ({
  ...given,
  records: given.records.map((/** @type {any} */ { at, ...rest }) => rest),
});

/** A task flow whose wait box `hold` has two arrows that both lead back to `hold`. */
const LOOP_FLOW = [
  'flows:',
  '  task:',
  '    entries:',
  '      run: { from: [draft], start: hold }',
  '    steps:',
  '      hold: { use: wait, with: { agents: [replay], prompt: work.md, schema: implement.json }, ' +
    'success: { next: hold }, failure: { next: hold } }',
  '',
].join('\n');

test('openSession_does_not_complete_a_later_wait_at_the_same_box: after bl outcome and the flow bring the item back to the box, the session records no outcome, keeps no session id and checks no gate', async () => {
  // The gated flow whose failure arrow leads back to hold: a gate check after the session's success
  // would fail and reopen the session.
  const gatedLoop = GATED_FLOW.replace(
    'failure: { status: superseded, next: stop } }\n',
    'failure: { next: hold } }\n',
  );
  const cases = [
    // [the flow, the match of its prompt, the session's script, its answer, the session's result, bl outcome]
    [LOOP_FLOW, '^Work', ASK, 'yes', 'success', 'success'],
    [LOOP_FLOW, '^Work', ASK, 'no', 'failure', 'failure'],
    [LOOP_FLOW, '^Work', ASK, 'yes', 'success', 'failure'],
    [LOOP_FLOW, '^Work', ASK_NONE, 'yes', null, 'success'],
    [LOOP_FLOW, '^Work', ASK_NONE, 'yes', null, 'failure'],
    [gatedLoop, FIRST[0], ASK, 'yes', 'success', 'failure'],
  ];
  for (const [flow, prompt, script, answer, outcome, logged] of cases) {
    const name = `${flow === LOOP_FLOW ? 'loop' : 'gated loop'}: session ${outcome}, bl outcome ${logged}`;
    const { ctx, id } = await waitingTask('replay', /** @type {string} */ (flow));
    // The second entry answers any prompt, so a session that bl reopened would answer from it.
    const env = replayEnv(
      scriptOf([
        [/** @type {string} */ (prompt), [/** @type {string} */ (script)]],
        ['[\\s\\S]', [result('failure')]],
      ]),
    );
    const session = sessionUnderPty(ctx, id, env);
    await session.until('Ship it? [yes/no]');
    await flowWrite(ctx, 'task', `${id}: hold ${logged} (bl outcome)`, 'hold', (w) =>
      recordOutcome(w, id, 'hold', /** @type {string} */ (logged)),
    );
    // What the holder runs when the outcome commit wakes it: the arrow leads back to hold.
    const again = await runFlow(ctx, { id, by: 'operator', resume: true, catalogue: CATALOGUE });
    assert.equal(/** @type {any} */ (again).ended, 'waiting: hold', name);
    const later = headOf(ctx);
    session.term.write(`${answer}\r`);
    const { code, output, result: given } = await session.ended();
    assert.equal(code, 0, output);
    assert.equal(given.error, undefined, `${name}: ${output}`);
    const entries = Object.values(replaySessions(env)).map((record) => record?.entry);
    assert.deepEqual(entries, [0], `${name}: no gate check reopened the session`);
    // The wait ended with the outcome of bl outcome, and the flow went on from it.
    const expected = {
      outcome,
      ended: logged,
      pending: false,
      run: 'waiting: hold',
      records: [{ item_id: id, ...USAGE }],
    };
    assert.deepEqual(withoutAt(given), expected, name);
    assert.equal(
      output.includes(`${id}: the item moved on during the session; nothing recorded`),
      outcome !== null,
      `${name}: ${output}`,
    );
    // One commit after the later wait began: the usage only, so the later wait keeps its state.
    assert.equal(git(ctx.backlogDir, 'rev-parse', 'HEAD~1'), later, name);
    assert.deepEqual(changedAt(ctx, id), ['usage.jsonl'], name);
    assert.deepEqual(stateAt(ctx, id), { status: 'draft', run: 'waiting: hold' }, name);
    const outcomes = linesAt(ctx, id, 'log.jsonl').filter(({ event }) => event === 'outcome');
    assert.deepEqual(outcomes, [{ event: 'outcome', box: 'hold', outcome: logged, by: 'operator' }], name);
  }
});

test('openSession_records_nothing_on_an_item_closed_during_the_session: after bl force closes the task, the end write holds only the usage, keeps state.json as stored, and no gate check reopens the session', async () => {
  const cases = [
    // [the flow, the match of its prompt, the session's script, its answer, the session's result, bl outcome]
    [taskFlow('replay'), '^Work', ASK, 'yes', 'success', null],
    [taskFlow('replay'), '^Work', ASK, 'no', 'failure', null],
    [taskFlow('replay'), '^Work', ASK_NONE, 'yes', null, null],
    // An outcome that bl outcome recorded before the close: the end write does not drop session either.
    [taskFlow('replay'), '^Work', ASK, 'yes', 'success', 'failure'],
    // A success whose next step gate fails: the session does not go on with the gate in its prompt.
    [GATED_FLOW, FIRST[0], ASK, 'yes', 'success', null],
  ];
  for (const [flow, prompt, script, answer, outcome, logged] of cases) {
    const name = `${flow === GATED_FLOW ? 'gated' : 'task'}: session ${outcome}, bl outcome ${logged}`;
    const { ctx, id } = await waitingTask('replay', /** @type {string} */ (flow));
    // The second entry answers any prompt, so a session that bl reopened would answer from it.
    const env = replayEnv(
      scriptOf([
        [/** @type {string} */ (prompt), [/** @type {string} */ (script)]],
        ['[\\s\\S]', [result('failure')]],
      ]),
    );
    const session = sessionUnderPty(ctx, id, env);
    await session.until('Ship it? [yes/no]');
    if (logged !== null) {
      await flowWrite(ctx, 'task', `${id}: hold ${logged} (bl outcome)`, 'hold', (w) =>
        recordOutcome(w, id, 'hold', /** @type {string} */ (logged)),
      );
    }
    // What `bl force <id> /status done` writes (`commands/ops/force.js`): the state and a force entry.
    await storeWrite(ctx, { message: `${id}: force /status (bl force)` }, (w) => {
      w.state(id, { ...stateAt(ctx, id), status: 'done' });
      const force = { event: 'force', path: '/status', from: 'draft', to: 'done', status: 'done' };
      w.log(id, { at: now(), ...force, by: 'operator', note: '' });
    });
    const closedAt = headOf(ctx);
    const stored = stateAt(ctx, id);
    session.term.write(`${answer}\r`);
    const { code, output, result: given } = await session.ended();
    assert.equal(code, 0, output);
    assert.equal(given.error, undefined, `${name}: ${output}`);
    assert.ok(output.includes(`${closedMessage(id, 'done')}; the session records nothing`), `${name}: ${output}`);
    assert.ok(!output.includes('the item moved on during the session'), `${name}: ${output}`);
    const entries = Object.values(replaySessions(env)).map((record) => record?.entry);
    assert.deepEqual(entries, [0], `${name}: no gate check reopened the session`);
    assert.deepEqual(
      withoutAt(given),
      { outcome, ended: null, pending: false, run: 'waiting: hold', records: [{ item_id: id, ...USAGE }] },
      name,
    );
    // One commit after the close: the usage only.
    assert.equal(git(ctx.backlogDir, 'rev-parse', 'HEAD~1'), closedAt, name);
    assert.deepEqual(changedAt(ctx, id), ['usage.jsonl'], name);
    assert.deepEqual(stateAt(ctx, id), stored, name);
    assert.equal(stored.status, 'done', name);
    const outcomes = linesAt(ctx, id, 'log.jsonl').filter(({ event }) => event === 'outcome');
    assert.deepEqual(
      outcomes.map(({ outcome: o }) => o),
      logged === null ? [] : [logged],
      name,
    );
  }
});

test('when the step gate after the success arrow fails, the same session goes on with the failing entries in its prompt, and its next success is recorded once the gate passes', async () => {
  const { ctx, id } = await waitingTask('replay', GATED_FLOW);
  // The agent commits the title that the entry gate of check asks for (the gate reads the committed record).
  const doc = `${itemDir(ctx, id).path}/index.md`;
  const fix = `run: [sh, -c, 'printf "# Fixed\\n" > ${doc} && git -c user.name=t -c user.email=t@t commit -qam fix']`;
  // Only the title entry of check's gate fails: the status is ready, as hold's success arrow sets
  // it, and has_capacity() reads the agents of look.
  const env = replayEnv(scriptOf([FIRST, [gatePrompt([FIXED]), [fix, result('success')]]]));
  const { code, output, result: given } = await sessionUnderPty(ctx, id, env).ended();
  assert.equal(code, 0, output);
  assert.equal(given.error, undefined, output);
  assert.deepEqual(withoutAt(given), { ...recordedResult('success'), records: twoRunsThen(id, 'success') });
  // The same agent session: one session id, whose record the resume with the gate in its prompt
  // replaced with a record of the gate entry (the replay README, "Sessions and resume", rule 5).
  assert.deepEqual(Object.values(replaySessions(env)), [
    { entry: 1, vars: {}, done: ['0', '1'], answers: {}, result: { outcome: 'success', summary: 'done' } },
  ]);
  // The resumed session's prompt matched its entry, whose turns ran.
  assert.equal(fileAt(ctx, id, 'index.md'), '# Fixed');
  assert.deepEqual(stateAt(ctx, id), { status: 'draft', run: 'waiting: hold' });
  assert.deepEqual(linesAt(ctx, id, 'usage.jsonl'), [USAGE, USAGE]);
  const { item_id: _, ...entry } = twoRunsThen(id, 'success')[2];
  assert.deepEqual(linesAt(ctx, id, 'log.jsonl').at(-1), entry);
});

test("the gate check reads the agents that the overrides give the next box, and the resumed session's failure is recorded", async () => {
  const { ctx, id } = await waitingTask('replay', GATED_FLOW);
  const env = replayEnv(scriptOf([FIRST, [gatePrompt([FIXED, 'has_capacity()']), [result('failure')]]]));
  // The override applies to look only (its defined step), not to hold, whose session still runs replay.
  const overrides = [{ sets: 'agents', value: ['offline'], steps: ['looking'] }];
  const { code, output, result: given } = await sessionUnderPty(ctx, id, env, overrides).ended();
  assert.equal(code, 0, output);
  assert.deepEqual(withoutAt(given), { ...recordedResult('failure'), records: twoRunsThen(id, 'failure') });
  assert.equal(linesAt(ctx, id, 'log.jsonl').at(-1).outcome, 'failure');
});

test('a resumed session with no new result records the earlier success, and the invocation that follows it ends at gated before: <box>, whether it exits 3 or 0 (S-2136)', async () => {
  for (const exit of [3, 0]) {
    const { ctx, id } = await waitingTask('replay', GATED_FLOW);
    const log = join(mkTempDir('bl-session-log-'), 'log');
    const env = replayEnv(scriptOf([FIRST, [gatePrompt([FIXED]), [logTurn(log, 'resumed'), `exit: ${exit}`]]]));
    const { code, output, result: given } = await sessionUnderPty(ctx, id, env).ended();
    assert.equal(code, 0, `exit ${exit}: ${output}`);
    assert.equal(readFileSync(log, 'utf8'), 'resumed\n', 'the resumed session ran, with the gate in its prompt');
    assert.deepEqual(withoutAt(given), { ...recordedResult('success'), records: twoRunsThen(id, 'success') });
    // What a holder runs when the outcome commit wakes it (F-152 D3): an invocation with resume.
    const ended = await runFlow(ctx, { id, by: 'operator', resume: true, catalogue: CATALOGUE });
    assert.deepEqual(ended, { ended: 'gated before: check/look', status: 'ready', outcome: 'success' });
    assert.equal(stateAt(ctx, id).run, 'gated before: check/look');
  }
});

test('openSession_records_result_when_cleanup_fails: when the session directory cannot be removed, the first run and each gate retry keep their result and usage, and a warning names the directory', async () => {
  const usages = (/** @type {string} */ id, /** @type {number} */ n) => Array(n).fill({ item_id: id, ...USAGE });
  const cases = [
    // [name, the flow, the script, the result fields, the records of the item `id`]
    [
      'first run success',
      taskFlow('replay'),
      [['^Work', [result('success')]]],
      recordedResult('success'),
      (/** @type {string} */ id) => [...usages(id, 1), twoRunsThen(id, 'success')[2]],
    ],
    [
      'first run failure',
      taskFlow('replay'),
      [['^Work', [result('failure')]]],
      recordedResult('failure'),
      (/** @type {string} */ id) => [...usages(id, 1), twoRunsThen(id, 'failure')[2]],
    ],
    [
      'first run with no valid result',
      taskFlow('replay'),
      [['^Work', ['exit: 3']]],
      { outcome: null, ended: null, pending: false, run: 'waiting: hold' },
      (/** @type {string} */ id) => usages(id, 1),
    ],
    [
      'gate retry failure',
      GATED_FLOW,
      [FIRST, [gatePrompt([FIXED]), [result('failure')]]],
      recordedResult('failure'),
      (/** @type {string} */ id) => twoRunsThen(id, 'failure'),
    ],
    [
      'gate retry with no valid result',
      GATED_FLOW,
      [FIRST, [gatePrompt([FIXED]), ['exit: 3']]],
      recordedResult('success'),
      (/** @type {string} */ id) => twoRunsThen(id, 'success'),
    ],
  ];
  for (const [name, flow, script, fields, records] of cases) {
    const { ctx, id } = await waitingTask('replay', /** @type {string} */ (flow));
    const env = { ...replayEnv(scriptOf(/** @type {any} */ (script))), BL_TEST_FAIL_SESSION_REMOVAL: '1' };
    const { code, output, result: given } = await sessionUnderPty(ctx, id, env).ended();
    assert.equal(code, 0, output);
    assert.equal(given.error, undefined, `${name}: ${output}`);
    assert.deepEqual(withoutAt(given), { ...fields, records: /** @type {Function} */ (records)(id) }, name);
    assert.match(
      output,
      /warning: bl did not remove the session directory \S+\/\.bl\/tmp\/agent-\S+: injected removal failure/,
      name,
    );
    // The removal failed: the directory is still there.
    assert.equal(
      readdirSync(join(ctx.backlogDir, '.bl', 'tmp')).filter((dir) => dir.startsWith('agent-')).length,
      1,
      name,
    );
    const runs = /** @type {any[]} */ (given.records).filter(({ event }) => event === undefined).length;
    assert.deepEqual(linesAt(ctx, id, 'usage.jsonl'), Array(runs).fill(USAGE), name);
    const { session, ...state } = stateAt(ctx, id);
    assert.deepEqual(state, { status: 'draft', run: 'waiting: hold' }, name);
    assert.equal(session !== undefined, fields.outcome === null, `${name}: only a session with no result keeps its id`);
  }
});
