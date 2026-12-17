// The review loops and triage of the uTop fixture flow set, end to end with the result-kind schemas
// and prompts of next/test/fixtures/ (F-142 D5, Decision A6). The runner runs the uTop feature flow
// with the real agent, assert, increment, notify and wait steps and replay as the fake adapter; the
// other code steps are the fakes of `UTOP_STEPS`, which end with `success`. There are no repo
// contexts (F-142, "Out of Scope"). It is in engine/ because only engine/ may import the runner (the
// layer rule, F-135 D3).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'fs';
import { join } from 'path';
import { STEPS } from '../steps/index.js';
import { itemDir } from '../store/items.js';
import { storeWrite } from '../store/write.js';
import { itemStatusLines } from '../test/helpers/config-fixture.js';
import { createItems, engineBacklog } from '../test/helpers/engine-backlog.js';
import { withEnv } from '../test/helpers/env.js';
import { FLOW_CHILD } from '../test/helpers/flow-child-run.js';
import { UTOP_STEPS } from '../test/helpers/flow-fixture.js';
import { git } from '../test/helpers/git.js';
import { underPty } from '../test/helpers/pty.js';
import { replayEnv, scriptOf } from '../test/helpers/replay.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { utopText } from '../test/helpers/utop-pattern.js';
import { runFlow } from './runner.js';

const CATALOGUE = { ...UTOP_STEPS, ...STEPS };

/** A terminal that does not exist: `has_terminal()` is false, and no interactive step starts. */
const NO_TERMINAL = '/nonexistent/tty';

/**
 * A uTop backlog whose features have a Deferred section, with the fixture's notification texts,
 * and feature F-1, its own work unit, with `state`.
 * @param {Record<string, unknown>} state
 */
async function feature(state) {
  const ctx = engineBacklog({}, 'repos: {}\n', CATALOGUE, {
    'config/templates/en.yaml': utopText('config/templates/en.yaml'),
    'config/items/feature.yaml': `dir: features\n${itemStatusLines('feature')}sections:\n  - { name: Deferred, initial: None. }\n`,
  });
  const [id] = await createItems(ctx, [{ type: 'feature', state }]);
  return { ctx, id };
}

/**
 * Run the entry `entry` of F-1 (or a resume, for `resume`) with no terminal, with replay on a
 * script of `entries`, each `[match, result]` with the result as YAML flow text, and give its
 * result or its crash.
 * @param {any} ctx
 * @param {string} entry
 * @param {Array<[string, string]>} entries
 */
const run = (ctx, entry, entries) =>
  withEnv(replayEnv(scriptOf(entries.map(([match, result]) => [match, [`result: ${result}`]]))), () =>
    runFlow(ctx, {
      id: 'F-1',
      by: 'operator',
      ...(entry === 'resume' ? { resume: true } : { entry }),
      catalogue: CATALOGUE,
      tty: NO_TERMINAL,
    }).catch((e) => e),
  );

/**
 * The box and outcome of each box commit of F-1, oldest first: `<box path> <outcome>`. The commits
 * of a session and of a result kind's writes are left out.
 * @param {any} ctx
 */
const boxes = (ctx) =>
  git(ctx.backlogDir, 'log', '--reverse', '--format=%s')
    .split('\n')
    .flatMap((subject) => {
      const match = /^F-1: (\S+) (success|failure)$/.exec(subject);
      return match === null ? [] : [`${match[1]} ${match[2]}`];
    });

/** The boxes of `boxes(ctx)` whose path starts with `prefix`, the prefix taken off. */
const boxesIn = (/** @type {any} */ ctx, /** @type {string} */ prefix) =>
  boxes(ctx)
    .filter((box) => box.startsWith(prefix))
    .map((box) => box.slice(prefix.length));

/** F-1's findings in the work tree, each `<id> <category> <state>`. */
const findingsOf = (/** @type {any} */ ctx) =>
  JSON.parse(readFileSync(join(ctx.backlogDir, itemDir(ctx, 'F-1').path, 'findings.json'), 'utf8')).map(
    (/** @type {any} */ f) => `${f.id} ${f.category} ${f.state}`,
  );

/** A review pass's result with the findings `found`, each `[category, text]`. */
const found = (/** @type {Array<[string, string]>} */ list = []) =>
  `{ outcome: success, findings: [${list.map(([category, text]) => `{ category: '${category}', text: '${text}', file: a.js }`).join(', ')}] }`;

/** A verify or fix result with the answers `answers`, each `[id, answer]`. */
const answered = (/** @type {Array<[string, string]>} */ answers = []) =>
  `{ outcome: success, answers: [${answers.map(([id, answer]) => `{ id: ${id}, answer: ${answer}, reason: 'checked' }`).join(', ')}] }`;

/** The replay entries of one round of the review pass and verify. */
const round = (/** @type {Array<[string, string]>} */ review, /** @type {Array<[string, string]>} */ verify) =>
  /** @type {Array<[string, string]>} */ ([
    ['^Review the code', found(review)],
    ['^Verify', answered(verify)],
  ]);

/** The boxes of a self-review round that is not the closing round. */
const SELF_ROUND = [
  'self_review/self_round success',
  'self_review/self_closing_round failure',
  'self_review/self_review_pass success',
  'self_review/self_verify success',
];

/** The boxes of a peer-review round that is not the closing round. */
const PEER_ROUND = [
  'peer_review/peer_round success',
  'peer_review/peer_closing_round failure',
  'peer_review/peer_review_pass success',
  'peer_review/peer_verify success',
];

const APPROVED = { status: 'approved', run: 'idle' };

test('self_review ends with failure when a round leaves an open Must fix finding, which goes to fix', async () => {
  const { ctx } = await feature(APPROVED);
  // fix fails, so the item waits at wait_fix and the run ends there.
  const result = await run(ctx, 'run', [
    ...round([['Must fix', 'the date uses the server time zone']], [['R1-1', 'open']]),
    ['^Fix', '{ outcome: failure, answers: [] }'],
  ]);
  assert.deepEqual(result, {
    ended: 'waiting: deliver/self_check/wait_fix',
    status: 'in_progress',
    outcome: 'success',
  });
  assert.deepEqual(boxesIn(ctx, 'deliver/self_check/'), [
    'test_unit success',
    ...SELF_ROUND,
    'self_review/findings_closed failure',
    'self_round_cap success', // self_review's failure arrow
    'fix failure',
    'notify_fix success',
  ]);
  assert.deepEqual(findingsOf(ctx), ['R1-1 Must fix open']);
});

test('self_review ends with success when only open nits are left, and so does peer_review', async () => {
  const { ctx } = await feature(APPROVED);
  const result = await run(ctx, 'run', [
    // The self-review keeps a nit open; the peer review finds nothing and keeps it open too.
    ...round([['Nit', 'name the constant']], [['R1-1', 'open']]),
    ...round([], [['R1-1', 'open']]),
  ]);
  assert.deepEqual(result, { ended: 'stop', status: 'ready_for_merge', outcome: 'success' });
  assert.deepEqual(boxesIn(ctx, 'deliver/'), [
    'self_check/test_unit success',
    ...SELF_ROUND.map((box) => `self_check/${box}`),
    'self_check/self_review/findings_closed success',
    'open_pr success', // self_check's success arrow sets ready_for_review
    ...PEER_ROUND,
    'peer_review/findings_closed success',
  ]);
  assert.deepEqual(findingsOf(ctx), ['R1-1 Nit open']);
});

test("deliver's loop runs peer_review, peer_round_cap, fix and self_check each round, and its closing round runs only peer_verify", async () => {
  const { ctx } = await feature(APPROVED);
  const result = await run(ctx, 'run', [
    ...round([], []), // self round 1
    ...round([['Must fix', 'the date uses the server time zone']], [['R1-1', 'open']]), // peer round 1
    ['^Fix', answered([['R1-1', 'fixed']])],
    ['^Verify', answered()], // self round 2, the closing round: the self cap is 2
    ...round([['Should fix', 'test the empty list']], [['R2-1', 'open']]), // peer round 2
    ['^Fix', answered([['R2-1', 'fixed']])],
    ['^Verify', answered()], // self round 3, past the cap: a closing round
    ['^Verify', answered()], // peer round 3, the closing round
  ]);
  assert.deepEqual(result, { ended: 'stop', status: 'ready_for_merge', outcome: 'success' });
  /** The boxes of a fix round: peer_review failed, the cap holds, fix, then self_check again. */
  const fixRound = [
    'peer_review/findings_closed failure',
    'peer_round_cap success',
    'fix success',
    'self_check/test_unit success',
  ];
  const selfRound = SELF_ROUND.map((box) => `self_check/${box}`);
  /** A self round at or past the self cap: verify only. */
  const selfClosing = [
    'self_check/self_review/self_round success',
    'self_check/self_review/self_closing_round success',
    'self_check/self_review/self_verify success',
  ];
  const selfPassed = ['self_check/self_review/findings_closed success', 'open_pr success'];
  assert.deepEqual(boxesIn(ctx, 'deliver/'), [
    'self_check/test_unit success',
    ...selfRound,
    ...selfPassed,
    ...PEER_ROUND,
    ...fixRound,
    ...selfClosing,
    ...selfPassed,
    ...PEER_ROUND,
    ...fixRound,
    ...selfClosing,
    ...selfPassed,
    'peer_review/peer_round success',
    'peer_review/peer_closing_round success', // the closing round: verify only
    'peer_review/peer_verify success',
    'peer_review/findings_closed success',
  ]);
  assert.deepEqual(findingsOf(ctx), ['R1-1 Must fix fixed', 'R2-1 Should fix fixed']);
});

test('a closing peer round that leaves an open Must fix finding is at the peer cap: the item goes to notify_fix and waits at wait_fix', async () => {
  // self_check lets no open Must fix or Should fix finding through, and the closing round adds none,
  // so a run from deliver's start never reaches the cap: a resume starts the item in peer round 3
  // with one open.
  const { ctx } = await feature({
    status: 'in_review',
    run: 'idle',
    next: 'deliver/peer_review/peer_round',
    counters: { peer_rounds: { value: 2, threshold: 3 } },
  });
  const held = { id: 'R2-1', round: 2, category: 'Must fix', text: 'the date uses UTC', file: 'a.js', state: 'open' };
  await storeWrite(ctx, { message: 'chore: findings' }, (w) => w.findings('F-1', () => [held]));
  const result = await run(ctx, 'resume', [['^Verify', answered([['R2-1', 'open']])]]);
  assert.deepEqual(result, { ended: 'waiting: deliver/wait_fix', status: 'in_review', outcome: 'success' });
  assert.deepEqual(boxesIn(ctx, 'deliver/'), [
    'peer_review/peer_round success',
    'peer_review/peer_closing_round success',
    'peer_review/peer_verify success',
    'peer_review/findings_closed failure',
    'peer_round_cap failure', // the cap
    'notify_fix success',
  ]);
});

test('triage with open Deferred bullets goes to at_terminal; with no terminal it stops idle before triage_resolution, and a resume on a terminal applies the resolutions and reaches close_stories', async () => {
  const { ctx } = await feature({ status: 'ready_for_merge', run: 'idle' });
  await storeWrite(ctx, { message: 'chore: deferred' }, (w) =>
    w.set('F-1', 'Deferred', '- [ ] cache the list\n- [ ] add a dark theme'),
  );
  const proposals =
    "{ outcome: success, proposals: [{ bullet: 1, choice: drop, target: null, reason: 'short' }, " +
    "{ bullet: 2, choice: 'create:story', target: F-1, reason: 'a story of its own' }] }";
  const result = await run(ctx, 'merge', [['^Triage the open Deferred bullets of F-1', proposals]]);
  assert.deepEqual(result, { ended: 'stop', status: 'merged', outcome: 'success' });
  assert.deepEqual(boxes(ctx).slice(-5), [
    'set_tasks_refined success',
    'triage success',
    'deferred_closed failure', // both bullets are still open
    'at_terminal failure', // no terminal
    'notify_triage success',
  ]);
  const state = JSON.parse(readFileSync(join(ctx.backlogDir, itemDir(ctx, 'F-1').path, 'state.json'), 'utf8'));
  assert.deepEqual(state, { status: 'merged', run: 'idle', next: 'triage_resolution' });

  // The resume runs in a child under a pseudo-terminal: the interactive session needs one. The
  // resolution changes the proposed container to none: F-1 closes after triage, and a feature
  // with an open story does not close (D-624).
  const resolutions =
    "result: { outcome: success, resolutions: [{ bullet: 1, choice: drop, target: null, title: null, reason: 'short' }, " +
    "{ bullet: 2, choice: 'create:story', target: null, title: 'Offer a dark theme', reason: 'a story of its own' }] }";
  const resultFile = join(mkTempDir('bl-triage-'), 'result.json');
  // The proposals of triage reach triage_resolution's prompt through the change document.
  const script = scriptOf([['^Settle the triage of F-1[^]*- 2: add a dark theme → create:story F-1', [resolutions]]]);
  const { code, output } = await underPty([FLOW_CHILD, ctx.backlogDir, 'F-1', 'resume', resultFile], {
    env: { ...process.env, ...replayEnv(script) },
  }).ended();
  assert.equal(code, 0, output);
  assert.deepEqual(JSON.parse(readFileSync(resultFile, 'utf8')), { ended: 'stop', status: 'done', outcome: 'success' });
  assert.deepEqual(boxes(ctx).slice(-3), [
    'triage_resolution success',
    'set_triage_tasks_refined success',
    'close_stories success',
  ]);
  const document = readFileSync(join(ctx.backlogDir, itemDir(ctx, 'F-1').path, 'index.md'), 'utf8');
  assert.match(document, /- \[x\] ~~cache the list~~ dropped: short\n- \[x\] add a dark theme → S-1\n$/);
  assert.match(
    readFileSync(join(ctx.backlogDir, itemDir(ctx, 'S-1').path, 'index.md'), 'utf8'),
    /^# Offer a dark theme\n/,
  );
});
