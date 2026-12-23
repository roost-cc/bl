// The agent step (F-141 D5, D7, D8, D9), on a fixture task flow beside the uTop flow set,
// run by F-139's runner with the real step catalogue and the replay dev dependency (Decision A3).
// It is here, not in steps/, because only engine/ may import the runner (the layer rule, F-135 D3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { hostname } from 'os';
import { delimiter, join } from 'path';
import { parse as parseYaml } from 'yaml';
import { ConfigurationFaults } from '../config/check.js';
import { STEPS } from '../steps/index.js';
import { repoContexts } from '../steps/worktrees.js';
import { itemDir } from '../store/items.js';
import { storeWrite } from '../store/write.js';
import { fixtureText, itemStatusLines } from '../test/helpers/config-fixture.js';
import { createItems, engineBacklog } from '../test/helpers/engine-backlog.js';
import { withEnv } from '../test/helpers/env.js';
import { failSessionRemoval } from '../test/helpers/fail-session-removal.js';
import { UTOP, UTOP_STEPS } from '../test/helpers/flow-fixture.js';
import { git, tempRepo } from '../test/helpers/git.js';
import { editDocument } from '../test/helpers/signing.js';
import { noReplayPath, REPLAY_BIN, replayEnv, replaySessions, scriptOf } from '../test/helpers/replay.js';
import { stderrOfAsync } from '../test/helpers/streams.js';
import { flowChildUnderPty } from '../test/helpers/flow-child-run.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { utopText } from '../test/helpers/utop-pattern.js';
import { runFlow } from './runner.js';
import { waitForWake } from './wake.js';

const CATALOGUE = { ...UTOP_STEPS, ...STEPS };

/**
 * A task flow whose `run` entry starts at the agent box `first`, with the `with:` text `args`; text
 * after the `with:` map in `args`, such as `after: […]`, adds keys to the box.
 */
const taskFlow = (/** @type {string} */ args) =>
  [
    'flows:',
    '  task:',
    '    entries:',
    '      run: { from: [draft], start: first }',
    '    steps:',
    `      first: { use: agent, with: ${args}, success: { status: done, next: stop }, failure: { status: superseded, next: stop } }`,
    '',
  ].join('\n');

const HEADLESS = '{ agents: [replay], prompt: { task: work.md }, schema: implement.json, mode: headless }';

/** The prompt of the task: a name of the record, a partial, a {{#bl}} line and a {{config.…}} name. */
const PROMPT =
  'Work {{item_id}} ({{title}}): {{> tools}} {{#bl}}show {{item_id}}{{/bl}} language {{config.language}}\n';

/**
 * A replay script whose one entry matches `match` and gives `result`, after the turns `before`.
 * @param {string} match
 * @param {string} result  the result as YAML flow text
 * @param {string[]} [before]
 */
const script = (match, result, before = []) => scriptOf([[match, [...before, `result: ${result}`]]]);

/**
 * A backlog with the task flow of `args`, `files` beside it, and one task with `state`; its context
 * has a `{{#bl}}` runner that gives `[<line>]`.
 * @param {string} [args]
 * @param {{ backlogYaml?: string, files?: Record<string, string>, flows?: Record<string, string>,
 *   state?: Record<string, unknown> }} [options]
 */
async function task(
  args = HEADLESS,
  { backlogYaml = 'repos: {}\n', files = {}, flows: more = {}, state = { status: 'draft', run: 'idle' } } = {},
) {
  const flows = { 'task.yaml': taskFlow(args), ...more };
  const base = engineBacklog(flows, backlogYaml, CATALOGUE, {
    'config/prompts/work.md': PROMPT,
    'config/partials/tools.mustache': 'tools of {{item_id}}',
    ...files,
  });
  const ctx = { ...base, bl: async (/** @type {string} */ line) => `[${line}]` };
  const [id] = await createItems(ctx, [{ type: 'task', state }]);
  return { ctx, id };
}

/**
 * Run the task's `run` entry once with replay on `scriptPath`, the variables `env` over replay's,
 * and give its result or its crash.
 */
const run = (
  /** @type {any} */ ctx,
  /** @type {string} */ id,
  /** @type {string} */ scriptPath,
  extra = {},
  env = {},
) =>
  withEnv({ ...replayEnv(scriptPath), ...env }, () =>
    runFlow(ctx, { id, by: 'operator', entry: 'run', catalogue: CATALOGUE, ...extra }).catch((e) => e),
  );

/** The task's usage.jsonl entries in HEAD, or `[]` when HEAD holds none. */
function usageAtHead(/** @type {any} */ ctx, /** @type {string} */ id) {
  const path = `${itemDir(ctx, id).path}/usage.jsonl`;
  if (!git(ctx.backlogDir, 'ls-tree', '--name-only', 'HEAD', path)) return [];
  return git(ctx.backlogDir, 'show', `HEAD:${path}`)
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test('a headless agent box on replay gets the rendered prompt and takes the scripted outcome', async () => {
  // replay matches the whole rendered prompt, so a name that was not filled matches no entry.
  const rendered = '^Work T-1 \\(task 1\\): tools of T-1 \\[show T-1\\] language en\\n';
  for (const [outcome, status] of [
    ['success', 'done'],
    ['failure', 'superseded'],
  ]) {
    const { ctx, id } = await task();
    const result = await run(ctx, id, script(rendered, `{ outcome: ${outcome}, summary: done }`));
    assert.deepEqual(result, { ended: 'stop', status, outcome }, outcome);
  }
});

test("the box's commit holds one usage entry: the box path, the profile name and zero tokens", async () => {
  const { ctx, id } = await task();
  await run(ctx, id, script('Work', '{ outcome: success, summary: done }'));
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%s'), `${id}: first success`);
  const [entry, ...rest] = usageAtHead(ctx, id);
  assert.deepEqual(rest, []);
  assert.match(entry.at, /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual(
    { ...entry, at: undefined },
    { at: undefined, step: 'first', agent: 'replay', input: 0, output: 0, cache_creation: 0, cache_read: 0 },
  );
  // runSession removes its directory under .bl/tmp/.
  assert.deepEqual(
    readdirSync(join(ctx.backlogDir, '.bl', 'tmp')).filter((name) => name.startsWith('agent-')),
    [],
  );
});

test("a result that fails the box's schema is a crash whose message holds ajv's error path", async () => {
  // replay checks the result against the schema bl gives it, and writes none that fails.
  const refused = await task();
  const crash = await run(refused.ctx, refused.id, script('Work', '{ outcome: success, summary: 5 }'));
  assert.equal(crash.name, 'FlowCrash');
  assert.match(crash.message, /^first: no entry of agents gave a valid result: replay: replay exited 1: .*\/summary/);
  assert.deepEqual(usageAtHead(refused.ctx, refused.id), [], 'a crash commits no usage entry');
  // A profile whose PATH starts replay through a shim that gives it an open schema lets the
  // result through, and bl's own check of the box's schema refuses it.
  const dir = mkTempDir('bl-agent-open-');
  const open = join(dir, 'open.json');
  writeFileSync(open, JSON.stringify({ type: 'object' }));
  const shim = [
    '#!/bin/sh',
    'prev=',
    'for a in "$@"; do',
    '  shift',
    `  [ "$prev" = --schema ] && a='${open}'`,
    '  set -- "$@" "$a"',
    '  prev=$a',
    'done',
    `exec '${join(REPLAY_BIN, 'replay')}' "$@"`,
    '',
  ];
  writeFileSync(join(dir, 'replay'), shim.join('\n'), { mode: 0o755 });
  const loose = await task(undefined, {
    files: {
      'config/agents.yaml': `replay: { adapter: replay, env: { PATH: '${dir}${delimiter}${process.env.PATH}' } }\n`,
    },
  });
  const checked = await run(loose.ctx, loose.id, script('Work', '{ outcome: success, summary: 5 }'));
  assert.equal(checked.name, 'FlowCrash');
  assert.equal(
    checked.message,
    'first: no entry of agents gave a valid result: replay: the result fails implement.json: /summary: must be string',
  );
});

test("an item type that the box's prompt map does not name is a crash that names the type", async () => {
  const { ctx, id } = await task(
    '{ agents: [replay], prompt: { story: work.md }, schema: implement.json, mode: headless }',
  );
  const crash = await run(ctx, id, script('Work', '{ outcome: success, summary: done }'));
  assert.equal(crash.name, 'FlowCrash');
  assert.equal(crash.message, 'first: the prompt map of first names no file for the item type task');
  const schema = await task('{ agents: [replay], prompt: work.md, schema: { story: implement.json }, mode: headless }');
  const schemaCrash = await run(schema.ctx, schema.id, script('Work', '{ outcome: success, summary: done }'));
  assert.equal(schemaCrash.message, 'first: the schema map of first names no file for the item type task');
});

test('choices given in the box reach the prompt', async () => {
  const { ctx, id } = await task(
    '{ agents: [replay], prompt: work.md, schema: implement.json, mode: headless, choices: [fix, defer] }',
    { files: { 'config/prompts/work.md': 'Choose {{#choices}}<{{.}}>{{/choices}}\n' } },
  );
  const result = await run(ctx, id, script('^Choose <fix><defer>\\n', '{ outcome: success, summary: done }'));
  assert.equal(result.outcome, 'success');
});

/**
 * Two repo contexts in the unit directory `unit` whose `repo.pre-agent` appends `pre <repo> <working
 * directory>` to `log`, and fails in a worktree that holds a file `fail`; a replay session appends
 * `session <working directory>` to the same log.
 */
async function preAgentTask() {
  const log = join(mkTempDir('bl-agent-log-'), 'log');
  const command = `echo pre {{repo}} "$PWD" >> ${log}; test ! -e fail || { echo "no tools in {{repo}}" >&2; exit 1; }`;
  const backlogYaml = `repos: { a: {}, b: {} }\nplugin_registry: { stages: { repo.pre-agent: '${command}' } }\n`;
  const { ctx, id } = await task(undefined, { backlogYaml });
  const unit = mkTempDir('bl-unit-');
  const repos = [tempRepo('a', unit), tempRepo('b', unit)];
  const scriptPath = script('Work', '{ outcome: success, summary: done }', [
    `run: [sh, -c, 'echo session "$PWD" >> ${log}']`,
  ]);
  return { ctx, id, unit, repos, log, scriptPath, repoContexts: () => repos };
}

test("with a test's repo contexts, repo.pre-agent runs once in each worktree before the session", async () => {
  const { ctx, id, unit, repos, log, scriptPath, repoContexts } = await preAgentTask();
  const result = await run(ctx, id, scriptPath, { repoContexts });
  assert.equal(result.outcome, 'success');
  const [a, b] = repos.map((repo) => repo.worktree_path);
  // With two repo contexts, the session runs in the unit directory (F-143 Decision A3).
  assert.deepEqual(readFileSync(log, 'utf8').split('\n'), [`pre a ${a}`, `pre b ${b}`, `session ${unit}`, '']);
});

test('a failing repo.pre-agent is a crash that names the repo, and no session starts', async () => {
  const { ctx, id, repos, log, scriptPath, repoContexts } = await preAgentTask();
  writeFileSync(join(repos[1].worktree_path, 'fail'), '');
  const crash = await run(ctx, id, scriptPath, { repoContexts });
  assert.equal(crash.name, 'FlowCrash');
  assert.equal(crash.message, 'first: repo.pre-agent failed in b: no tools in b');
  assert.ok(!readFileSync(log, 'utf8').includes('session'));
});

test("worktree_clean() and worktree_unchanged() as post-conditions of an agent box read the test's repo contexts", async () => {
  const backlogYaml = "repos: { a: {} }\nplugin_registry: { stages: { repo.pre-agent: 'true' } }\n";
  const add = "run: [sh, -c, 'echo x > new']";
  const commit = 'run: [git, commit, -q, --allow-empty, -m, wip]';
  for (const [after, turns, outcome] of [
    ['worktree_clean()', [add], 'failure'],
    ['worktree_clean()', [commit], 'success'],
    ['worktree_unchanged()', [commit], 'failure'],
    ['worktree_unchanged()', [], 'success'],
  ]) {
    const { ctx, id } = await task(`${HEADLESS}, after: ['${after}']`, { backlogYaml });
    const repos = [tempRepo('a')];
    const scriptPath = script('Work', '{ outcome: success, summary: done }', /** @type {string[]} */ (turns));
    const result = await run(ctx, id, scriptPath, { repoContexts: () => repos });
    const status = outcome === 'success' ? 'done' : 'superseded';
    assert.deepEqual(result, { ended: 'stop', status, outcome }, `${after} after ${turns.join(', ') || 'no change'}`);
  }
});

// ---- the result kind findings (F-142 D2, D3, Decisions A3 and A4) ----
// Every fixture backlog has the result-kind schemas of next/test/fixtures/schemas/ (`AGENT_FILES`).

/** The `with:` of a findings box whose round counter is `self_rounds`. */
const FINDINGS_BOX =
  '{ agents: [replay], prompt: work.md, schema: review-findings.json, mode: headless, result: findings, round: self_rounds }';

/** A result with two findings, a nit and a Must fix, as YAML flow text. */
const TWO_FINDINGS =
  "{ outcome: success, findings: [{ category: Nit, text: 'name the constant', file: '' }, " +
  "{ category: 'Must fix', text: 'the date uses the server time zone', file: footer.js }] }";

/** The state of an item in round 2 of self_rounds. */
const ROUND_2 = { status: 'draft', run: 'idle', counters: { self_rounds: { value: 2, threshold: 3 } } };

/** A file of the backlog at the commit `rev`. */
const fileAt = (/** @type {any} */ ctx, /** @type {string} */ rev, /** @type {string} */ path) =>
  git(ctx.backlogDir, 'show', `${rev}:${path}`);

test("a result: findings box commits the session's findings with the next ids of the round, and a change.md block, before the box's commit; its post-condition sees them", async () => {
  // A feature is its own work unit; its flow is the task flow's one box, with a post-condition.
  const flow = taskFlow(
    `${FINDINGS_BOX}, after: ['findings.size() == 3 && findings.exists(f, f.id == "R2-3" && f.state == "open")']`,
  ).replace('  task:', '  feature:');
  const base = engineBacklog({ 'feature.yaml': flow }, 'repos: {}\n', CATALOGUE, {
    'config/prompts/work.md': 'Work {{item_id}}\n',
  });
  const ctx = { ...base, bl: async (/** @type {string} */ line) => `[${line}]` };
  const [id] = await createItems(ctx, [{ type: 'feature', state: ROUND_2 }]);
  const held = { id: 'R2-1', round: 2, category: 'Nit', text: 'sort the imports', file: 'a.js', state: 'fixed' };
  await storeWrite(ctx, { message: 'chore: findings' }, (w) => w.findings(id, () => [held]));

  const result = await run(ctx, id, script('Work', TWO_FINDINGS));
  assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' });
  assert.equal(subjectAt(ctx), `${id}: first success`);
  assert.equal(subjectAt(ctx, 'HEAD~1'), `${id}: first findings`);
  const dir = itemDir(ctx, id).path;
  assert.deepEqual(JSON.parse(fileAt(ctx, 'HEAD~1', `${dir}/findings.json`)), [
    held,
    { id: 'R2-2', round: 2, category: 'Nit', text: 'name the constant', file: '', state: 'open' },
    {
      id: 'R2-3',
      round: 2,
      category: 'Must fix',
      text: 'the date uses the server time zone',
      file: 'footer.js',
      state: 'open',
    },
  ]);
  // `git` trims the file's last newline.
  assert.equal(
    fileAt(ctx, 'HEAD~1', `${dir}/change.md`),
    [
      '## Round 2: first',
      '',
      '### Must fix',
      '',
      '- R2-3 `footer.js`: the date uses the server time zone',
      '',
      '### Nit',
      '',
      '- R2-2: name the constant',
    ].join('\n'),
  );
  // The box's commit holds no findings of its own.
  assert.ok(!git(ctx.backlogDir, 'show', '--name-only', '--format=', 'HEAD').includes('findings.json'));
});

test('a result: findings box whose writes cannot be made ends with failure and the error as its note, and writes no findings', async () => {
  // A task is in no work unit, so its findings have nowhere to go.
  const { ctx, id } = await task(FINDINGS_BOX, { state: ROUND_2 });
  const { value: result, chunks } = await stderrOfAsync(() => run(ctx, id, script('Work', TWO_FINDINGS)));
  assert.deepEqual(result, { ended: 'stop', status: 'superseded', outcome: 'failure' });
  assert.deepEqual(chunks, [`first: ${id} has no work unit to hold its findings\n`]);
  assert.equal(subjectAt(ctx, 'HEAD~1'), `${id}: first session ${stateAt(ctx, id, 'HEAD~1').session.id}`);
  assert.ok(!existsSync(join(ctx.backlogDir, itemDir(ctx, id).path, 'findings.json')));
});

// ---- the result kind answers, and one resume for unanswered ids (F-142 D3, the F-156 note) ----

/** The findings of the unit when the fix box starts: two open, and one fixed in an earlier round. */
const HELD_FINDINGS = [
  {
    id: 'R1-1',
    round: 1,
    category: 'Must fix',
    text: 'the date uses the server time zone',
    file: 'footer.js',
    state: 'open',
  },
  { id: 'R1-2', round: 1, category: 'Should fix', text: 'test the empty list', file: '', state: 'open' },
  { id: 'R1-3', round: 1, category: 'Nit', text: 'sort the imports', file: 'a.js', state: 'fixed' },
];

/** fix's post-condition: no open Must fix or Should fix finding. */
const NO_OPEN_FIX = `!findings.exists(f, f.state == "open" && f.category in ["Must fix", "Should fix"])`;

/**
 * A feature, its own work unit, whose flow is the task flow's one box with `result: answers` and
 * fix's post-condition, with `HELD_FINDINGS`. Its prompt is `prompt`, which by default names the ids
 * of `unanswered`, and its box runs in `mode`.
 */
async function fixFeature(
  prompt = 'Fix {{item_id}}{{#unanswered}} unanswered {{.}}{{/unanswered}}\n',
  mode = 'headless',
) {
  const box = `{ agents: [replay], prompt: fix.md, schema: fix.json, mode: ${mode}, result: answers }`;
  const flow = taskFlow(`${box}, after: ['${NO_OPEN_FIX}']`).replace('  task:', '  feature:');
  const base = engineBacklog({ 'feature.yaml': flow }, 'repos: {}\n', CATALOGUE, {
    'config/prompts/fix.md': prompt,
  });
  const ctx = { ...base, bl: async (/** @type {string} */ line) => `[${line}]` };
  const [id] = await createItems(ctx, [{ type: 'feature', state: { status: 'draft', run: 'idle' } }]);
  await storeWrite(ctx, { message: 'chore: findings' }, (w) => w.findings(id, () => HELD_FINDINGS));
  return { ctx, id, dir: itemDir(ctx, id).path };
}

/** A result with the answers `answers`, each `[id, answer, reason]`, as YAML flow text. */
const answersResult = (/** @type {string} */ outcome, /** @type {string[][]} */ answers) =>
  `{ outcome: ${outcome}, answers: [${answers.map(([id, answer, reason]) => `{ id: ${id}, answer: ${answer}, reason: '${reason}' }`).join(', ')}] }`;

/** The state of each finding of `findings.json` at the commit `rev`. */
const statesAt = (/** @type {any} */ ctx, /** @type {string} */ rev, /** @type {string} */ dir) =>
  JSON.parse(fileAt(ctx, rev, `${dir}/findings.json`)).map((/** @type {any} */ f) => `${f.id} ${f.state}`);

test("a result: answers box commits each answer as the finding's state and a change.md block before the box's commit, and fix's post-condition passes", async () => {
  const { ctx, id, dir } = await fixFeature();
  const answers = answersResult('success', [
    ['R1-1', 'fixed', 'the footer formats in UTC'],
    ['R1-2', 'rejected', 'the list is never empty'],
  ]);
  const result = await run(ctx, id, script('^Fix \\S+\\n$', answers));
  assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' });
  assert.equal(subjectAt(ctx), `${id}: first success`);
  assert.equal(subjectAt(ctx, 'HEAD~1'), `${id}: first answers`);
  assert.deepEqual(statesAt(ctx, 'HEAD~1', dir), ['R1-1 fixed', 'R1-2 rejected', 'R1-3 fixed']);
  // `git` trims the file's last newline.
  assert.equal(
    fileAt(ctx, 'HEAD~1', `${dir}/change.md`),
    [
      '## first: answers',
      '',
      '- R1-1 → fixed: the footer formats in UTC',
      '- R1-2 → rejected: the list is never empty',
    ].join('\n'),
  );
  assert.ok(!git(ctx.backlogDir, 'show', '--name-only', '--format=', 'HEAD').includes('findings.json'));
});

test('an answer to an id that was not open when the step started is not applied, and the note names it', async () => {
  const { ctx, id, dir } = await fixFeature();
  const answers = answersResult('success', [
    ['R1-1', 'fixed', 'UTC'],
    ['R1-2', 'fixed', 'tested'],
    ['R1-3', 'rejected', 'the imports are sorted'],
  ]);
  const { value: result, chunks } = await stderrOfAsync(() => run(ctx, id, script('^Fix', answers)));
  assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' });
  assert.deepEqual(chunks, [
    'first: the answers to R1-3 were not applied: no open finding given to the step has that id\n',
  ]);
  assert.deepEqual(statesAt(ctx, 'HEAD', dir), ['R1-1 fixed', 'R1-2 fixed', 'R1-3 fixed']);
  assert.ok(!fileAt(ctx, 'HEAD', `${dir}/change.md`).includes('R1-3'));
});

test('a success that leaves R1-2 unanswered resumes the same session once with unanswered in the prompt, and a second miss is failure that names it', async () => {
  for (const [second, want] of [
    [answersResult('success', [['R1-2', 'fixed', 'tested']]), { status: 'done', outcome: 'success' }],
    [answersResult('success', []), { status: 'superseded', outcome: 'failure' }],
  ]) {
    const { ctx, id, dir } = await fixFeature();
    const scriptPath = scriptOf([
      ['^Fix \\S+\\n$', [`result: ${answersResult('success', [['R1-1', 'fixed', 'UTC']])}`]],
      ['^Fix \\S+ unanswered R1-2\\n$', [`result: ${second}`]],
    ]);
    const env = replayEnv(scriptPath);
    const { value: result, chunks } = await stderrOfAsync(() => run(ctx, id, scriptPath, {}, env));
    assert.deepEqual(result, { ended: 'stop', ...want }, want.outcome);
    // One session record: the resume answered the second entry under the id of the session commit.
    const sessions = replaySessions(env);
    const [session] = Object.keys(sessions);
    assert.deepEqual(Object.keys(sessions), [session], want.outcome);
    assert.equal(sessions[session]?.entry, 1, want.outcome);
    assert.deepEqual(agentsAtHead(ctx, id), ['first: replay', 'first: replay'], 'one usage entry per session');
    const subjects = git(ctx.backlogDir, 'log', '--format=%s', '-4').split('\n').reverse();
    if (want.outcome === 'success') {
      assert.deepEqual(subjects, [
        `${id}: first session ${session}`,
        `${id}: first answers`,
        `${id}: first answers`,
        `${id}: first success`,
      ]);
      assert.deepEqual(statesAt(ctx, 'HEAD', dir), ['R1-1 fixed', 'R1-2 fixed', 'R1-3 fixed']);
      assert.deepEqual(chunks, []);
    } else {
      // The second result answers nothing, so its commit only keeps the step's end (F-142 Decision A3).
      assert.deepEqual(subjects, [
        `${id}: first session ${session}`,
        `${id}: first answers`,
        `${id}: first step result`,
        `${id}: first failure`,
      ]);
      assert.deepEqual(statesAt(ctx, 'HEAD', dir), ['R1-1 fixed', 'R1-2 open', 'R1-3 fixed']);
      assert.deepEqual(chunks, ['first: the session left R1-2 unanswered after one resume\n']);
    }
  }
});

test('a success that leaves R1-2 unanswered, when the box keeps no session, is failure that names R1-2, and the first answers stay', async () => {
  // An adapter that never gives the session's id, as codex does when it cannot follow its event file.
  const noIds = {
    ...STEPS.agent,
    run: (/** @type {any} */ ctx, /** @type {any} */ args) =>
      STEPS.agent.run({ ...ctx, session: async () => {} }, args),
  };
  const { ctx, id, dir } = await fixFeature();
  const answers = answersResult('success', [['R1-1', 'fixed', 'UTC']]);
  const { value: result, chunks } = await stderrOfAsync(() =>
    run(ctx, id, script('^Fix \\S+\\n$', answers), { catalogue: { ...CATALOGUE, agent: noIds } }),
  );
  assert.deepEqual(result, { ended: 'stop', status: 'superseded', outcome: 'failure' });
  assert.deepEqual(chunks, ['first: the box keeps no session to resume, so R1-2 stayed unanswered\n']);
  assert.deepEqual(statesAt(ctx, 'HEAD', dir), ['R1-1 fixed', 'R1-2 open', 'R1-3 fixed']);
});

test('a given finding that the operator deferred while the session ran is not unanswered, and the resumed prompt shows each finding as the first result left it (deferred_finding_is_not_unanswered)', async () => {
  // The prompt lists each finding with its state.
  const prompt = 'Fix{{#unanswered}} unanswered {{.}}{{/unanswered}}{{#findings}} [{{id}} {{state}}]{{/findings}}\n';
  const fixed = (/** @type {string} */ id) => answersResult('success', [[id, 'fixed', 'done']]);
  const none = answersResult('success', []);
  // Each row: the findings the operator defers while the first session runs, the first result, the
  // resumed session's entry or `null` when the step must not resume, and the step's outcome.
  const rows = /** @type {const} */ ([
    ['R1-2 deferred, R1-1 answered', ['R1-2'], fixed('R1-1'), null, 'success'],
    ['both deferred, nothing answered', ['R1-1', 'R1-2'], none, null, 'success'],
    [
      'R1-2 deferred, nothing answered',
      ['R1-2'],
      none,
      ['^Fix unanswered R1-1 \\[R1-1 open\\] \\[R1-2 deferred\\] \\[R1-3 fixed\\]\\n$', fixed('R1-1')],
      'success',
    ],
    [
      'nothing deferred, R1-1 answered',
      [],
      fixed('R1-1'),
      ['^Fix unanswered R1-2 \\[R1-1 fixed\\] \\[R1-2 open\\] \\[R1-3 fixed\\]\\n$', fixed('R1-2')],
      'success',
    ],
  ]);
  for (const [why, deferred, result, resume, outcome] of rows) {
    const { ctx, id } = await fixFeature(prompt);
    const racing = {
      ...STEPS.agent,
      run: async (/** @type {any} */ step, /** @type {any} */ args) => {
        await storeWrite(ctx, { message: 'chore: the operator defers' }, (w) =>
          w.findings(id, (all) =>
            all.map((f) => (deferred.includes(/** @type {any} */ (f.id)) ? { ...f, state: 'deferred' } : f)),
          ),
        );
        return STEPS.agent.run(step, args);
      },
    };
    const entries = [
      ['^Fix \\[', [`result: ${result}`]],
      ...(resume === null ? [] : [[resume[0], [`result: ${resume[1]}`]]]),
    ];
    const scriptPath = scriptOf(/** @type {any} */ (entries));
    const env = replayEnv(scriptPath);
    const value = await run(ctx, id, scriptPath, { catalogue: { ...CATALOGUE, agent: racing } }, env);
    assert.equal(value.outcome, outcome, `${why}: ${value.message ?? ''}`);
    const [session] = Object.values(replaySessions(env));
    // The replay session answered one entry, or two when it was resumed.
    assert.equal(session?.entry, resume === null ? 0 : 1, why);
  }
});

// ---- the result kinds triage and triage_resolution (F-142 D4, Decision A5) ----

/** The Deferred bullets of F-1 when triage starts. */
const DEFERRED_BULLETS = ['cache the list', 'split the module', 'add a dark theme'];

/**
 * Feature F-1 (its own work unit) with `DEFERRED_BULLETS` in its Deferred section, stories S-1 and
 * S-2 with an Acceptance Criteria section, task T-1, whose one section is the Task List that the
 * uTop task flow names, and story S-3, which stands
 * for the item that the triage session made with `bl new`. F-1's flow is the task flow's one box,
 * with the result kind `kind` and the post-condition that every Deferred bullet is ticked.
 * @param {'triage'|'triage_resolution'} kind
 * @param {string} [choices]  the box's choices, as YAML
 * @param {string} [kindArgs]  the box's result and section, as YAML; an override may set them
 */
async function triageFeature(
  kind,
  choices = "[drop, 'carry:Acceptance Criteria', 'create:story']",
  kindArgs = `result: ${kind}, section: Deferred, `,
) {
  const schema = kind === 'triage' ? 'triage.json' : 'triage-resolution.json';
  const box = `{ agents: [replay], prompt: triage.md, schema: ${schema}, mode: headless, ${kindArgs}choices: ${choices} }`;
  const after = kind === 'triage' ? '' : `, after: ['checkboxes["Deferred"].all(c, c.checked)']`;
  const flow = taskFlow(`${box}${after}`).replace('  task:', '  feature:');
  const base = engineBacklog({ 'feature.yaml': flow }, 'repos: {}\n', CATALOGUE, {
    'config/prompts/triage.md': 'Triage {{item_id}}\n',
    'config/items/feature.yaml': `dir: features\n${itemStatusLines('feature')}sections:\n  - { name: Deferred, initial: None. }\n`,
    'config/items/story.yaml': `dir: stories\n${itemStatusLines('story')}sections:\n  - { name: Acceptance Criteria }\n`,
  });
  const ctx = { ...base, bl: async (/** @type {string} */ line) => `[${line}]` };
  const idle = { status: 'draft', run: 'idle' };
  await createItems(ctx, [
    { type: 'feature', state: idle },
    { type: 'story', state: idle },
    { type: 'story', state: idle },
    { type: 'task', state: idle },
    { type: 'story', state: idle },
  ]);
  await storeWrite(ctx, { message: 'chore: deferred' }, (w) =>
    w.set('F-1', 'Deferred', DEFERRED_BULLETS.map((text) => `- [ ] ${text}`).join('\n')),
  );
  return ctx;
}

/** The item's index.md in the work tree. */
const documentOf = (/** @type {any} */ ctx, /** @type {string} */ id) =>
  readFileSync(join(ctx.backlogDir, itemDir(ctx, id).path, 'index.md'), 'utf8');

/** A result whose `key` holds `entries`, each `[bullet, choice, target, reason]`, as JSON text, which YAML reads as it is. */
const triageResult = (/** @type {string} */ key, /** @type {Array<Array<number|string|null>>} */ entries) =>
  JSON.stringify({
    outcome: 'success',
    [key]: entries.map(([bullet, choice, target, reason]) => ({ bullet, choice, target, reason })),
  });

test('triageResult keeps each value exactly: a quote or a line break in a reason, and the string target "null"', () => {
  for (const key of ['proposals', 'resolutions']) {
    const entries = [
      [1, 'drop', null, "can't"],
      [2, 'carry:Acceptance Criteria', 'null', 'two\nlines'],
    ];
    assert.deepEqual(parseYaml(triageResult(key, entries)), {
      outcome: 'success',
      [key]: [
        { bullet: 1, choice: 'drop', target: null, reason: "can't" },
        { bullet: 2, choice: 'carry:Acceptance Criteria', target: 'null', reason: 'two\nlines' },
      ],
    });
  }
});

test('a result: triage box commits a Triage proposals block and changes no section; a choice outside choices is failure that names it', async () => {
  const ctx = await triageFeature('triage');
  const before = documentOf(ctx, 'F-1');
  const proposals = triageResult('proposals', [
    [1, 'drop', null, 'the list is short'],
    [2, 'carry:Acceptance Criteria', 'S-2', 'S-2 splits it'],
    [3, 'create:story', 'F-1', 'a story of its own'],
  ]);
  const result = await run(ctx, 'F-1', script('^Triage F-1\\n$', proposals));
  assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' });
  assert.equal(subjectAt(ctx, 'HEAD~1'), 'F-1: first triage');
  assert.equal(documentOf(ctx, 'F-1'), before);
  // `git` trims the file's last newline.
  assert.equal(
    fileAt(ctx, 'HEAD', `${itemDir(ctx, 'F-1').path}/change.md`),
    [
      '## Triage proposals',
      '',
      '- 1: cache the list → drop: the list is short',
      '- 2: split the module → carry:Acceptance Criteria S-2: S-2 splits it',
      '- 3: add a dark theme → create:story F-1: a story of its own',
    ].join('\n'),
  );

  const refused = await triageFeature('triage');
  const defer = triageResult('proposals', [[2, 'defer', null, 'later']]);
  const { value, chunks } = await stderrOfAsync(() => run(refused, 'F-1', script('^Triage', defer)));
  assert.deepEqual(value, { ended: 'stop', status: 'superseded', outcome: 'failure' });
  assert.deepEqual(chunks, [
    "first: bullet 2 has the choice 'defer', which is not one of the box's choices: " +
      'drop, carry:Acceptance Criteria, create:story\n',
  ]);
  assert.ok(!existsSync(join(refused.backlogDir, itemDir(refused, 'F-1').path, 'change.md')));
});

test('an override of with.section that the type does not define is refused before the first commit; a defined section that the document lacks has no bullet to triage (S-2191, R1-2)', async () => {
  const at = 'config/flows/feature.yaml: /flows/feature/steps/first: override: the override of with.section';
  for (const [kind, key] of [
    ['triage', 'proposals'],
    ['triage_resolution', 'resolutions'],
  ]) {
    const none = script('^Triage F-1\\n$', triageResult(key, []));
    const refused = await triageFeature(/** @type {'triage'|'triage_resolution'} */ (kind));
    const head = git(refused.backlogDir, 'rev-parse', 'HEAD');
    const error = await run(refused, 'F-1', none, { overrides: [{ sets: 'section', value: 'Missing' }] });
    assert.ok(error instanceof ConfigurationFaults, kind);
    assert.equal(
      error.message,
      `${at}: with.section names the section 'Missing', which the type 'feature' does not define`,
    );
    assert.equal(git(refused.backlogDir, 'rev-parse', 'HEAD'), head, `${kind}: no commit`);
    // Deferred is a section of the type: the override is taken, and a document without it has no bullet.
    const ctx = await triageFeature(/** @type {'triage'|'triage_resolution'} */ (kind));
    editDocument(ctx, 'F-1', (text) => text.replace(/^## Deferred\n(?:(?!## ).*\n)*/m, ''));
    const result = await run(ctx, 'F-1', none, { overrides: [{ sets: 'section', value: 'Deferred' }] });
    assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' }, kind);
  }
});

test('an override that sets result: triage or triage_resolution on a box with no section is refused before the first commit; a section that another override sets is taken (S-2191, R2-1)', async () => {
  const at = 'config/flows/feature.yaml: /flows/feature/steps/first: override: the override of with.result';
  for (const [kind, key] of [
    ['triage', 'proposals'],
    ['triage_resolution', 'resolutions'],
  ]) {
    const typed = /** @type {'triage'|'triage_resolution'} */ (kind);
    // The configured box has neither result nor section; its schema and choices fit the kind.
    const bare = () => triageFeature(typed, undefined, '');
    const result = { sets: 'result', value: kind };
    for (const entries of [[], [[1, 'drop', null, 'the list is short']]]) {
      const refused = await bare();
      const head = git(refused.backlogDir, 'rev-parse', 'HEAD');
      const script_ = script('^Triage F-1\\n$', triageResult(key, entries));
      const error = await run(refused, 'F-1', script_, { overrides: [result] });
      assert.ok(error instanceof ConfigurationFaults, `${kind}, ${entries.length} entries`);
      assert.equal(error.message, `${at}: result: ${kind} needs section, the section of the bullets it triages`);
      assert.equal(git(refused.backlogDir, 'rev-parse', 'HEAD'), head, `${kind}, ${entries.length} entries: no commit`);
    }
    // Another override sets a defined section, here absent from the document: the box runs the kind.
    const ctx = await bare();
    editDocument(ctx, 'F-1', (text) => text.replace(/^## Deferred\n(?:(?!## ).*\n)*/m, ''));
    const none = script('^Triage F-1\\n$', triageResult(key, []));
    const ran = await run(ctx, 'F-1', none, { overrides: [result, { sets: 'section', value: 'Deferred' }] });
    assert.deepEqual(ran, { ended: 'stop', status: 'done', outcome: 'success' }, kind);
    // An override of an undefined section is refused as well, whatever sets the kind.
    const missing = await bare();
    const head = git(missing.backlogDir, 'rev-parse', 'HEAD');
    const error = await run(missing, 'F-1', none, { overrides: [result, { sets: 'section', value: 'Missing' }] });
    assert.ok(error instanceof ConfigurationFaults, `${kind}: Missing`);
    assert.equal(git(missing.backlogDir, 'rev-parse', 'HEAD'), head, `${kind}, Missing: no commit`);
  }
});

test('a result: triage_resolution box applies drop, carry and create in one commit, ticks every bullet, and passes its post-condition', async () => {
  const ctx = await triageFeature('triage_resolution');
  const resolutions = triageResult('resolutions', [
    [1, 'drop', null, 'the list is short'],
    [2, 'carry:Acceptance Criteria', 'S-2', 'S-2 splits it'],
    [3, 'create:story', 'S-3', 'a story of its own'],
  ]);
  const created = documentOf(ctx, 'S-3');
  const result = await run(ctx, 'F-1', script('^Triage F-1\\n$', resolutions));
  assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' });
  assert.equal(subjectAt(ctx, 'HEAD~1'), 'F-1: first triage_resolution');
  const changed = git(ctx.backlogDir, 'show', '--name-only', '--format=', 'HEAD~1').split('\n').sort();
  assert.deepEqual(
    changed,
    [
      `${itemDir(ctx, 'F-1').path}/change.md`,
      `${itemDir(ctx, 'F-1').path}/index.md`,
      // The commit of the result keeps the step result as applied (F-142 Decision A3).
      `${itemDir(ctx, 'F-1').path}/state.json`,
      `${itemDir(ctx, 'S-2').path}/index.md`,
    ].sort(),
  );
  assert.match(
    documentOf(ctx, 'F-1'),
    new RegExp(
      [
        '- \\[x\\] ~~cache the list~~ dropped: the list is short',
        '- \\[x\\] split the module → carried to S-2',
        '- \\[x\\] add a dark theme → S-3\n$',
      ].join('\n'),
    ),
  );
  assert.match(documentOf(ctx, 'S-2'), /## Acceptance Criteria\n\n- \[ \] split the module\n(\n## |$)/);
  // The session made S-3: the result changes nothing in it, and creates no other story.
  assert.equal(documentOf(ctx, 'S-3'), created);
  assert.equal(itemDir(ctx, 'S-4'), null);
  assert.equal(
    fileAt(ctx, 'HEAD', `${itemDir(ctx, 'F-1').path}/change.md`),
    [
      '## Triage',
      '',
      '- 1: cache the list → dropped: the list is short',
      '- 2: split the module → carried to S-2: S-2 splits it',
      '- 3: add a dark theme → S-3: a story of its own',
    ].join('\n'),
  );
});

test('two create:story resolutions may name one story, also a closed one that the triage did not create', async () => {
  const ctx = await triageFeature('triage_resolution');
  await storeWrite(ctx, { message: 'chore: S-1 is done' }, (w) => w.state('S-1', { status: 'done', run: 'idle' }));
  const resolutions = triageResult('resolutions', [
    [1, 'drop', null, 'short'],
    [2, 'create:story', 'S-1', 'S-1 covers it'],
    [3, 'create:story', 'S-1', 'S-1 covers it too'],
  ]);
  const result = await run(ctx, 'F-1', script('^Triage', resolutions));
  assert.equal(result.outcome, 'success');
  assert.match(documentOf(ctx, 'F-1'), /- \[x\] split the module → S-1\n- \[x\] add a dark theme → S-1\n$/);
});

test('text that bl writes into a bullet becomes one line: a wrapped bullet, and a reason with line breaks (multi_line_result_text_makes_one_bullet_and_one_title)', async () => {
  // Each Deferred bullet wraps over two lines.
  const wrapped = ['cache the list\n  between requests', 'split the\n  module', 'add a dark theme\n  for the night'];
  const injected = 'short\n\n## Notes\n\n- [ ] injected';
  const ctx = await triageFeature('triage_resolution');
  await storeWrite(ctx, { message: 'chore: wrapped' }, (w) =>
    w.set('F-1', 'Deferred', wrapped.map((text) => `- [ ] ${text}`).join('\n')),
  );
  const resolutions = [
    { bullet: 1, choice: 'drop', target: null, reason: injected },
    { bullet: 2, choice: 'carry:Acceptance Criteria', target: 'S-2', reason: 'S-2\nsplits it' },
    { bullet: 3, choice: 'create:story', target: 'S-3', reason: 'its\nown' },
  ];
  const result = JSON.stringify({ outcome: 'success', resolutions });
  const value = await run(ctx, 'F-1', script('^Triage', result));
  assert.deepEqual(value, { ended: 'stop', status: 'done', outcome: 'success' });
  // Three checkboxes, all ticked, each on one line; no injected box or heading.
  assert.match(
    documentOf(ctx, 'F-1'),
    new RegExp(
      [
        '## Deferred\n',
        '- \\[x\\] ~~cache the list between requests~~ dropped: short ## Notes - \\[ \\] injected',
        '- \\[x\\] split the module → carried to S-2',
        '- \\[x\\] add a dark theme for the night → S-3\n$',
      ].join('\n'),
    ),
  );
  assert.match(documentOf(ctx, 'S-2'), /## Acceptance Criteria\n\n- \[ \] split the module\n(\n## |$)/);
  assert.equal(
    fileAt(ctx, 'HEAD', `${itemDir(ctx, 'F-1').path}/change.md`),
    [
      '## Triage',
      '',
      '- 1: cache the list between requests → dropped: short ## Notes - [ ] injected',
      '- 2: split the module → carried to S-2: S-2 splits it',
      '- 3: add a dark theme for the night → S-3: its own',
    ].join('\n'),
  );
});

test('a carry to a type that lacks the section or with no target, a create with no target, an unknown one or one of another type, or a choice bl does not know, changes nothing and is failure with the error', async () => {
  for (const [entry, error] of /** @type {const} */ ([
    [
      [3, 'carry:Acceptance Criteria', 'T-1', 'T-1 holds it'],
      'first: unknown section "Acceptance Criteria": the type\'s sections are Task List\n',
    ],
    [
      [3, 'carry:Acceptance Criteria', null, 'somewhere'],
      "first: bullet 3 has the choice 'carry:Acceptance Criteria' and no target\n",
    ],
    [[3, 'create:story', null, 'its own'], "first: bullet 3 has the choice 'create:story' and no target\n"],
    // A choice of the box that bl does not know gets its own message, with a target or without one.
    [[3, 'defer', null, 'later'], "first: bullet 3 has the choice 'defer', which bl does not know\n"],
    [[3, 'defer', 'S-2', 'later'], "first: bullet 3 has the choice 'defer', which bl does not know\n"],
    [[3, 'create:story', 'S-9', 'its own'], 'first: there is no item S-9 in the backlog\n'],
    [
      [3, 'create:story', 'T-1', 'its own'],
      "first: bullet 3 has the choice 'create:story', but its target T-1 is a task\n",
    ],
  ])) {
    const ctx = await triageFeature('triage_resolution', "[drop, 'carry:Acceptance Criteria', 'create:story', defer]");
    const before = documentOf(ctx, 'F-1');
    const carried = documentOf(ctx, 'S-2');
    const head = git(ctx.backlogDir, 'rev-parse', 'HEAD');
    // A valid carry to S-2 comes before the bad entry.
    const resolutions = triageResult('resolutions', [
      [1, 'drop', null, 'short'],
      [2, 'carry:Acceptance Criteria', 'S-2', 'S-2 splits it'],
      entry,
    ]);
    const { value, chunks } = await stderrOfAsync(() => run(ctx, 'F-1', script('^Triage', resolutions)));
    assert.deepEqual(value, { ended: 'stop', status: 'superseded', outcome: 'failure' }, error);
    assert.deepEqual(chunks, [error]);
    assert.equal(documentOf(ctx, 'F-1'), before, error);
    // S-2 holds no carry, committed or not.
    assert.equal(documentOf(ctx, 'S-2'), carried, error);
    assert.equal(git(ctx.backlogDir, 'status', '--porcelain', '--', itemDir(ctx, 'S-2').path), '', error);
    // No commit of the result came after the bullets were set.
    const subjects = git(ctx.backlogDir, 'log', '--format=%s', `${head}..HEAD`).split('\n');
    assert.ok(!subjects.includes('F-1: first triage_resolution'), error);
    assert.equal(subjects[0], 'F-1: first failure', error);
  }
});

test('a triage_resolution whose bullet the section changed while the session ran changes nothing and is failure that names it', async () => {
  for (const [edit, error] of /** @type {const} */ ([
    [
      (/** @type {any} */ w) => w.check('F-1', 'Deferred', 2),
      'first: checkbox 2 in section "Deferred" is no longer the open "split the module": the section changed\n',
    ],
    [
      (/** @type {any} */ w) =>
        w.set('F-1', 'Deferred', ['- [ ] a new one', ...DEFERRED_BULLETS.map((text) => `- [ ] ${text}`)].join('\n')),
      'first: checkbox 1 in section "Deferred" is no longer the open "cache the list": the section changed\n',
    ],
  ])) {
    const ctx = await triageFeature('triage_resolution');
    // The operator edits the section after the box read the record, before its result commits.
    const racing = {
      ...STEPS.agent,
      run: async (/** @type {any} */ step, /** @type {any} */ args) => {
        await storeWrite(ctx, { message: 'chore: the operator edits Deferred' }, edit);
        return STEPS.agent.run(step, args);
      },
    };
    const resolutions = triageResult('resolutions', [
      [1, 'drop', null, 'short'],
      [2, 'carry:Acceptance Criteria', 'S-2', 'S-2 splits it'],
      [3, 'create:story', 'S-3', 'its own'],
    ]);
    const before = documentOf(ctx, 'S-2');
    const { value, chunks } = await stderrOfAsync(() =>
      run(ctx, 'F-1', script('^Triage', resolutions), { catalogue: { ...CATALOGUE, agent: racing } }),
    );
    assert.deepEqual(value, { ended: 'stop', status: 'superseded', outcome: 'failure' }, error);
    assert.deepEqual(chunks, [error]);
    assert.equal(documentOf(ctx, 'S-2'), before, error);
    assert.ok(!documentOf(ctx, 'F-1').includes('dropped'), error);
  }
});

test('a box that crashed after its result commit is resumed with the kept step result: no session, nothing applied twice (review_result_retry_is_idempotent)', async () => {
  /** An agent step that crashes after the step returns, before the box's own commit. */
  const crashing = {
    ...STEPS.agent,
    run: async (/** @type {any} */ step, /** @type {any} */ args) => {
      await STEPS.agent.run(step, args);
      throw new Error('the box commit failed');
    },
  };
  const all = [
    [1, 'drop', null, 'short'],
    [2, 'carry:Acceptance Criteria', 'S-2', 'S-2 splits it'],
    [3, 'create:story', 'S-3', 'its own'],
  ];
  const kinds = /** @type {const} */ ([
    [
      'findings',
      async () => {
        const flow = taskFlow(FINDINGS_BOX).replace('  task:', '  feature:');
        const base = engineBacklog({ 'feature.yaml': flow }, 'repos: {}\n', CATALOGUE, {
          'config/prompts/work.md': 'Work {{item_id}}\n',
        });
        const ctx = { ...base, bl: async (/** @type {string} */ line) => `[${line}]` };
        const [id] = await createItems(ctx, [{ type: 'feature', state: ROUND_2 }]);
        return { ctx, id, scriptPath: script('Work', TWO_FINDINGS) };
      },
    ],
    [
      'answers',
      async () => {
        const { ctx, id } = await fixFeature();
        const answers = answersResult('success', [
          ['R1-1', 'fixed', 'UTC'],
          ['R1-2', 'rejected', 'never empty'],
        ]);
        return { ctx, id, scriptPath: script('^Fix', answers) };
      },
    ],
    [
      'triage',
      async () => ({
        ctx: await triageFeature('triage'),
        id: 'F-1',
        scriptPath: script('^Triage', triageResult('proposals', all)),
      }),
    ],
    [
      'triage_resolution',
      async () => ({
        ctx: await triageFeature('triage_resolution'),
        id: 'F-1',
        scriptPath: script('^Triage', triageResult('resolutions', all)),
      }),
    ],
  ]);
  for (const [kind, setUp] of kinds) {
    const { ctx, id, scriptPath } = await setUp();
    const crash = await run(ctx, id, scriptPath, { catalogue: { ...CATALOGUE, agent: crashing } });
    assert.equal(crash.name, 'FlowCrash', kind);
    assert.equal(subjectAt(ctx), `${id}: first ${kind}`, kind);
    assert.deepEqual(stateAt(ctx, id).applied, { box: 'first', outcome: 'success' }, kind);
    const crashed = git(ctx.backlogDir, 'rev-parse', 'HEAD');

    // The resume's script matches no prompt, so a session that ran would give no valid result.
    const result = await run(ctx, id, scriptOf([['^no prompt matches this$', [SUCCESS]]]), RESUME);
    assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' }, kind);
    assert.equal(subjectAt(ctx, 'HEAD~1'), `${id}: resumed at first`, kind);
    assert.deepEqual(stateAt(ctx, id, 'HEAD~1').applied, { box: 'first', outcome: 'success' }, kind);
    // Only the run state and the logs changed after the result commit; the box's commit drops applied.
    const changed = git(
      ctx.backlogDir,
      'diff',
      '--name-only',
      crashed,
      'HEAD',
      '--',
      '.',
      ':(exclude)*/state.json',
      ':(exclude)*/log.jsonl',
    );
    assert.equal(changed, '', kind);
    const { status, run: runState, applied } = stateAt(ctx, id);
    assert.deepEqual({ status, run: runState, applied }, { status: 'done', run: 'idle', applied: undefined }, kind);
  }
});

test('the kept step result of a box gives its failure and its note again', async () => {
  const { ctx, id } = await fixFeature();
  // A crash after the result commit: R1-9 is no open finding, so the step's note names it.
  const crashing = {
    ...STEPS.agent,
    run: async (/** @type {any} */ step, /** @type {any} */ args) => {
      await STEPS.agent.run(step, args);
      throw new Error('the box commit failed');
    },
  };
  const answers = answersResult('failure', [
    ['R1-1', 'fixed', 'UTC'],
    ['R1-9', 'fixed', 'gone'],
  ]);
  await run(ctx, id, script('^Fix', answers), { catalogue: { ...CATALOGUE, agent: crashing } });
  const note = 'the answers to R1-9 were not applied: no open finding given to the step has that id';
  assert.deepEqual(stateAt(ctx, id).applied, { box: 'first', outcome: 'failure', note });
  const none = scriptOf([['^no prompt matches this$', [SUCCESS]]]);
  const { value, chunks } = await stderrOfAsync(() => run(ctx, id, none, RESUME));
  assert.deepEqual(value, { ended: 'stop', status: 'superseded', outcome: 'failure' });
  assert.deepEqual(chunks, [`first: ${note}\n`]);
});

/** An agent step that crashes after the step returns, before the box's own commit. */
const CRASHING = {
  ...STEPS.agent,
  run: async (/** @type {any} */ step, /** @type {any} */ args) => {
    await STEPS.agent.run(step, args);
    throw new Error('the box commit failed');
  },
};

test('a resume that would stop before the step keeps the applied result: the step needs no capacity and no terminal (applied_result_survives_a_resume_that_stops_before_the_step)', async () => {
  // Each row: why the step could not start, and what the resume runs with.
  const rows = [
    ['no capacity: replay is not on the PATH', {}, NO_REPLAY],
    [
      'an interactive step with no terminal',
      { catalogue: { ...CATALOGUE, agent: { ...STEPS.agent, interactive: () => true } }, tty: '/nonexistent/tty' },
      {},
    ],
  ];
  for (const [why, extra, env] of rows) {
    const flow = taskFlow(FINDINGS_BOX).replace('  task:', '  feature:');
    const base = engineBacklog({ 'feature.yaml': flow }, 'repos: {}\n', CATALOGUE, {
      'config/prompts/work.md': 'Work {{item_id}}\n',
    });
    const ctx = { ...base, bl: async (/** @type {string} */ line) => `[${line}]` };
    const [id] = await createItems(ctx, [{ type: 'feature', state: ROUND_2 }]);
    const crash = await run(ctx, id, script('Work', TWO_FINDINGS), { catalogue: { ...CATALOGUE, agent: CRASHING } });
    assert.equal(crash.name, 'FlowCrash', why);
    const crashed = git(ctx.backlogDir, 'rev-parse', 'HEAD');

    const result = await run(ctx, id, script('Work', TWO_FINDINGS), { ...RESUME, ...extra }, env);
    assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' }, why);
    // No finding and no change.md block were added again.
    const changed = git(
      ctx.backlogDir,
      'diff',
      '--name-only',
      crashed,
      'HEAD',
      '--',
      '.',
      ':(exclude)*/state.json',
      ':(exclude)*/log.jsonl',
    );
    assert.equal(changed, '', why);
    assert.deepEqual(stateAt(ctx, id).applied, undefined, why);
  }
});

test('every end of a step after a result commit is kept, and a crash in the resume keeps failure: a retry applies nothing again and gives that end (step_end_after_a_result_commit_is_kept)', async () => {
  const first = ['^Fix \\S+\\n$', [`result: ${answersResult('success', [['R1-1', 'fixed', 'UTC']])}`]];
  /** The entry of the resumed session's prompt, which names the unanswered R1-2, with `turns`. */
  const resumed = (/** @type {string[]} */ turns) => ['^Fix \\S+ unanswered R1-2\\n$', turns];
  /** The agent step with `wrap` over its step context. */
  const over = (/** @type {(step: any) => any} */ wrap) => ({
    ...CRASHING,
    run: (/** @type {any} */ step, /** @type {any} */ args) => CRASHING.run(wrap(step), args),
  });
  let stages = 0;
  // Each row: the end, the replay script, the agent step of the first run, and the note it keeps.
  const rows = [
    [
      'the box keeps no session',
      scriptOf([first]),
      over((step) => ({ ...step, session: async () => {} })),
      'the box keeps no session to resume, so R1-2 stayed unanswered',
    ],
    [
      'the resumed session gives no valid result',
      scriptOf([first, resumed(['exit: 3'])]),
      CRASHING,
      'the resumed session gave no valid result: replay exited 3',
    ],
    [
      'the second result writes nothing',
      scriptOf([first, resumed([`result: ${answersResult('success', [])}`])]),
      CRASHING,
      'the session left R1-2 unanswered after one resume',
    ],
    [
      'the second apply throws',
      scriptOf([
        first,
        resumed([
          `result: ${answersResult('success', [
            ['R1-2', 'fixed', 'tested'],
            ['R1-2', 'rejected', 'twice'],
          ])}`,
        ]),
      ]),
      CRASHING,
      'the result answers R1-2 more than once: one answer per id',
    ],
    [
      'the process crashes in the resumed session',
      scriptOf([first, resumed([`result: ${answersResult('success', [['R1-2', 'fixed', 'tested']])}`])]),
      // The second session's usage entry is staged after the session ends: the crash comes there.
      over((step) => ({
        ...step,
        stage: (/** @type {any} */ fn) => {
          stages += 1;
          if (stages === 2) throw new Error('the process died');
          step.stage(fn);
        },
      })),
      'the session left R1-2 unanswered, and its resume did not end',
    ],
  ];
  for (const [why, scriptPath, agent, note] of rows) {
    stages = 0;
    const { ctx, id, dir } = await fixFeature();
    const crash = await run(ctx, id, scriptPath, { catalogue: { ...CATALOGUE, agent } });
    assert.equal(crash.name, 'FlowCrash', why);
    assert.deepEqual(stateAt(ctx, id).applied, { box: 'first', outcome: 'failure', note }, why);
    assert.deepEqual(statesAt(ctx, 'HEAD', dir), ['R1-1 fixed', 'R1-2 open', 'R1-3 fixed'], why);
    const crashed = git(ctx.backlogDir, 'rev-parse', 'HEAD');

    // A session that ran in the retry would answer both findings again.
    const again = answersResult('success', [
      ['R1-1', 'rejected', 'again'],
      ['R1-2', 'fixed', 'again'],
    ]);
    const { value, chunks } = await stderrOfAsync(() => run(ctx, id, script('^Fix', again), RESUME));
    assert.deepEqual(value, { ended: 'stop', status: 'superseded', outcome: 'failure' }, why);
    assert.deepEqual(chunks, [`first: ${note}\n`], why);
    const changed = git(
      ctx.backlogDir,
      'diff',
      '--name-only',
      crashed,
      'HEAD',
      '--',
      '.',
      ':(exclude)*/state.json',
      ':(exclude)*/log.jsonl',
    );
    assert.equal(changed, '', why);
  }
});

// ---- capacity, has_capacity() and the next entry (F-141 D7, D-120) ----

/**
 * The uTop profiles, and `replay-b` and `replay-c`: replay profiles whose `env` puts
 * `node_modules/.bin` on their `PATH`, so they run when the test's `PATH` has no replay.
 */
const PROFILES = {
  'config/agents.yaml': [
    utopText('config/agents.yaml'),
    ...['replay-b', 'replay-c'].map(
      (name) => `${name}: { adapter: replay, env: { PATH: '${REPLAY_BIN}${delimiter}${process.env.PATH}' } }`,
    ),
    '',
  ].join('\n'),
};

/** The test's `PATH` without replay (D-479). */
const NO_REPLAY = noReplayPath();

/**
 * The state of a task that a resume starts at `first`: an entry there is refused while its step gate
 * fails (D-48), so the tests of a gated agent box resume at it.
 */
const NEXT_FIRST = { state: { status: 'draft', run: 'idle', next: 'first' } };

/** A task whose first box runs the agents `list` in `mode` (headless by default), with `PROFILES`. */
const listTask = (/** @type {string} */ list, { mode = 'headless', ...options } = {}) =>
  task(`{ agents: [${list}], prompt: work.md, schema: implement.json, mode: ${mode} }`, {
    files: PROFILES,
    ...options,
  });

/** The profile of each usage entry in HEAD. */
const agentsAtHead = (/** @type {any} */ ctx, /** @type {string} */ id) =>
  usageAtHead(ctx, id).map((entry) => `${entry.step}: ${entry.agent}`);

const SUCCESS = 'result: { outcome: success, summary: done }';

/** A turn that appends `<text>` to the file `log`, so a test sees which sessions ran. */
const logTurn = (/** @type {string} */ log, /** @type {string} */ text) => `run: [sh, -c, 'echo ${text} >> ${log}']`;

test('without replay on the PATH, has_capacity() is false for [replay], and a box with [replay, replay-b] runs replay-b', async () => {
  const alone = await listTask('replay', NEXT_FIRST);
  const work = script('Work', '{ outcome: success, summary: done }');
  const gated = await run(alone.ctx, alone.id, work, RESUME, NO_REPLAY);
  assert.deepEqual(gated, { ended: 'gated before: first', status: 'draft' });

  const { ctx, id } = await listTask('replay, replay-b');
  const result = await run(ctx, id, script('Work', '{ outcome: success, summary: done }'), {}, NO_REPLAY);
  assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' });
  assert.deepEqual(agentsAtHead(ctx, id), ['first: replay-b']);
});

test("a step gate has_capacity() over a script whose capacity is available: false ends at 'gated before: <box>'", async () => {
  const { ctx, id } = await listTask('replay, replay-b', NEXT_FIRST);
  const none = scriptOf([['Work', [SUCCESS]]], ['capacity: { available: false, message: busy }']);
  assert.deepEqual(await run(ctx, id, none, RESUME), { ended: 'gated before: first', status: 'draft' });
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%s'), `${id}: first gated before`);
  assert.deepEqual(usageAtHead(ctx, id), [], 'no session ran');
});

test("a process suspended at a failing has_capacity() step gate wakes at the box's earliest capacity reset (F-152 D3)", async () => {
  const { ctx, id } = await listTask('replay, replay-b', NEXT_FIRST);
  /** The replay script, whose profiles have no capacity, until the reset `resets_at` when it is given. */
  const noCapacity = (/** @type {string} */ resets_at = 'null') =>
    scriptOf([['Work', [SUCCESS]]], [`capacity: { available: false, resets_at: ${resets_at} }`]);
  const none = noCapacity();
  /** @type {any[]} */
  const wakes = [];
  const wake = async (/** @type {any} */ c, /** @type {any} */ suspend) => {
    // The reset is set at the suspend: the run up to it can take longer than any fixed margin, and
    // a reset before the start of the wait adds no wake.
    copyFileSync(noCapacity(`'${new Date(Date.now() + 1000).toISOString()}'`), none);
    wakes.push({ agents: suspend.agents, source: await waitForWake(c, suspend) });
    throw new Error('one wake is enough');
  };
  const { value, chunks } = await stderrOfAsync(async () => run(ctx, id, none, { ...RESUME, wake }));
  assert.equal(/** @type {Error} */ (value).message, 'one wake is enough');
  assert.deepEqual(wakes, [{ agents: ['replay', 'replay-b'], source: 'capacity' }]);
  assert.deepEqual(chunks, [`${id}: suspended at gated before: first: has_capacity()\n`]);
});

test('a session with no result and an unchanged worktree makes the step run the next entry, whose outcome the box takes', async () => {
  const { ctx, id } = await listTask('replay, replay-b');
  const result = await run(
    ctx,
    id,
    scriptOf([
      ['Work', ['exit: 3']],
      ['Work', [SUCCESS]],
    ]),
  );
  assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' });
  assert.deepEqual(agentsAtHead(ctx, id), ['first: replay', 'first: replay-b'], 'one usage entry per session');
});

test('a session with no result that commits in a repo context is a crash that names the profile and its error', async () => {
  const log = join(mkTempDir('bl-agent-log-'), 'log');
  const backlogYaml = "repos: { a: {} }\nplugin_registry: { stages: { repo.pre-agent: 'true' } }\n";
  const { ctx, id } = await listTask('replay, replay-b', { backlogYaml });
  const repos = [tempRepo('a')];
  const wip = 'run: [git, commit, -q, --allow-empty, -m, wip]';
  const scriptPath = scriptOf([
    ['Work', [wip, 'exit: 3']],
    ['Work', [logTurn(log, 'second'), SUCCESS]],
  ]);
  const crash = await run(ctx, id, scriptPath, { repoContexts: () => repos });
  assert.equal(crash.name, 'FlowCrash');
  assert.equal(crash.message, 'first: the worktree changed after replay gave no valid result: replay: replay exited 3');
  assert.ok(!existsSync(log), 'no second session ran');
});

// F-143 Decision A4: the snapshot that the D-120 rule and worktree_unchanged() compare with
// follows repo.pre-agent.
test('an untracked file that repo.pre-agent writes is not a change of the session', async () => {
  const backlogYaml = "repos: { a: {} }\nplugin_registry: { stages: { repo.pre-agent: 'echo x > pre-agent.txt' } }\n";
  // A session with no result moves on to the next entry, which gives one.
  const log = join(mkTempDir('bl-agent-log-'), 'log');
  const tried = await listTask('replay, replay-b', { backlogYaml });
  const repos = [tempRepo('a')];
  const scriptPath = scriptOf([
    ['Work', ['exit: 3']],
    ['Work', [logTurn(log, 'second'), SUCCESS]],
  ]);
  const result = await run(tried.ctx, tried.id, scriptPath, { repoContexts: () => repos });
  assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' });
  assert.equal(readFileSync(log, 'utf8'), 'second\n');
  assert.equal(readFileSync(join(repos[0].worktree_path, 'pre-agent.txt'), 'utf8'), 'x\n');
  // worktree_unchanged() as a post-condition passes.
  const { ctx, id } = await task(`${HEADLESS}, after: ['worktree_unchanged()']`, { backlogYaml });
  const fresh = [tempRepo('a')];
  const passed = await run(ctx, id, script('Work', '{ outcome: success, summary: done }'), {
    repoContexts: () => fresh,
  });
  assert.deepEqual(passed, { ended: 'stop', status: 'done', outcome: 'success' });
});

test('with no entry left, the crash names each profile tried and its error, the entries with no capacity too', async () => {
  const { ctx, id } = await listTask('replay, replay-b, replay-c');
  const crash = await run(
    ctx,
    id,
    scriptOf([
      ['Work', ['exit: 3']],
      ['Work', ['exit: 4']],
    ]),
    {},
    NO_REPLAY,
  );
  assert.equal(crash.name, 'FlowCrash');
  assert.equal(
    crash.message,
    'first: no entry of agents gave a valid result: replay: no capacity: replay is not on the PATH; ' +
      'replay-b: replay exited 3; replay-c: replay exited 4',
  );
});

test('a failure result never runs the next entry', async () => {
  const log = join(mkTempDir('bl-agent-log-'), 'log');
  const { ctx, id } = await listTask('replay, replay-b');
  const scriptPath = scriptOf([
    ['Work', ['result: { outcome: failure, summary: blocked }']],
    ['Work', [logTurn(log, 'second'), SUCCESS]],
  ]);
  assert.deepEqual(await run(ctx, id, scriptPath), { ended: 'stop', status: 'superseded', outcome: 'failure' });
  assert.deepEqual(agentsAtHead(ctx, id), ['first: replay']);
  assert.ok(!existsSync(log), 'no second session ran');
});

/**
 * The overrides of one `--agent` option that sets `agents` to `profiles`, in the defined steps
 * `steps`, or in every agent box.
 * @param {unknown} profiles
 * @param {string[]} [steps]
 */
const agentOverride = (profiles, steps) => [
  { sets: 'agents', value: profiles, ...(steps === undefined ? {} : { steps }) },
];

test('an override whose with fails the step schema, or names a profile with a fault, is refused before the first commit', async () => {
  const agentsYaml = `${PROFILES['config/agents.yaml']}replay-x: { adapter: replay, model: x }\n`;
  const { ctx, id } = await listTask('replay', { files: { 'config/agents.yaml': agentsYaml } });
  const head = git(ctx.backlogDir, 'rev-parse', 'HEAD');
  const scriptPath = script('Work', '{ outcome: success, summary: done }');
  // The fault names the box and the key that the option sets.
  const at = 'config/flows/task.yaml: /flows/task/steps/first: override: the override of with.agents';
  /** Each row: the override's value, and the message of the configuration error. */
  const rows = [
    [['nobody'], `${at}: the profile 'nobody' is not in config/agents.yaml`],
    [
      ['replay', 'replay-x'],
      `${at}: the profile 'replay-x': the replay adapter takes no model, and this profile gives 'x'`,
    ],
    [[], `${at}: with/agents: minItems: must NOT have fewer than 1 items`],
    ['replay', `${at}: with/agents: type: must be array`],
  ];
  for (const [profiles, message] of rows) {
    const error = await run(ctx, id, scriptPath, { overrides: agentOverride(profiles) });
    assert.ok(error instanceof ConfigurationFaults, JSON.stringify(profiles));
    assert.equal(error.message, message);
  }
  assert.equal(git(ctx.backlogDir, 'rev-parse', 'HEAD'), head, 'no commit');
  // A profile that the box check takes runs.
  assert.equal((await run(ctx, id, scriptPath, { overrides: agentOverride(['replay']) })).outcome, 'success');
});

/** uTop's defined steps with no post-conditions on `fix`, whose findings a task does not have. */
function plainFix() {
  const after = [
    '    after:',
    `      - '!findings.exists(f, f.state == "open" && f.category in ["Must fix", "Should fix"])'`,
    "      - 'worktree_clean()'",
    '',
  ].join('\n');
  const text = UTOP['defined-steps.yaml'];
  const at = text.indexOf(after, text.indexOf('\n  fix:\n'));
  assert.ok(at > 0, 'the uTop text the test edits');
  return text.slice(0, at) + text.slice(at + after.length);
}

/**
 * A task flow whose `run` entry runs uTop's defined step `fix` (its list `[replay, claude, codex]`),
 * then the inline agent box `second` with the list `[replay, replay-c]`.
 */
const FIX_THEN_SECOND = [
  'flows:',
  '  task:',
  '    entries:',
  '      run: { from: [draft], start: fix }',
  '    steps:',
  '      fix: { success: { next: second }, failure: stop }',
  `      second: { use: agent, with: ${HEADLESS.replace('[replay]', '[replay, replay-c]')}, success: { status: done, next: stop }, failure: stop }`,
  '',
].join('\n');

test('an override with steps: [fix] runs each fix box with its list, which has_capacity() sees; other agent boxes keep their own', async () => {
  const flows = { 'task.yaml': FIX_THEN_SECOND, 'defined-steps.yaml': plainFix() };
  const files = {
    ...PROFILES,
    'config/prompts/fix.md': 'Fix {{item_id}}\n',
    // The schema of result: answers, which an override's start check reads (S-2191, R2-1).
    'config/schemas/fix.json': fixtureText('schemas/fix.json'),
  };
  const both = () =>
    scriptOf([
      ['^Fix', ['result: { outcome: success, answers: [] }']],
      ['^Work', [SUCCESS]],
    ]);
  // Without replay on the PATH, replay has no capacity; replay-b and replay-c carry their own PATH.
  for (const [overrides, want] of [
    [agentOverride(['replay-b'], ['fix']), ['fix: replay-b', 'second: replay-c']],
    [agentOverride(['replay-b']), ['fix: replay-b', 'second: replay-b']],
  ]) {
    const { ctx, id } = await task(undefined, { files, flows });
    const result = await run(ctx, id, both(), { overrides }, NO_REPLAY);
    assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' }, JSON.stringify(overrides));
    // Each box has its own commit; usage.jsonl at HEAD holds both entries.
    assert.deepEqual(agentsAtHead(ctx, id), want, JSON.stringify(overrides));
  }
  // The step gate's has_capacity() reads the override's list: [replay] has no capacity, so the box
  // is gated, and the suspended process waits on that list. An entry there is refused (D-48), so a
  // resume starts at the box.
  const { ctx, id } = await task(undefined, { files, flows, state: { status: 'draft', run: 'idle', next: 'fix' } });
  /** @type {unknown[]} */
  const waited = [];
  const wake = async (/** @type {any} */ _c, /** @type {any} */ suspend) => {
    waited.push(suspend.agents);
    throw new Error('one wake is enough');
  };
  const overrides = agentOverride(['replay'], ['fix']);
  const { value } = await stderrOfAsync(async () => run(ctx, id, both(), { ...RESUME, overrides, wake }, NO_REPLAY));
  assert.equal(/** @type {Error} */ (value).message, 'one wake is enough');
  assert.equal(subjectAt(ctx), `${id}: fix gated before`);
  assert.deepEqual(waited, [['replay']]);
  // A resume that finds the box still held gives the wake the same list.
  const resumed = await stderrOfAsync(async () => run(ctx, id, both(), { ...RESUME, overrides, wake }, NO_REPLAY));
  assert.equal(/** @type {Error} */ (resumed.value).message, 'one wake is enough');
  assert.deepEqual(waited, [['replay'], ['replay']]);
});

// ---- the session directory, the render per try, and partials by adapter and locale (F-154 A3, A4) ----

/** The `agent-` directories under the backlog's `.bl/tmp/`. */
const sessionDirs = (/** @type {any} */ ctx) =>
  readdirSync(join(ctx.backlogDir, '.bl', 'tmp')).filter((name) => name.startsWith('agent-'));

/**
 * Profiles `log-a` and `log-b` whose `PATH` starts replay through a shim that appends the
 * `--schema` and `--result` arguments of each session to `log`, as `args <schema> <result>`.
 * @param {string} log
 */
function loggedProfiles(log) {
  const dir = mkTempDir('bl-agent-shim-');
  const shim = [
    '#!/bin/sh',
    'prev=; schema=; result=',
    'for a in "$@"; do',
    '  [ "$prev" = --schema ] && schema=$a',
    '  [ "$prev" = --result ] && result=$a',
    '  prev=$a',
    'done',
    // `replay capacity` has no --result, and is not logged.
    `[ -z "$result" ] || echo "args $schema $result" >> '${log}'`,
    `exec '${join(REPLAY_BIN, 'replay')}' "$@"`,
    '',
  ];
  writeFileSync(join(dir, 'replay'), shim.join('\n'), { mode: 0o755 });
  const path = `${dir}${delimiter}${process.env.PATH}`;
  return {
    'config/agents.yaml': ['log-a', 'log-b']
      .map((name) => `${name}: { adapter: replay, env: { PATH: '${path}' } }`)
      .join('\n'),
  };
}

test('a prompt that names session.result_path and session.schema_path gets the paths the adapter gets, and a result written there ends the box', async () => {
  const log = join(mkTempDir('bl-agent-log-'), 'log');
  const { ctx, id } = await task('{ agents: [log-a], prompt: work.md, schema: implement.json, mode: headless }', {
    files: {
      ...loggedProfiles(log),
      'config/prompts/work.md': 'Write {{session.result_path}} by {{session.schema_path}}\n',
    },
  });
  // The session writes its result to the rendered path itself, and ends with exit code 0 and no result turn.
  const write = `run: [sh, -c, 'echo "rendered {{schema}} {{result}}" >> ${log}; printf %s ''{"outcome":"failure","summary":"by path"}'' > {{result}}']`;
  const scriptPath = scriptOf([['^Write (?<result>\\S+) by (?<schema>\\S+)\\n$', [write, 'exit: 0']]]);
  assert.deepEqual(await run(ctx, id, scriptPath), { ended: 'stop', status: 'superseded', outcome: 'failure' });
  const [args, rendered] = readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(rendered.replace(/^rendered /, 'args '), args, 'the rendered paths are the --schema and --result paths');
  const [, schemaPath, resultPath] = args.split(' ');
  assert.match(resultPath, /\/\.bl\/tmp\/agent-[^/]+\/result\.json$/);
  assert.equal(join(resultPath, '..', 'implement.json'), schemaPath);
  assert.deepEqual(sessionDirs(ctx), [], 'the step removes the directory at its end');
});

test('the next entry runs in the same directory, with result.json gone and the prompt rendered again; the directory is gone after a crash too', async () => {
  const log = join(mkTempDir('bl-agent-log-'), 'log');
  const { ctx, id } = await task(
    '{ agents: [log-a, log-b], prompt: work.md, schema: implement.json, mode: headless }',
    {
      files: {
        ...loggedProfiles(log),
        'config/prompts/work.md': 'Try {{#bl}}n{{/bl}} {{> p}} {{session.result_path}}\n',
        'config/partials/p.mustache': 'plain',
        'config/partials/p.replay.mustache': 'replay',
      },
    },
  );
  // Each render runs the {{#bl}} line again, and the runner counts the renders.
  let renders = 0;
  const counted = { ...ctx, bl: async () => `n${++renders}` };
  const match = '^Try (?<n>n\\d) (?<p>\\S+) (?<result>\\S+)\\n$';
  const scriptPath = scriptOf([
    // The first session leaves a result file and exits 3, so it gives no valid result.
    [match, [`run: [sh, -c, 'echo try {{n}} {{p}} {{result}} >> ${log}; echo {} > {{result}}']`, 'exit: 3']],
    [match, [`run: [sh, -c, 'test ! -e {{result}} && echo try {{n}} {{p}} {{result}} >> ${log}']`, SUCCESS]],
  ]);
  assert.deepEqual(await run(counted, id, scriptPath), { ended: 'stop', status: 'done', outcome: 'success' });
  const lines = readFileSync(log, 'utf8').trim().split('\n');
  const resultPath = lines[0].split(' ')[2];
  assert.deepEqual(lines, [
    `args ${join(resultPath, '..', 'implement.json')} ${resultPath}`,
    `try n1 replay ${resultPath}`,
    `args ${join(resultPath, '..', 'implement.json')} ${resultPath}`,
    `try n2 replay ${resultPath}`,
  ]);
  assert.deepEqual(agentsAtHead(ctx, id), ['first: log-a', 'first: log-b']);
  assert.deepEqual(sessionDirs(ctx), []);
  // A crash: no entry is left after the first session, and the directory is gone.
  const crashed = await task('{ agents: [log-a], prompt: work.md, schema: implement.json, mode: headless }', {
    files: loggedProfiles(log),
  });
  const crash = await run(crashed.ctx, crashed.id, script('Work', '{ outcome: success, summary: done }', ['exit: 3']));
  assert.equal(crash.name, 'FlowCrash');
  assert.deepEqual(sessionDirs(crashed.ctx), []);
});

test("a replay session's prompt takes the partial of the replay adapter and backlog.yaml's locale, else the next variant", async () => {
  const partials = {
    'config/prompts/work.md': 'Work {{> p}}\n',
    'config/partials/p.mustache': 'plain',
    'config/partials/p.replay.mustache': 'replay',
    'config/partials/p.replay.de_CH.mustache': 'replay de_CH',
  };
  for (const [locale, want] of [
    ['de_CH', 'replay de_CH'],
    ['fr_FR', 'replay'],
  ]) {
    const { ctx, id } = await task(undefined, { backlogYaml: `locale: ${locale}\nrepos: {}\n`, files: partials });
    const result = await run(ctx, id, script(`^Work ${want}\\n$`, '{ outcome: success, summary: done }'));
    assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' }, locale);
  }
});

test('agent_step_keeps_result_when_cleanup_fails: when the session directory cannot be removed, the box keeps its outcome and usage, a crash keeps its error, and a warning names the directory', async () => {
  const warning =
    /^warning: bl did not remove the session directory \S+\/\.bl\/tmp\/agent-\S+: injected removal failure\n$/;
  const restore = failSessionRemoval();
  try {
    for (const [outcome, status] of [
      ['success', 'done'],
      ['failure', 'superseded'],
    ]) {
      const { ctx, id } = await task();
      const ran = await stderrOfAsync(() => run(ctx, id, script('Work', `{ outcome: ${outcome}, summary: done }`)));
      assert.deepEqual(ran.value, { ended: 'stop', status, outcome }, outcome);
      assert.deepEqual(
        usageAtHead(ctx, id).map(({ agent }) => agent),
        ['replay'],
        outcome,
      );
      assert.equal(ran.chunks.filter((line) => line.startsWith('warning:')).length, 1, outcome);
      assert.match(/** @type {string} */ (ran.chunks.find((line) => line.startsWith('warning:'))), warning);
      assert.equal(sessionDirs(ctx).length, 1, `${outcome}: the removal failed`);
    }
    // A crash: no entry is left after the first session; its error, not the removal's, ends the box.
    const { ctx, id } = await task();
    const ran = await stderrOfAsync(() =>
      run(ctx, id, script('Work', '{ outcome: success, summary: done }', ['exit: 3'])),
    );
    assert.equal(/** @type {Error} */ (ran.value).name, 'FlowCrash');
    assert.match(/** @type {Error} */ (ran.value).message, /no entry of agents gave a valid result/);
    assert.match(/** @type {string} */ (ran.chunks.find((line) => line.startsWith('warning:'))), warning);
  } finally {
    restore();
  }
});

// ---- sessions and resume (F-141 D8, D-417) ----

/** The task's state.json at the commit `rev`. */
const stateAt = (/** @type {any} */ ctx, /** @type {string} */ id, rev = 'HEAD') =>
  JSON.parse(git(ctx.backlogDir, 'show', `${rev}:${itemDir(ctx, id).path}/state.json`));

/** The subject of the commit `rev`. */
const subjectAt = (/** @type {any} */ ctx, rev = 'HEAD') => git(ctx.backlogDir, 'log', '-1', '--format=%s', rev);

/** `run` of a resumed invocation: no entry; the interrupted box `first` is where it goes on. */
const RESUME = { resume: true, entry: undefined };

/**
 * Run the task once with `scriptPath`, whose first session ends at an `exit:` turn, so that the box
 * crashes with no entry left; give the replay state that a later run must use too, and the session
 * that state.json then holds.
 */
async function crashInSession(/** @type {any} */ ctx, /** @type {string} */ id, /** @type {string} */ scriptPath) {
  const env = replayEnv(scriptPath);
  const crash = await run(ctx, id, scriptPath, {}, env);
  assert.equal(crash.name, 'FlowCrash');
  assert.match(crash.message, /^first: no entry of agents gave a valid result: .*replay exited 3/);
  const { session } = stateAt(ctx, id);
  return { env, session };
}

test('a session that ends at an exit: turn leaves its box, profile and id in state.json, in a commit of its own', async () => {
  const { ctx, id } = await listTask('replay');
  const { session } = await crashInSession(ctx, id, scriptOf([['Work', ['exit: 3', SUCCESS]]]));
  assert.deepEqual(stateAt(ctx, id), { status: 'draft', run: 'active: first', host: hostname(), session });
  assert.deepEqual({ ...session, id: '' }, { box: 'first', profile: 'replay', id: '' });
  assert.match(session.id, /^[0-9a-f-]{36}$/);
  assert.equal(subjectAt(ctx), `${id}: first session ${session.id}`);
  assert.deepEqual(git(ctx.backlogDir, 'log', '-1', '--format=%(trailers:only,unfold)').trim().split('\n'), [
    'Bl-Flow: task',
    'Bl-Step: first',
    `Bl-Item: ${id}`,
  ]);
});

test('a resumed invocation at the box keeps the session in its flow_start commit and continues it after the exit: turn', async () => {
  const log = join(mkTempDir('bl-agent-log-'), 'log');
  const { ctx, id } = await listTask('replay');
  const scriptPath = scriptOf([['Work', [logTurn(log, 'before'), 'exit: 3', logTurn(log, 'after'), SUCCESS]]]);
  const { env, session } = await crashInSession(ctx, id, scriptPath);
  const result = await run(ctx, id, scriptPath, RESUME, env);
  assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' });
  assert.equal(subjectAt(ctx, 'HEAD~1'), `${id}: resumed at first`);
  assert.deepEqual(stateAt(ctx, id, 'HEAD~1'), { status: 'draft', run: 'active: first', host: hostname(), session });
  // The turn before the exit: ran once, in the first invocation.
  assert.deepEqual(readFileSync(log, 'utf8').split('\n'), ['before', 'after', '']);
  // The box's commit holds no session.
  assert.deepEqual(stateAt(ctx, id), { status: 'done', run: 'idle' });
  assert.deepEqual(agentsAtHead(ctx, id), ['first: replay']);
});

test('a session id dropped with ctx.session({ id: null }) is not in state.json after a crash, nor in a resumed flow_start', async () => {
  // An agent step whose adapter gave an id and then dropped it, as replay does for a failed launch.
  const ghost = {
    ...STEPS.agent,
    run: async (/** @type {any} */ ctx) => {
      await ctx.session({ profile: 'replay', id: 'ghost' });
      await ctx.session({ profile: 'replay', id: null });
      throw new Error('the launch failed');
    },
  };
  const { ctx, id } = await listTask('replay');
  const crash = await run(ctx, id, scriptOf([['Work', [SUCCESS]]]), { catalogue: { ...CATALOGUE, agent: ghost } });
  assert.equal(crash.name, 'FlowCrash');
  assert.equal(stateAt(ctx, id, 'HEAD~1').session.id, 'ghost');
  assert.equal(subjectAt(ctx), `${id}: first session of replay did not launch`);
  assert.deepEqual(stateAt(ctx, id), { status: 'draft', run: 'active: first', host: hostname() });
  const result = await run(ctx, id, scriptOf([['Work', [SUCCESS]]]), RESUME);
  assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' });
  // HEAD~1 is the new session's commit, HEAD~2 the resumed flow_start.
  assert.equal(subjectAt(ctx, 'HEAD~2'), `${id}: resumed at first`);
  assert.equal(stateAt(ctx, id, 'HEAD~2').session, undefined, 'the resumed flow_start keeps no session');
});

test('a resume whose --agent list does not name the kept session profile starts a new session', async () => {
  const log = join(mkTempDir('bl-agent-log-'), 'log');
  const { ctx, id } = await listTask('replay');
  const scriptPath = scriptOf([
    ['Work', ['exit: 3', logTurn(log, 'resumed'), SUCCESS]],
    ['Work', [logTurn(log, 'new'), SUCCESS]],
  ]);
  const { env } = await crashInSession(ctx, id, scriptPath);
  const result = await run(ctx, id, scriptPath, { ...RESUME, overrides: agentOverride(['replay-b']) }, env);
  assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' });
  assert.deepEqual(readFileSync(log, 'utf8').split('\n'), ['new', '']);
  assert.equal(stateAt(ctx, id, 'HEAD~1').session.profile, 'replay-b');
  assert.deepEqual(stateAt(ctx, id), { status: 'done', run: 'idle' });
  assert.deepEqual(agentsAtHead(ctx, id), ['first: replay-b']);
});

test("a plain resume starts a new session when the flow removed the kept session's profile from the box's list (F-141 D8)", async () => {
  const log = join(mkTempDir('bl-agent-log-'), 'log');
  const { ctx, id } = await listTask('replay');
  const scriptPath = scriptOf([
    ['Work', ['exit: 3', logTurn(log, 'resumed'), SUCCESS]],
    ['Work', [logTurn(log, 'new'), SUCCESS]],
  ]);
  const { env, session } = await crashInSession(ctx, id, scriptPath);
  assert.equal(session.chosen, undefined, 'no override chose the profile');
  // The operator changes the box's list to [replay-b] in the flow file; no --agent.
  const { ctx: changed } = await listTask('replay-b');
  const result = await run({ ...ctx, flowSet: changed.flowSet }, id, scriptPath, RESUME, env);
  assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' });
  assert.deepEqual(readFileSync(log, 'utf8').split('\n'), ['new', '']);
  assert.deepEqual(agentsAtHead(ctx, id), ['first: replay-b']);
});

test('a resumed session with no valid result moves on to the other entries, the resumed profile skipped', async () => {
  const { ctx, id } = await listTask('replay, replay-b');
  const scriptPath = scriptOf([
    ['Work', ['exit: 3']],
    ['Work', ['exit: 3', 'exit: 4']],
    ['Work', [SUCCESS]],
  ]);
  // replay and then replay-b end at an exit: turn; state.json keeps replay-b's session.
  const { env, session } = await crashInSession(ctx, id, scriptPath);
  assert.equal(session.profile, 'replay-b');
  const result = await run(ctx, id, scriptPath, RESUME, env);
  assert.deepEqual(result, { ended: 'stop', status: 'done', outcome: 'success' });
  assert.deepEqual(agentsAtHead(ctx, id), ['first: replay-b', 'first: replay']);
});

// ---- an interactive step with no terminal (F-141 D9, D-29) ----

const INTERACTIVE = '{ agents: [replay], prompt: work.md, schema: implement.json, mode: interactive }';

test('an interactive agent box with no terminal ends the invocation idle with that box next, and prints how to resume', async () => {
  const { ctx, id } = await task(INTERACTIVE);
  const { value: result, chunks } = await stderrOfAsync(() =>
    run(ctx, id, script('Work', '{ outcome: success, summary: done }'), { tty: '/nonexistent/tty' }),
  );
  assert.deepEqual(result, { ended: 'stop', status: 'draft' });
  assert.deepEqual(stateAt(ctx, id), { status: 'draft', run: 'idle', next: 'first' });
  assert.equal(subjectAt(ctx), `${id}: first no terminal`);
  const log = git(ctx.backlogDir, 'show', `HEAD:${itemDir(ctx, id).path}/log.jsonl`)
    .split('\n')
    .filter(Boolean);
  const { at, ...end } = JSON.parse(/** @type {string} */ (log.at(-1)));
  assert.match(at, /^\d{4}-\d\d-\d\dT/);
  assert.deepEqual(end, {
    event: 'flow_end',
    ended: 'stop',
    status: 'draft',
    commits: [],
    note: 'no terminal for the interactive step first',
  });
  assert.deepEqual(chunks, [
    'first: no terminal for the interactive step first\n',
    `run \`bl resume ${id}\` to continue\n`,
  ]);
  assert.deepEqual(usageAtHead(ctx, id), [], 'no session ran');
});

// ---- an interactive session under a pseudo-terminal (F-141 D4, F-147 D7) ----

test('under a pseudo-terminal, an interactive agent box on replay answers a scripted ask and takes the chosen branch', async () => {
  const { ctx, id } = await task(INTERACTIVE);
  const ask = [
    "ask: { question: 'Ship {{id}}?', choices: { yes: [{ result: { outcome: success, summary: shipped } }],",
    'no: [{ result: { outcome: failure, summary: held } }] } }',
  ].join(' ');
  const scriptPath = scriptOf([['Work (?<id>T-\\d+)', ["say: 'Looking at {{id}}.'", ask]]]);
  const session = flowChildUnderPty(ctx.backlogDir, id, 'run', { env: replayEnv(scriptPath) });
  await session.terminal.until('Ship T-1? [yes/no]');
  session.terminal.term.write('no\r');
  const { code, output, result } = await session.ended();
  assert.match(output, /Looking at T-1\./);
  assert.equal(code, 0, output);
  assert.deepEqual(result, { ended: 'stop', status: 'superseded', outcome: 'failure' });
  assert.deepEqual(agentsAtHead(ctx, id), ['first: replay']);
});

// ---- an interactive session that exits 0 with no result file (S-2136) ----

/** The script of a first session that exits 0 at once, then gives success, and a second that logs. */
const exitThenSecond = (/** @type {string} */ log, /** @type {string[]} */ before = []) =>
  scriptOf([
    ['Work', [...before, 'exit: 0', logTurn(log, 'resumed'), SUCCESS]],
    ['Work', [logTurn(log, 'second'), SUCCESS]],
  ]);

/**
 * Check the end of an interactive session that exited 0 with no result file: the result, the two
 * printed lines and no crash, the state with the session of replay, the flow_end, and one usage
 * entry; give the session.
 * @param {any} ctx
 * @param {string} id
 * @param {{ code: number, output: string, result: unknown }} ran
 */
function assertNoOutcome(ctx, id, { code, output, result }) {
  assert.equal(code, 0, output);
  assert.deepEqual(result, { ended: 'stop', status: 'draft' });
  assert.match(output, /first: the replay session ended with no outcome\r?\n/);
  assert.match(output, new RegExp(`run \`bl resume ${id}\` to continue`));
  assert.doesNotMatch(output, /crash|no entry of agents gave a valid result/);
  const state = stateAt(ctx, id);
  assert.match(state.session.id, /^[0-9a-f-]{36}$/);
  assert.deepEqual(state, {
    status: 'draft',
    run: 'idle',
    next: 'first',
    session: { box: 'first', profile: 'replay', id: state.session.id },
  });
  assert.equal(subjectAt(ctx), `${id}: first no outcome`);
  const { at, ...end } = JSON.parse(
    /** @type {string} */ (
      git(ctx.backlogDir, 'show', `HEAD:${itemDir(ctx, id).path}/log.jsonl`)
        .split('\n')
        .at(-1)
    ),
  );
  assert.deepEqual(end, {
    event: 'flow_end',
    ended: 'stop',
    status: 'draft',
    commits: [],
    note: 'the replay session ended with no outcome',
  });
  assert.deepEqual(agentsAtHead(ctx, id), ['first: replay']);
  return state.session;
}

test('an interactive session that exits 0 with no result file ends the box: no other agent starts, the item is idle at the box with the session kept, and bl resume continues that session', async () => {
  const log = join(mkTempDir('bl-agent-log-'), 'log');
  const { ctx, id } = await listTask('replay, replay-b', { mode: 'interactive' });
  const env = replayEnv(exitThenSecond(log));
  const session = assertNoOutcome(ctx, id, await flowChildUnderPty(ctx.backlogDir, id, 'run', { env }).ended());
  assert.notEqual(replaySessions(env)[session.id] ?? null, null, 'replay has a record of the kept session');
  assert.ok(!existsSync(log), 'no second session ran');

  const resumed = await flowChildUnderPty(ctx.backlogDir, id, 'resume', { env }).ended();
  assert.deepEqual(resumed.result, { ended: 'stop', status: 'done', outcome: 'success' }, resumed.output);
  assert.equal(readFileSync(log, 'utf8'), 'resumed\n', 'the same session went on after its exit: 0 turn');
  assert.deepEqual(agentsAtHead(ctx, id), ['first: replay', 'first: replay']);
});

test('a plain bl resume continues the session that an --agent override started and that exited 0 with no result file; bl resume --agent with another profile starts a new session', async () => {
  for (const [flags, expected] of [
    [[], 'resumed'],
    [['agents=replay'], 'second'],
  ]) {
    const log = join(mkTempDir('bl-agent-log-'), 'log');
    const { ctx, id } = await listTask('replay', { mode: 'interactive' });
    const env = replayEnv(exitThenSecond(log));
    const ran = await flowChildUnderPty(ctx.backlogDir, id, 'run', { env, flags: ['agents=replay-b'] }).ended();
    assert.deepEqual(ran.result, { ended: 'stop', status: 'draft' }, ran.output);
    assert.equal(stateAt(ctx, id).session.profile, 'replay-b');
    assert.equal(stateAt(ctx, id).session.chosen, true, 'the override chose the profile');
    const resumed = await flowChildUnderPty(ctx.backlogDir, id, 'resume', { env, flags }).ended();
    assert.deepEqual(resumed.result, { ended: 'stop', status: 'done', outcome: 'success' }, resumed.output);
    assert.equal(readFileSync(log, 'utf8'), `${expected}\n`, `resume ${flags.join(' ')}`);
  }
});

test('after an interactive session that exits 0 with no result file, the entry starts a new session', async () => {
  const log = join(mkTempDir('bl-agent-log-'), 'log');
  const { ctx, id } = await listTask('replay, replay-b', { mode: 'interactive' });
  const env = replayEnv(exitThenSecond(log));
  assertNoOutcome(ctx, id, await flowChildUnderPty(ctx.backlogDir, id, 'run', { env }).ended());
  const again = await flowChildUnderPty(ctx.backlogDir, id, 'run', { env }).ended();
  assert.deepEqual(again.result, { ended: 'stop', status: 'done', outcome: 'success' }, again.output);
  assert.equal(readFileSync(log, 'utf8'), 'second\n', 'a new session ran, not the first one');
});

test('an interactive session that commits in a repo context and exits 0 with no result file ends the box too', async () => {
  const log = join(mkTempDir('bl-agent-log-'), 'log');
  const main = tempRepo('a');
  const backlogYaml = `repos: { a: { path: '${main.repo_path}' } }\nplugin_registry: { stages: { repo.pre-agent: 'true' } }\n`;
  const { ctx, id } = await listTask('replay, replay-b', {
    mode: 'interactive',
    backlogYaml,
    state: { status: 'draft', run: 'idle', bases: { a: 'main' } },
  });
  const [context] = repoContexts({ ...ctx, id });
  git(main.repo_path, 'worktree', 'add', '-q', '-b', context.branch, context.worktree_path);
  const wip = 'run: [git, commit, -q, --allow-empty, -m, wip]';
  const env = replayEnv(exitThenSecond(log, [wip]));
  const ran = await flowChildUnderPty(ctx.backlogDir, id, 'run', { env }).ended();
  assert.deepEqual(ran.result, { ended: 'stop', status: 'draft' }, ran.output);
  assert.equal(git(context.worktree_path, 'log', '-1', '--format=%s'), 'wip', 'the session committed');
  assert.deepEqual(stateAt(ctx, id).next, 'first');
  assert.ok(!existsSync(log), 'no second session ran');
});

test('an interactive session that exits 3 with no result makes the step run the next entry', async () => {
  const { ctx, id } = await listTask('replay, replay-b', { mode: 'interactive' });
  const env = replayEnv(
    scriptOf([
      ['Work', ['exit: 3']],
      ['Work', [SUCCESS]],
    ]),
  );
  const ran = await flowChildUnderPty(ctx.backlogDir, id, 'run', { env }).ended();
  assert.deepEqual(ran.result, { ended: 'stop', status: 'done', outcome: 'success' }, ran.output);
  assert.deepEqual(agentsAtHead(ctx, id), ['first: replay', 'first: replay-b']);
});

test('an interactive session resumed for unanswered findings that exits 0 with no result file ends the step with failure, as one that gives no valid result', async () => {
  const { ctx, id, dir } = await fixFeature(undefined, 'interactive');
  const env = replayEnv(
    scriptOf([
      ['^Fix \\S+\\n$', [`result: ${answersResult('success', [['R1-1', 'fixed', 'UTC']])}`]],
      ['^Fix \\S+ unanswered R1-2\\n$', ['exit: 0']],
    ]),
  );
  const ran = await flowChildUnderPty(ctx.backlogDir, id, 'run', { env }).ended();
  assert.equal(ran.code, 0, ran.output);
  assert.deepEqual(ran.result, { ended: 'stop', status: 'superseded', outcome: 'failure' }, ran.output);
  assert.match(ran.output, /the resumed session gave no valid result: the session ended with no outcome/);
  assert.deepEqual(statesAt(ctx, 'HEAD', dir), ['R1-1 fixed', 'R1-2 open', 'R1-3 fixed']);
});

test('a headless session that exits 0 with no result file makes the step run the next entry', async () => {
  const { ctx, id } = await listTask('replay, replay-b');
  const scriptPath = scriptOf([
    ['Work', ['exit: 0']],
    ['Work', [SUCCESS]],
  ]);
  assert.deepEqual(await run(ctx, id, scriptPath), { ended: 'stop', status: 'done', outcome: 'success' });
  assert.deepEqual(agentsAtHead(ctx, id), ['first: replay', 'first: replay-b']);
});

test('a session whose result file holds null gives no valid result: the step runs the next entry, and the crash with none left says so', async () => {
  const { ctx, id } = await task(
    '{ agents: [replay, replay-b], prompt: work.md, schema: implement.json, mode: headless }',
    {
      files: { ...PROFILES, 'config/prompts/work.md': 'Write {{session.result_path}}\n' },
    },
  );
  const writeNull = "run: [sh, -c, 'printf null > {{result}}']";
  const scriptPath = scriptOf([
    ['^Write (?<result>\\S+)\\n$', [writeNull, 'exit: 0']],
    ['^Write (?<result>\\S+)\\n$', [writeNull, 'exit: 0']],
  ]);
  const crash = await run(ctx, id, scriptPath);
  assert.equal(crash.name, 'FlowCrash');
  assert.match(
    crash.message,
    /^first: no entry of agents gave a valid result: replay: the result \S+result\.json holds null; replay-b: the result \S+result\.json holds null$/,
  );
});
