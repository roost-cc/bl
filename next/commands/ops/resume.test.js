/**
 * The resume op: the SIGUSR2 to the lock holder, and the continuation of an item with no
 * holder, on stories of the uTop flow set with fake steps. The session at a wait box:
 * `bl-next` under pseudo-terminals, on a task flow of the uTop flow set with the replay agent.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'fs';
import { hostname } from 'os';
import { dirname, join } from 'path';
import { checkValue } from '../../config/check.js';
import { STEPS } from '../../engine/flow-set.js';
import { runLongChild } from '../../lib/child.js';
import { holderOf, release, tryLockOnce } from '../../lib/kernel-lock.js';
import { ensureLockDir, itemLockPath } from '../../lib/lock.js';
import { itemDir } from '../../store/items.js';
import { StoreCheckError, now, storeWrite } from '../../store/write.js';
import { copies, createItems, definedSteps, engineBacklog } from '../../test/helpers/engine-backlog.js';
import { withEnv } from '../../test/helpers/env.js';
import { fakeAgentPath } from '../../test/helpers/fake-agent.js';
import { TASK_SUPERSEDE, UTOP_STEPS } from '../../test/helpers/flow-fixture.js';
import { commitFile, git } from '../../test/helpers/git.js';
import { underPty } from '../../test/helpers/pty.js';
import { replayEnv, scriptOf } from '../../test/helpers/replay.js';
import { recordingWake, suspending } from '../../test/helpers/suspending.js';
import { mkTempDir } from '../../test/helpers/tempdir.js';
import { blNextEnv, utopBacklog } from '../../test/helpers/utop-backlog.js';
import { utopText } from '../../test/helpers/utop-pattern.js';
import { waitUntil } from '../../test/helpers/wait-until.js';
import { dispatch } from '../dispatch.js';
import { ENTRY_RECORD_SCHEMA } from '../entry.js';
import { OPS } from './index.js';

/** The uTop catalogue of fake steps with the wait step, whose `agent` step records each box it runs and its `agents`. */
function recordingAgents() {
  /** @type {Array<[string, unknown]>} */
  const seen = [];
  const agent = {
    ...UTOP_STEPS.agent,
    run: async (/** @type {any} */ step, /** @type {any} */ args) => (seen.push([step.box, args.agents]), 'success'),
  };
  return { catalogue: Object.freeze({ ...UTOP_STEPS, agent, wait: STEPS.wait }), seen };
}

/**
 * A backlog with the uTop flow set, no step gates but those of the flow files `flows`, and a
 * `resume` line, and its op context with `catalogue`.
 */
const backlog = (/** @type {Readonly<Record<string, any>>} */ catalogue, flows = {}) => ({
  ...engineBacklog({ 'defined-steps.yaml': definedSteps(), ...flows }, 'repos: {}\n', catalogue, {
    'config/commands.yaml': 'resume: { op: resume, help: continue an item }\n',
  }),
  catalogue,
});

/** The `backlog` of `UTOP_STEPS`, which the file builds once: a copy of its own for each call. */
const utopSteps = copies(() => backlog(UTOP_STEPS));

/** Make one item of `type`, a story by default, with `state`, and give its id. */
const story = async (ctx, state, type = 'story') => (await createItems(ctx, [{ type, state }]))[0];

/** Run `bl-next resume <argv>` through `dispatch`, and give its records. */
const resume = async (ctx, ...argv) => {
  const run = /** @type {import('../dispatch.js').Run} */ (await dispatch(['resume', ...argv], { ...ctx, ops: OPS }));
  return Array.fromAsync(/** @type {any} */ (run.result));
};

const head = (ctx) => git(ctx.backlogDir, 'rev-parse', 'HEAD');

/** Catch stderr for the test, and give the lines printed so far. */
const stderrLines = (t) => {
  /** @type {string[]} */
  const printed = [];
  t.mock.method(process.stderr, 'write', (/** @type {string} */ text) => printed.push(String(text)) > 0);
  return () => printed.join('').split('\n').filter(Boolean);
};

test('bl-next resume of an item that a process suspended at a gate holds sends it SIGUSR2, prints that, gives no records, and the process checks its gate again', async (t) => {
  const { catalogue } = recordingAgents();
  // A step gate of implement that the story's title fails. A holder at a wait box with no
  // outcome gets a session instead of the signal.
  const ctx = backlog(catalogue, { 'gates.yaml': `step_gates:\n  implement: ['title == "Ready"']\n` });
  const id = await story(ctx, { status: 'in_progress', run: 'idle', next: 'implement' });
  const { runs, wake } = recordingWake();
  const run = suspending(t, ctx, { id, resume: true, catalogue, wake });
  await waitUntil(() => (runs.length === 1 ? true : undefined), 'the suspend at the gate');
  assert.deepEqual(runs, ['gated before: implement']);
  const base = head(ctx);

  assert.deepEqual(await resume(ctx, id), []);
  assert.ok(run.lines().includes(`${id}: woke process ${process.pid}`), run.lines().join('\n'));
  // The wake evaluates the gate again, finds it still failing, and suspends again.
  await waitUntil(() => (runs.length === 2 ? true : undefined), 'the check after the wake');
  assert.equal(head(ctx), base);
  assert.equal(holderOf(itemLockPath(ctx.backlogDir, id)), process.pid);

  // A commit that opens the gate wakes the process, and it goes on to stop.
  const doc = join(ctx.backlogDir, itemDir(ctx, id).path, 'index.md');
  writeFileSync(doc, '# Ready\n');
  git(ctx.backlogDir, 'commit', '-qam', 'ready');
  assert.equal((await run.pending).ended, 'stop');
});

test('bl-next resume of a waiting item whose wait box has a logged outcome opens no session and follows the arrow of that outcome', async (t) => {
  stderrLines(t);
  const { catalogue, seen } = recordingAgents();
  const ctx = backlog(catalogue);
  const id = await story(ctx, { status: 'in_progress', run: 'waiting: wait_implement' });
  const outcome = { at: now(), event: 'outcome', box: 'wait_implement', outcome: 'success', by: 'operator' };
  await storeWrite(ctx, { message: `${id}: outcome` }, (w) => w.log(id, outcome));
  const records = await resume(ctx, id);
  // wait_implement's success arrow leads to implement; no session ran, so no usage entry of the box.
  assert.equal(seen[0][0], 'implement');
  assert.ok(
    records.every((record) => record.step !== 'wait_implement'),
    JSON.stringify(records),
  );
  assert.deepEqual([records[0].event, records.at(-1).event], ['flow_start', 'flow_end']);
});

test('bl-next resume with no holder continues an interrupted item at its box and streams its log entries with item_id', async (t) => {
  stderrLines(t);
  const { catalogue, seen } = recordingAgents();
  const ctx = backlog(catalogue);
  const id = await story(ctx, { status: 'in_progress', run: 'active: implement', host: hostname() });
  const records = await resume(ctx, id);
  assert.equal(seen[0][0], 'implement', 'the interrupted box runs first');
  const { item_id, event, resume: resumed } = records[0];
  assert.deepEqual({ item_id, event, resumed }, { item_id: id, event: 'flow_start', resumed: true });
  assert.equal(records.at(-1).event, 'flow_end');
  for (const record of records) assert.deepEqual(checkValue(ENTRY_RECORD_SCHEMA, record), [], JSON.stringify(record));
});

test('bl-next resume of an idle item with no next prints the entries from its status, gives no records and commits nothing', async (t) => {
  const lines = stderrLines(t);
  const ctx = utopSteps();
  const id = await story(ctx, { status: 'refined', run: 'idle' });
  const base = head(ctx);
  assert.deepEqual(await resume(ctx, id), []);
  assert.deepEqual(lines(), [`${id}: nothing to continue; entries from refined: refine, run, implement, supersede`]);
  assert.equal(head(ctx), base);
});

test('bl-next resume --agent <profile> replaces the agents of the defined step of the start box only', async (t) => {
  stderrLines(t);
  const { catalogue, seen } = recordingAgents();
  const ctx = backlog(catalogue);
  const id = await story(ctx, { status: 'in_progress', run: 'active: implement', host: hostname() });
  // The override's profile is checked at the start: a fake claude is on the PATH.
  await withEnv({ PATH: fakeAgentPath('claude') }, () => resume(ctx, id, '--agent', 'claude'));
  const { nodes } = ctx.flowSet.flows.story;
  const implement = seen.filter(([box]) => nodes[box].defined === 'implement');
  assert.deepEqual(
    implement.map(([, agents]) => agents),
    implement.map(() => ['claude']),
  );
  const others = seen.filter(([box]) => nodes[box].defined !== 'implement');
  assert.ok(others.length > 0, 'another agent box ran');
  assert.ok(
    others.every(([, agents]) => JSON.stringify(agents) !== '["claude"]'),
    JSON.stringify(others),
  );
});

test('bl-next resume --agent refuses a start box that runs no defined step, with no commit', async () => {
  const ctx = utopSteps();
  const id = await story(ctx, { status: 'in_progress', run: 'idle', next: 'child_check' });
  const base = head(ctx);
  await assert.rejects(resume(ctx, id, '--agent', 'claude'), {
    message: `${id}: --agent needs a start box that runs a defined step, and child_check runs none`,
  });
  assert.equal(head(ctx), base);
});

/**
 * Assert that `bl-next resume <id>` rejects with `expected` while this process holds the item lock
 * with no SIGUSR2 listener, so a signal from the op would end the test.
 */
async function refusedUnderLock(/** @type {any} */ ctx, /** @type {string} */ id, /** @type {any} */ expected) {
  ensureLockDir(ctx.backlogDir);
  const lock = /** @type {{ taken: any }} */ (tryLockOnce(itemLockPath(ctx.backlogDir, id), 'the test'));
  try {
    await assert.rejects(resume(ctx, id), expected);
  } finally {
    release(lock.taken);
  }
}

for (const [what, text] of /** @type {const} */ ([
  ['missing', null],
  ['not JSON', '{'],
  ['not an object', '[]'],
  ['a run state that fails its schema', '{ "status": "in_progress", "run": "later" }'],
])) {
  test(`bl-next resume of an item whose state.json is ${what} refuses with the faults that bl-validate gives, and commits nothing`, async () => {
    const { catalogue, seen } = recordingAgents();
    const ctx = backlog(catalogue);
    const id = await story(ctx, { status: 'in_progress', run: 'idle', next: 'implement' });
    const path = `${itemDir(ctx, id).path}/state.json`;
    if (text === null) {
      git(ctx.backlogDir, 'rm', '-q', path);
      git(ctx.backlogDir, 'commit', '-q', '-m', 'chore: no state');
    } else commitFile(ctx.backlogDir, path, text, 'chore: a bad state');
    const base = head(ctx);
    await refusedUnderLock(
      ctx,
      id,
      (/** @type {any} */ error) =>
        error instanceof StoreCheckError &&
        error.message.startsWith(`${id}: no flow starts or goes on`) &&
        error.message.includes(`\n  ${id} state.json: `),
    );
    assert.deepEqual(seen, []);
    assert.equal(head(ctx), base);
  });
}

for (const [what, state] of /** @type {Array<[string, Record<string, unknown>]>} */ ([
  ['waiting', { run: 'waiting: wait_implement' }],
  ['idle with a next box', { run: 'idle', next: 'implement' }],
  ['interrupted', { run: 'active: implement', host: hostname() }],
])) {
  test(`bl-next resume of a closed item that is ${what} refuses with closedRefusal's message, runs nothing and commits nothing`, async () => {
    const { catalogue, seen } = recordingAgents();
    const ctx = backlog(catalogue);
    const id = await story(ctx, { status: 'done', ...state });
    const base = head(ctx);
    await refusedUnderLock(ctx, id, {
      message: `${id} is closed (status done); no flow runs on a closed item; bl force ${id} /status <open status> reopens it`,
    });
    assert.deepEqual(seen, []);
    assert.equal(head(ctx), base);
  });

  test(`bl-next resume of an open item that is ${what} and has a fault refuses with the faults, opens no session, signals no process and commits nothing`, async () => {
    const { catalogue, seen } = recordingAgents();
    const ctx = backlog(catalogue);
    const id = await story(ctx, { status: 'in_progress', ...state });
    // A key that the story type does not declare, by a committed hand edit.
    commitFile(ctx.backlogDir, `${itemDir(ctx, id).path}/attributes.json`, '{ "bogus": true }\n', 'chore: edit');
    const base = head(ctx);
    await refusedUnderLock(
      ctx,
      id,
      (/** @type {any} */ error) =>
        error instanceof StoreCheckError &&
        error.message.startsWith(`${id}: no flow starts or goes on`) &&
        error.message.includes(`\n  ${id} attributes.json`),
    );
    assert.deepEqual(seen, []);
    assert.equal(head(ctx), base);
  });
}

test('bl-next resume of an item that does not exist names it', async () => {
  const ctx = utopSteps();
  await assert.rejects(resume(ctx, 'S-99'), { message: 'there is no item S-99 in the backlog' });
});

// ---- the session at a wait box, bl-next under pseudo-terminals ----

/** bl-next with the fake steps of the uTop flow set and the real wait step. */
const WITH_UTOP_STEPS = join(import.meta.dirname, '..', '..', 'test', 'helpers', 'bl-next-utop-steps.js');

/**
 * The uTop flow set with its task flow replaced: the entry `run` starts at the wait box `hold` of
 * the defined step `operator_session`, whose `success` arrow sets `done`.
 */
const TASK_FLOW = [
  'flows:',
  '  task:',
  '    entries:',
  '      run: { from: [draft], start: hold }',
  TASK_SUPERSEDE.entry,
  '    steps:',
  '      hold: { use: operator_session, success: { status: done, next: stop }, failure: { status: superseded, next: stop } }',
  TASK_SUPERSEDE.step,
  '',
].join('\n');

/**
 * A uTop backlog of `bl-next` with `TASK_FLOW`, the commands `run` and `resume`, and the profile
 * `replay-b` beside the fixture's, and one task with `state`.
 */
async function sessionBacklog(/** @type {Record<string, unknown>} */ state) {
  const ctx = taskFlowBacklog();
  return { ctx, id: await story(ctx, state, 'task') };
}

/** The backlog of `sessionBacklog` before its task, which the file builds once: a copy of its own for each call. */
const taskFlowBacklog = copies(() =>
  utopBacklog({
    flows: { 'task.yaml': TASK_FLOW },
    commands:
      'run: { entry: run, help: run a task }\nresume: { op: resume, help: continue an item }\n' +
      'outcome: { op: outcome, help: record an outcome }\n',
    catalogue: { ...UTOP_STEPS, wait: STEPS.wait },
    files: { 'config/agents.yaml': `${utopText('config/agents.yaml')}replay-b: { adapter: replay }\n` },
  }),
);

/** `bl-next <argv>` under a pseudo-terminal of its own, on the backlog of `ctx`, with `env` added. */
const blNext = (
  /** @type {any} */ ctx,
  /** @type {string[]} */ argv,
  /** @type {Record<string, string>} */ env = {},
) => {
  const home = dirname(ctx.backlogDir);
  return underPty([WITH_UTOP_STEPS, ...argv], {
    env: blNextEnv(home, { BL_BACKLOG_DIR: ctx.backlogDir, ...env }),
    cwd: home,
  });
};

/**
 * The JSON Lines records that `--json` printed on the terminal `output`. A record may follow the
 * agent's last output on its terminal line.
 */
const recordsIn = (/** @type {string} */ output) =>
  output
    .split(/\r?\n/)
    .filter((line) => line.includes('{"item_id"'))
    .map((line) => JSON.parse(line.slice(line.indexOf('{"item_id"'))));

/** The item's state.json and log entries as committed. */
const stored = (/** @type {any} */ ctx, /** @type {string} */ id) => {
  const path = itemDir(ctx, id).path;
  const show = (/** @type {string} */ file) => git(ctx.backlogDir, 'show', `HEAD:${path}/${file}`);
  return {
    state: JSON.parse(show('state.json')),
    log: show('log.jsonl')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
  };
};

const result = (/** @type {string} */ outcome) => `result: { outcome: ${outcome}, summary: done }`;
const ASK =
  "ask: { question: 'Ship it?', choices: { yes: [{ result: { outcome: success, summary: shipped } }], " +
  'no: [{ result: { outcome: failure, summary: held } }] } }';
/** The match of the session's prompt, `operator-session.md` of the fixture. */
const PROMPT = 'waits at a wait box';

test('bl-next resume in a second terminal opens the session of the wait box where a suspended process holds the item; that process follows the success arrow', async () => {
  const { ctx, id } = await sessionBacklog({ status: 'draft', run: 'idle' });
  const first = blNext(ctx, ['run', id]);
  const suspended =
    `${id}: suspended at waiting: hold: bl resume ${id} on a terminal opens a session, ` +
    `or bl outcome ${id} success|failure records the outcome`;
  await first.until(suspended);
  const holder = first.term.pid;

  const second = blNext(ctx, ['resume', id], replayEnv(scriptOf([[PROMPT, ["say: 'Looking at it.'", ASK]]])));
  await second.until('Ship it? [yes/no]');
  // The run state stays waiting: hold while the session runs, with the session beside it.
  const during = stored(ctx, id).state;
  assert.deepEqual({ ...during, session: undefined }, { status: 'draft', run: 'waiting: hold', session: undefined });
  assert.equal(during.session.profile, 'replay');
  second.term.write('yes\r');
  const resumed = await second.ended();
  assert.equal(resumed.code, 0, resumed.output);
  assert.ok(resumed.output.includes(`${id}: success recorded for hold; process ${holder} goes on`), resumed.output);

  const ran = await first.ended();
  assert.equal(ran.code, 0, ran.output);
  assert.ok(!ran.output.includes('Looking at it.'), 'the session ran in the second terminal only');
  const { state, log } = stored(ctx, id);
  assert.deepEqual(state, { status: 'done', run: 'idle' });
  const outcome = log.find(({ event }) => event === 'outcome');
  assert.deepEqual(
    { ...outcome, at: undefined },
    {
      at: undefined,
      event: 'outcome',
      box: 'hold',
      outcome: 'success',
      note: 'the interactive session (replay)',
      by: 'operator',
    },
  );
  assert.equal(log.at(-1).ended, 'stop');
});

test('bl-next resume with no holder opens the session, records its outcome, and streams the records of the flow that follows the arrow', async () => {
  const { ctx, id } = await sessionBacklog({ status: 'draft', run: 'waiting: hold' });
  const { code, output } = await blNext(
    ctx,
    ['resume', id, '--json'],
    replayEnv(scriptOf([[PROMPT, [result('failure')]]])),
  ).ended();
  assert.equal(code, 0, output);
  const records = recordsIn(output);
  assert.deepEqual(
    records.map(({ event, step, outcome, resume: resumed, ended }) => ({ event, step, outcome, resumed, ended })),
    [
      { event: undefined, step: 'hold', outcome: undefined, resumed: undefined, ended: undefined },
      { event: 'outcome', step: undefined, outcome: 'failure', resumed: undefined, ended: undefined },
      { event: 'flow_start', step: undefined, outcome: undefined, resumed: true, ended: undefined },
      { event: 'flow_end', step: undefined, outcome: 'failure', resumed: undefined, ended: 'stop' },
    ],
  );
  assert.ok(records.every(({ item_id }) => item_id === id));
  assert.deepEqual(stored(ctx, id).state, { status: 'superseded', run: 'idle' });
});

test('bl-next resume of a session with no outcome says the item waits, and the next bl-next resume continues the same session, whether it exits 3 or 0 with no result file', async () => {
  for (const exit of [3, 0]) {
    const { ctx, id } = await sessionBacklog({ status: 'draft', run: 'waiting: hold' });
    const log = join(mkTempDir('bl-resume-log-'), 'log');
    const turn = (/** @type {string} */ text) => `run: [sh, -c, 'echo ${text} >> ${log}']`;
    // One script and one replay state for both runs, so the second resumes the first session.
    const env = replayEnv(scriptOf([[PROMPT, [turn('before'), `exit: ${exit}`, turn('after'), result('success')]]]));
    const first = await blNext(ctx, ['resume', id], env).ended();
    assert.equal(first.code, 0, `exit ${exit}: ${first.output}`);
    assert.ok(first.output.includes(`${id}: no outcome; the item waits at hold`), first.output);
    const { session } = stored(ctx, id).state;
    assert.deepEqual(stored(ctx, id).state, { status: 'draft', run: 'waiting: hold', session });
    assert.equal(session.profile, 'replay');

    const second = await blNext(ctx, ['resume', id], env).ended();
    assert.equal(second.code, 0, second.output);
    assert.deepEqual(
      readFileSync(log, 'utf8').split('\n'),
      ['before', 'after', ''],
      'the second run went on after the exit',
    );
    assert.deepEqual(stored(ctx, id).state, { status: 'done', run: 'idle' });
  }
});

/** An ask whose answer `yes` ends the session with no valid result. */
const ASK_NONE = "ask: { question: 'Ship it?', choices: { yes: [{ exit: 3 }], no: [{ exit: 3 }] } }";

test('resume_follows_concurrent_outcome_after_null_session: bl-next resume follows an outcome that bl outcome logs during the session, with or without a holder', async () => {
  const STATUS = { success: 'done', failure: 'superseded' };
  const cases = [
    // [the session's script, the outcome of bl outcome, whether a suspended process holds the item]
    [ASK_NONE, 'failure', false],
    [ASK_NONE, 'success', false],
    [ASK, 'failure', false],
    [ASK_NONE, 'failure', true],
    [ASK, 'failure', true],
  ];
  for (const [script, logged, held] of /** @type {Array<[string, 'success'|'failure', boolean]>} */ (cases)) {
    const name = `${script === ASK ? 'success' : 'no'} session result, bl outcome ${logged}, holder ${held}`;
    const { ctx, id } = await sessionBacklog({ status: 'draft', run: held ? 'idle' : 'waiting: hold' });
    const first = held ? blNext(ctx, ['run', id]) : null;
    await first?.until(`${id}: suspended at waiting: hold`);
    const session = blNext(ctx, ['resume', id], replayEnv(scriptOf([[PROMPT, [script]]])));
    await session.until('Ship it? [yes/no]');
    const command = await dispatch(['outcome', id, logged], { ...ctx, ops: OPS });
    await Array.fromAsync(command.result);
    session.term.write('yes\r');
    const resumed = await session.ended();
    assert.equal(resumed.code, 0, `${name}: ${resumed.output}`);
    assert.ok(!resumed.output.includes('no outcome; the item waits'), `${name}: ${resumed.output}`);
    if (first !== null) {
      const ran = await first.ended();
      assert.equal(ran.code, 0, `${name}: ${ran.output}`);
    }
    const { state, log } = stored(ctx, id);
    assert.deepEqual(state, { status: STATUS[logged], run: 'idle' }, name);
    const outcomes = log.filter(({ event }) => event === 'outcome').map(({ outcome }) => outcome);
    assert.deepEqual(outcomes, [logged], `${name}: only the outcome of bl outcome is recorded`);
  }
});

test('resume_reports_state_change_without_outcome: when bl force moves the item during the session, bl-next resume reports the run state and starts no flow, with or without a holder', async () => {
  const cases = [
    // [the session's script, the outcome of bl outcome before the move or null, whether a process holds the item]
    [ASK_NONE, null, false],
    [ASK_NONE, null, true],
    [ASK_NONE, 'failure', false],
    [ASK, 'failure', false],
  ];
  for (const [script, logged, held] of /** @type {Array<[string, string|null, boolean]>} */ (cases)) {
    const name = `${script === ASK ? 'success' : 'no'} session result, bl outcome ${logged}, holder ${held}`;
    const { ctx, id } = await sessionBacklog({ status: 'draft', run: held ? 'idle' : 'waiting: hold' });
    const first = held ? blNext(ctx, ['run', id]) : null;
    await first?.until(`${id}: suspended at waiting: hold`);
    const session = blNext(ctx, ['resume', id, '--json'], replayEnv(scriptOf([[PROMPT, [script]]])));
    await session.until('Ship it? [yes/no]');
    if (logged !== null) await Array.fromAsync((await dispatch(['outcome', id, logged], { ...ctx, ops: OPS })).result);
    // bl force moves the item: the session's id goes first, because state.json allows it only while it waits.
    await OPS.force.run({ id, path: '/session', value: 'null' }, ctx);
    await OPS.force.run({ id, path: '/run', value: 'idle' }, ctx);
    const moved = head(ctx);
    session.term.write('yes\r');
    const resumed = await session.ended();
    assert.equal(resumed.code, 0, `${name}: ${resumed.output}`);
    const said = `${id}: ${logged === null ? 'no outcome' : `${logged} recorded for hold`}; the run state is idle`;
    assert.ok(resumed.output.includes(said), `${name}: ${resumed.output}`);
    assert.ok(!resumed.output.includes('nothing to continue'), `${name}: no flow starts: ${resumed.output}`);
    assert.ok(!resumed.output.includes('goes on'), `${name}: ${resumed.output}`);
    // The session's end commit holds its usage only, and no flow ran after it.
    assert.equal(git(ctx.backlogDir, 'rev-parse', 'HEAD~1'), moved, name);
    assert.deepEqual(
      recordsIn(resumed.output).map(({ step }) => step),
      ['hold'],
      `${name}: the usage entry only`,
    );
    assert.deepEqual(stored(ctx, id).state, { status: 'draft', run: 'idle' }, name);
    if (first !== null) {
      const ran = await first.ended();
      assert.ok(
        ran.output.includes(`${id}: the run state changed to idle; this process ends`),
        `${name}: ${ran.output}`,
      );
    }
  }
});

test('bl-next resume of a waiting item in a process with no terminal refuses and commits nothing', async () => {
  const { ctx, id } = await sessionBacklog({ status: 'draft', run: 'waiting: hold' });
  const base = head(ctx);
  const home = dirname(ctx.backlogDir);
  // A detached child is the leader of a new session, so it has no controlling terminal.
  const { status, stderr } = await runLongChild(process.execPath, [WITH_UTOP_STEPS, 'resume', id], {
    env: blNextEnv(home, { BL_BACKLOG_DIR: ctx.backlogDir }),
    cwd: home,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
  });
  assert.notEqual(status, 0, stderr);
  assert.ok(stderr.includes(`${id}: waits at hold; the session needs a terminal`), stderr);
  assert.equal(head(ctx), base);
  assert.deepEqual(stored(ctx, id).state, { status: 'draft', run: 'waiting: hold' });
});

test('bl-next resume of a waiting item whose flow the configuration no longer has names the item type, and commits nothing', async () => {
  const { ctx, id } = await sessionBacklog({ status: 'draft', run: 'waiting: hold' });
  const base = head(ctx);
  const { flows } = ctx.flowSet;
  const removed = { ...ctx, flowSet: { ...ctx.flowSet, flows: { story: flows.story } } };
  await assert.rejects(resume(removed, id), { message: `${id}: the item type task has no flow` });
  assert.equal(head(ctx), base);
});

test('bl-next resume --agent <profile> opens the session with that profile', async () => {
  const { ctx, id } = await sessionBacklog({ status: 'draft', run: 'waiting: hold' });
  const env = replayEnv(scriptOf([[PROMPT, [result('success')]]]));
  const { code, output } = await blNext(ctx, ['resume', id, '--agent', 'replay-b', '--json'], env).ended();
  assert.equal(code, 0, output);
  const usage = recordsIn(output).find(({ step }) => step === 'hold');
  assert.equal(usage.agent, 'replay-b');
  const outcome = stored(ctx, id).log.find(({ event }) => event === 'outcome');
  assert.equal(outcome.note, 'the interactive session (replay-b)');
});
