/**
 * The uTop flows end to end: the real
 * `next/bin/bl-next` runs every real step on a `bl-init utop` backlog (`utopRun`), with the seed's
 * prompts and schemas, and `replay` answers each session from a committed script of
 * `next/test/flows/`. Most scenarios start an item at its status by `bl force`, as an operator
 * would, because the seed's `refine` entry is interactive. Scenario 4 makes the refinement headless
 * and starts with `bl refine`, whose session makes the feature's stories. Scenarios 8 to 11 run the
 * interactive entries as the seed ships them: `bl-next` runs under a pseudo-terminal, and the test
 * types the answer to the session's question.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseDocument } from 'yaml';
import { findOnPath } from '../lib/child.js';
import { assertMergeSubject, git, subjectAt } from './helpers/git.js';
import { boxes, onOrigin } from './helpers/prepare-backlog.js';
import { replaySessions } from './helpers/replay.js';
import { beforeRetired, utopRun } from './helpers/seed-backlog.js';

/**
 * The story's body: one acceptance criterion, which the implement session ticks. The refinement
 * session of scenario 4 makes its stories with it too.
 */
const BODY = join(import.meta.dirname, 'flows', 'story-body.md');

/**
 * A `utopRun` for the script `script`. It checks that `bl-validate` finds nothing and that no
 * `claude` or `codex` is on the `PATH`. `bl(argv, status)` runs `bl-next` and asserts its exit
 * code, 0 unless `status` says otherwise; `story(argv)` makes a story of one point in the repo
 * `utop` with the body file `BODY` and the extra arguments `argv`.
 * @param {string} script
 */
async function utopBacklog(script) {
  const u = await utopRun(script);
  for (const program of ['claude', 'codex']) assert.equal(findOnPath(program, u.env.PATH), undefined, program);
  const validate = await u.run('bl-validate');
  assert.deepEqual([validate.status, validate.stdout, validate.stderr], [0, '', '']);
  const bl = async (/** @type {string[]} */ argv, status = 0) => {
    const r = await u.bl(...argv);
    assert.equal(r.status, status, `bl ${argv.join(' ')}: ${r.stderr}`);
    return r;
  };
  /** Writes `text` to a file in the home directory and gives its path. */
  const file = (/** @type {string} */ name, /** @type {string} */ text) => {
    const path = join(u.home, name);
    writeFileSync(path, text);
    return path;
  };
  const story = (/** @type {string[]} */ argv = []) =>
    bl(['new', 'story', '--title', 'A file', '--points', '1', '--repos', '[utop]', '--body-file', BODY, ...argv]);
  /** The item's `bl state` line. */
  const state = async (id = 'S-1') => (await bl(['state', id])).stdout;
  /** The text of the file `name` in the item's directory in the backlog's work tree. */
  const itemText = async (/** @type {string} */ id, /** @type {string} */ name) =>
    readFileSync(join(dirname((await bl(['which', id])).stdout.trim()), name), 'utf8');
  /** The item's `state.json`. */
  const stateJson = async (id = 'S-1') => JSON.parse(await itemText(id, 'state.json'));
  /** The entries of the item's `log.jsonl`, in order. */
  const logEntries = async (/** @type {string} */ id) =>
    (await itemText(id, 'log.jsonl'))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  /** The `flow_start` events of the item's `log.jsonl`, each as its entry and who started it. */
  const starts = async (/** @type {string} */ id) =>
    (await logEntries(id)).filter(({ event }) => event === 'flow_start').map(({ entry, by }) => ({ entry, by }));
  /** Makes the seed's interactive defined step `name` headless, and commits it: no terminal is here. */
  const headless = (/** @type {string} */ name) => {
    const path = join(u.backlogDir, 'config', 'flows', 'defined-steps.yaml');
    const doc = parseDocument(readFileSync(path, 'utf8'));
    const mode = ['defined_steps', name, 'with', 'mode'];
    assert.equal(doc.getIn(mode), 'interactive', name);
    doc.setIn(mode, 'headless');
    writeFileSync(path, String(doc));
    git(u.backlogDir, 'commit', '-qam', `a headless ${name}`);
  };
  /** The branches on `origin` of the repo `utop`. */
  const heads = () =>
    git(u.repo, 'ls-remote', '--heads', 'origin')
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split('\trefs/heads/')[1]);
  /** The unit's branch: the one branch on `origin` beside `main`. */
  const branch = () => {
    const others = heads().filter((name) => name !== 'main');
    assert.equal(others.length, 1, others.join(', '));
    return others[0];
  };
  /** Asserts that `open_pr` pushed the unit's branch at its worktree's commit, and gives the branch. */
  const pushed = () => {
    const name = branch();
    const head = git(join(u.home, 'worktrees', name, 'utop'), 'rev-parse', 'HEAD');
    assert.equal(onOrigin(u.repo, `refs/heads/${name}`), head, 'open_pr pushed the branch commit');
    return name;
  };
  /**
   * Runs `bl-next <argv>` under a pseudo-terminal, answers the session's `question` with `yes`, and
   * asserts that the command exits 0. The test's `after` kills the terminal's child, so a question
   * that never comes fails the test by its timeout and leaves no process.
   * @param {import('node:test').TestContext} t
   * @param {string[]} argv
   * @param {string} question
   */
  const onTerminal = async (t, argv, question) => {
    const run = u.blPty(...argv);
    t.after(() => run.term.kill());
    await run.until(question);
    run.term.write('yes\r');
    const { code, output } = await run.ended();
    assert.equal(code, 0, `bl ${argv.join(' ')}: ${output}`);
  };
  return {
    ...u,
    bl,
    file,
    story,
    state,
    itemText,
    stateJson,
    logEntries,
    starts,
    headless,
    heads,
    branch,
    pushed,
    onTerminal,
  };
}

/** The time limit of a scenario on a pseudo-terminal: a question that never comes fails by it. */
const ON_TERMINAL = { timeout: 120_000 };

/**
 * A `utopBacklog` for the script `script` with the refined loose story S-1.
 * @param {string} script
 */
async function refinedStory(script) {
  const b = await utopBacklog(script);
  await b.story();
  await b.bl(['force', 'S-1', '/status', 'refined']);
  return b;
}

/** The boxes of a self_check with no finding, in the subflow `subflow`. */
const selfCheck = (/** @type {'deliver'|'deliver_child'} */ subflow) =>
  [
    'self_check/test_unit success',
    'self_check/self_review/self_round success',
    'self_check/self_review/self_closing_round failure',
    'self_check/self_review/self_review_pass success',
    'self_check/self_review/self_verify success',
    'self_check/self_review/findings_closed success',
  ].map((box) => `${subflow}/${box}`);

/** The boxes of a self_check with no finding, in `deliver`. */
const SELF_CHECK = selfCheck('deliver');

/** The boxes of a peer review whose findings end `closed` (success) or open (failure), in `deliver`. */
const peerReview = (/** @type {'success'|'failure'} */ closed) => [
  'deliver/peer_review/peer_round success',
  'deliver/peer_review/peer_closing_round failure',
  'deliver/peer_review/peer_review_pass success',
  'deliver/peer_review/peer_verify success',
  `deliver/peer_review/findings_closed ${closed}`,
];

/** The boxes of a `deliver` from `self_check` to `ready_for_merge` with no finding. */
const REVIEWED = [...SELF_CHECK, 'deliver/open_pr success', ...peerReview('success')];

/** The boxes of a loose story's run from `implement` to `ready_for_merge` with no finding. */
const DELIVERED = ['implement success', 'in_unit failure', ...REVIEWED];

/** The boxes of a story's run in a unit, in `bl-child`, from `prepare` to `implemented`. */
const CHILD_DELIVERED = [
  'prepare success',
  'implement success',
  'in_unit success',
  ...selfCheck('deliver_child'),
  'deliver_child/join_child/join success',
  'deliver_child/join_child/test_unit success',
  'deliver_child/join_child/fast_forward success',
  'deliver_child/cleanup success',
];

/** A round of join_child that fast_forward ends in failure: the parent's branch moved, so join runs again. */
const RETRY = [
  'deliver_child/join_child/join success',
  'deliver_child/join_child/test_unit success',
  'deliver_child/join_child/fast_forward failure',
];

/**
 * A child's boxes without its join_child retry rounds. Two children that run in parallel can reach
 * fast_forward at the same time; the second one then joins again (join_child.yaml).
 * @param {string[]} list
 */
function withoutRetries(list) {
  const kept = [...list];
  for (let i = 0; i + RETRY.length <= kept.length; i++) {
    while (RETRY.every((box, j) => kept[i + j] === box)) kept.splice(i, RETRY.length);
  }
  return kept;
}

/** The first boxes of a `merge_unit` with no conflict and passing tests. */
const MERGE_JOIN = ['merge_unit/join success', 'merge_unit/test_merge success', 'merge_unit/merge success'];

/**
 * The boxes of a unit's `bl merge`, which tags a release when `released` (a feature, not a batch:
 * the `releasable` box), triages and closes the stories.
 */
const unitMerged = (/** @type {boolean} */ released) => [
  ...MERGE_JOIN,
  ...(released ? ['merge_unit/releasable success', 'merge_unit/release success'] : ['merge_unit/releasable failure']),
  'merge_unit/cleanup success',
  'set_tasks_refined success',
  'triage success',
  'deferred_closed success',
  'close_stories success',
];

/**
 * The `flow_end` record of the JSON Lines that `bl-next` printed.
 * @param {string} stdout
 */
const flowEnd = (stdout) =>
  stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .find((record) => record.event === 'flow_end');

test('scenario 1: bl run takes a loose story from refined to ready_for_merge, and bl merge to done', async () => {
  const s = await refinedStory('story-run-merge.yaml');
  await s.bl(['run', 'S-1']);
  assert.equal(await s.state(), 'S-1: ready_for_merge, idle\n');
  assert.deepEqual(boxes(s, 'S-1'), ['prepare success', ...DELIVERED]);
  const branch = s.pushed();

  const merge = await s.bl(['merge', 'S-1']);
  assert.equal(await s.state(), 'S-1: done, idle\n');
  assert.deepEqual(boxes(s, 'S-1').slice(1 + DELIVERED.length), [
    ...MERGE_JOIN,
    'merge_unit/releasable failure',
    'merge_unit/cleanup success',
    'set_tasks_refined success',
    'triage success',
    'deferred_closed success',
  ]);
  // The story's commit is on origin's main, at the commit that flow_end lists.
  const main = onOrigin(s.repo, 'refs/heads/main');
  assert.deepEqual(flowEnd(merge.stdout).commits, [{ repo: 'utop', sha: main }]);
  assert.match(git(s.origin, 'log', '--format=%s', 'main'), /^feat: utop\.txt \(S-1\)$/m);
  // Its branch and worktree are gone.
  assert.deepEqual(s.heads(), ['main']);
  assert.equal(git(s.repo, 'branch', '--list', branch), '');
  assert.equal(existsSync(join(s.home, 'worktrees', branch)), false);
  assert.deepEqual(s.notices(), [], 'the path sends no notice');
});

test('scenario 2: a Must fix of the peer review leads to fix, self_check and a second peer review, then ready_for_merge', async () => {
  const s = await refinedStory('story-fix-round.yaml');
  await s.bl(['run', 'S-1']);
  assert.equal(await s.state(), 'S-1: ready_for_merge, idle\n');
  assert.deepEqual(boxes(s, 'S-1'), [
    'prepare success',
    'implement success',
    'in_unit failure',
    ...SELF_CHECK,
    'deliver/open_pr success',
    ...peerReview('failure'),
    'deliver/peer_round_cap success',
    'deliver/fix success',
    // Self round 2 is the closing round (the self cap is 2): verify only.
    'deliver/self_check/test_unit success',
    'deliver/self_check/self_review/self_round success',
    'deliver/self_check/self_review/self_closing_round success',
    'deliver/self_check/self_review/self_verify success',
    'deliver/self_check/self_review/findings_closed success',
    'deliver/open_pr success',
    ...peerReview('success'),
  ]);
  // The second open_pr pushed the fix.
  const branch = s.pushed();
  assert.match(git(s.origin, 'log', '--format=%s', branch), /^fix: utop\.txt names its version \(S-1\)$/m);
  assert.deepEqual(s.notices(), [], 'the path sends no notice');
});

test('scenario 3: the implement session exits with code 3, and bl resume continues the same session to ready_for_merge', async () => {
  const s = await refinedStory('story-resume.yaml');
  await s.bl(['run', 'S-1'], 1);
  assert.equal(await s.state(), 'S-1: in_progress, interrupted: implement\n');
  assert.deepEqual(boxes(s, 'S-1'), ['prepare success']);
  const { session } = await s.stateJson();
  assert.deepEqual([session.box, session.profile], ['implement', 'replay']);
  const sessions = () => replaySessions(/** @type {any} */ (s.env));
  assert.deepEqual(Object.keys(sessions()), [session.id]);
  assert.equal(sessions()[session.id]?.result, undefined, 'the session ended before its result');
  // The crash alert goes to both of its channels (config/alerts.yaml, ended.crash).
  const crashed = /^S-1 S-1 crashed at implement: .*replay exited 3$/;
  assert.deepEqual(
    s.notices().map((line) => line.split(' ')[0]),
    ['terminal', 'desktop'],
  );
  for (const line of s.notices()) assert.match(line.slice(line.indexOf(' ') + 1), crashed);

  await s.bl(['resume', 'S-1']);
  assert.equal(await s.state(), 'S-1: ready_for_merge, idle\n');
  assert.deepEqual(boxes(s, 'S-1'), ['prepare success', ...DELIVERED]);
  s.pushed();
  // The resume continued the session: the one implement session has its result now.
  const implement = sessions()[session.id];
  assert.deepEqual(implement?.result, { outcome: 'success', summary: 'Wrote utop.txt.' });
  assert.equal(s.notices().length, 2, 'the resumed path sends no other notice');
});

/** The feature's body: the sections that its type requires. */
const FEATURE =
  '## Goal\n\nuTop shows files.\n\n## Premise\n\nA file shows.\n\n## Acceptance\n\n- [ ] The files exist.\n';

/** The two stories of the unit in scenarios 4 and 5. */
const STORIES = Object.freeze(['S-1', 'S-2']);

/**
 * `bl run <unit>` to `ready_for_merge`, then `bl merge <unit>` to `done`, on a backlog whose unit
 * holds the refined stories `STORIES`, and the checks that scenarios 4 and 5 share: each story ran
 * its `run` and `close` entries in `bl-child`, started by the unit; the box commits; the unit's
 * merge commit on `origin`'s `main`, which holds each story's commit; the release tag, or none;
 * no branch left on `origin`; and no notice. Gives each story's commit on `main`.
 * @param {Awaited<ReturnType<typeof utopBacklog>>} s
 * @param {string} unit
 * @param {string[]} start  the unit's boxes before `deliver_stories`
 * @param {boolean} released  whether the merge tags a release
 */
async function runAndMerge(s, unit, start, released) {
  await s.bl(['run', unit]);
  assert.equal(await s.state(unit), `${unit}: ready_for_merge, idle\n`);
  assert.deepEqual(boxes(s, unit), [...start, 'deliver_stories success', ...REVIEWED]);
  for (const id of STORIES) {
    assert.equal(await s.state(id), `${id}: implemented, idle\n`);
    assert.deepEqual(withoutRetries(boxes(s, id)), CHILD_DELIVERED, id);
  }
  // cleanup removed each story's branch: the unit's is the one left beside main, and open_pr pushed it.
  const branch = s.pushed();

  const merge = await s.bl(['merge', unit]);
  assert.equal(await s.state(unit), `${unit}: done, idle\n`);
  assert.deepEqual(boxes(s, unit).slice(start.length + 1 + REVIEWED.length), unitMerged(released));
  for (const id of STORIES) {
    assert.equal(await s.state(id), `${id}: done, idle\n`);
    assert.deepEqual(withoutRetries(boxes(s, id)), [...CHILD_DELIVERED, 'close success'], id);
    assert.deepEqual(
      await s.starts(id),
      [
        { entry: 'run', by: unit },
        { entry: 'close', by: unit },
      ],
      id,
    );
  }
  // The unit's merge commit is origin's main, the commit that flow_end lists, and the release's tag.
  const main = onOrigin(s.repo, 'refs/heads/main');
  assert.deepEqual(flowEnd(merge.stdout).commits, [{ repo: 'utop', sha: main }]);
  assertMergeSubject(subjectAt(s.origin, 'main'), unit, branch);
  assert.equal(git(s.origin, 'tag', '--points-at', main), released ? unit : '');
  const commits = STORIES.map((id) => {
    const sha = git(s.origin, 'log', '--format=%H', '--fixed-strings', `--grep=feat: ${id}.txt (${id})`, 'main');
    assert.match(sha, /^[0-9a-f]{40}$/, id);
    return sha;
  });
  assert.deepEqual(s.heads(), ['main']);
  assert.deepEqual(s.notices(), [], 'the path sends no notice');
  return commits;
}

test('scenario 4: bl refine, bl approve, bl run and bl merge take a feature to done with no other command: the two stories that the refinement made become refined, and each runs in bl-child', async () => {
  const s = await utopBacklog('feature.yaml');
  await s.bl(['new', 'feature', '--title', 'Files', '--body-file', s.file('feature.md', FEATURE)]);
  s.headless('refine');
  await s.bl(['refine', 'F-1']);
  for (const id of STORIES) {
    assert.equal(await s.state(id), `${id}: refined, idle\n`);
    const [created, moved] = await s.logEntries(id);
    assert.deepEqual([created.by, created.box], ['F-1', 'refine'], id);
    assert.deepEqual([moved.event, moved.by, moved.box], ['set_status', 'F-1', 'set_refined'], id);
  }
  assert.equal(await s.state('F-1'), 'F-1: refined, idle\n');
  await s.bl(['approve', 'F-1']);
  assert.equal(await s.state('F-1'), 'F-1: approved, idle\n');
  const start = ['refine success', 'set_refined success', 'succeed success', 'prepare success'];
  await runAndMerge(s, 'F-1', start, true);
});

test('scenario 5: bl run and bl merge take a batch over two attached stories to done', async () => {
  const s = await utopBacklog('batch.yaml');
  // The batch is a retired type of the seed: B-1 is made as a backlog holds one from before,
  // and its flow then runs while the type is retired.
  await beforeRetired(s.backlogDir, 'batch', () => s.bl(['new', 'batch', '--title', 'Files']));
  for (const id of STORIES) {
    await s.story();
    await s.bl(['force', id, '/status', 'refined']);
    await s.bl(['attach', id, 'B-1']);
  }
  assert.equal(await s.state('B-1'), 'B-1: approved, idle\n');
  const [first, second] = await runAndMerge(s, 'B-1', ['cross_story_pass success'], false);
  // The cross-story pass made S-2 wait for S-1: S-2's branch was cut after S-1 joined the batch's.
  // `git` throws when the command exits non-zero.
  git(s.origin, 'merge-base', '--is-ancestor', first, second);
});

/** The task's body: two task list items, each of which appends a line to `log`. */
const taskBody = (/** @type {string} */ log) =>
  `## Why\n\nIt records the release.\n\n## Task List\n\n- [ ] \`echo one >> ${log}\`\n- [ ] \`echo two >> ${log}\`\n`;

test('scenario 6: bl run takes a task under a merged story to done, runs its task list and starts no agent session', async () => {
  const s = await utopBacklog('task.yaml');
  await s.story();
  await s.bl(['force', 'S-1', '/status', 'merged']);
  const log = join(s.home, 'task.log');
  await s.bl([
    'new',
    'task',
    '--title',
    'Record',
    '--owner',
    'bl',
    '--parent',
    'S-1',
    '--body-file',
    s.file('task.md', taskBody(log)),
  ]);
  await s.bl(['force', 'T-1', '/status', 'refined']);

  await s.bl(['run', 'T-1']);
  assert.equal(await s.state('T-1'), 'T-1: done, idle\n');
  assert.deepEqual(boxes(s, 'T-1'), ['run_task success']);
  assert.equal(readFileSync(log, 'utf8'), 'one\ntwo\n');
  const items = (await s.itemText('T-1', 'index.md')).split('\n').filter((line) => line.startsWith('- ['));
  assert.deepEqual(
    items.map((line) => line.slice(0, 5)),
    ['- [x]', '- [x]'],
    'every task list item is ticked',
  );
  // The script has no entry, so a session would have failed the run; none started.
  assert.deepEqual(replaySessions(/** @type {any} */ (s.env)), {});
  assert.deepEqual(s.notices(), [], 'the path sends no notice');
});

test('scenario 7: the triage session makes a story and a task with bl new, and bl ticks the bullets with their ids: the task is refined, the story a draft', async () => {
  const s = await utopBacklog('story-triage.yaml');
  await s.story();
  const bullets = ['cache the list', 'add a dark theme', 'remove the old cache'];
  await s.bl(['item', 'set', 'S-1', 'Deferred', bullets.map((text) => `- [ ] ${text}`).join('\n')]);
  s.headless('triage_resolution');
  // S-1 as the merge entry leaves it when no operator is there: merged, idle, next triage_resolution.
  await s.bl(['force', 'S-1', '/status', 'merged']);
  await s.bl(['force', 'S-1', '/next', 'triage_resolution']);

  await s.bl(['resume', 'S-1']);
  assert.equal(await s.state('S-1'), 'S-1: done, idle\n');
  assert.deepEqual(boxes(s, 'S-1'), ['triage_resolution success', 'set_triage_tasks_refined success']);
  assert.match(
    await s.itemText('S-1', 'index.md'),
    /- \[x\] ~~cache the list~~ dropped: The list is short\.\n- \[x\] add a dark theme → S-2\n- \[x\] remove the old cache → T-1\n/,
  );
  assert.equal(await s.state('S-2'), 'S-2: draft, idle\n');
  assert.equal(await s.state('T-1'), 'T-1: refined, idle\n');
  // An operator task's items are plain labels: the operator does the work and ticks it.
  assert.equal(JSON.parse(await s.itemText('T-1', 'attributes.json')).owner, 'operator');
  assert.match(await s.itemText('T-1', 'index.md'), /## Task List\n\n- \[ \] Delete the old cache on the build host\n/);
  for (const id of ['S-2', 'T-1']) {
    const [created] = await s.logEntries(id);
    assert.deepEqual([created.by, created.box], ['S-1', 'triage_resolution'], id);
  }
  const validate = await s.run('bl-validate');
  assert.deepEqual([validate.status, validate.stdout, validate.stderr], [0, '', '']);
});

test(
  'scenario 8: bl refine on a terminal takes a draft story to refined, with the answer typed at the terminal',
  ON_TERMINAL,
  async (t) => {
    const s = await utopBacklog('story-refine-live.yaml');
    await s.story();
    await s.onTerminal(t, ['refine', 'S-1'], 'Is the plan of S-1 complete? [yes]');
    assert.equal(await s.state(), 'S-1: refined, idle\n');
    assert.deepEqual(boxes(s, 'S-1'), ['refine success', 'set_refined success']);
    // The session's work: the plan that it wrote.
    assert.match(await s.itemText('S-1', 'index.md'), /## Implementation Plan\n\n1\. Write `utop\.txt`/);
  },
);

test(
  'scenario 9: bl refine on a terminal takes a feature to refined, and the story that the session made',
  ON_TERMINAL,
  async (t) => {
    const s = await utopBacklog('feature-refine-live.yaml');
    await s.bl(['new', 'feature', '--title', 'Files', '--body-file', s.file('feature.md', FEATURE)]);
    await s.onTerminal(t, ['refine', 'F-1'], 'Approve the cut of F-1? [yes]');
    assert.equal(await s.state('F-1'), 'F-1: refined, idle\n');
    assert.deepEqual(boxes(s, 'F-1'), ['refine success', 'set_refined success']);
    // The session's work: its story, which set_refined made refined.
    assert.equal(await s.state('S-1'), 'S-1: refined, idle\n');
    const [created] = await s.logEntries('S-1');
    assert.deepEqual([created.by, created.box], ['F-1', 'refine']);
  },
);

test(
  'scenario 10: bl implement on a terminal takes a refined story through implement_live and self_check to ready_for_review',
  ON_TERMINAL,
  async (t) => {
    const s = await refinedStory('story-implement-live.yaml');
    await s.onTerminal(t, ['implement', 'S-1'], 'Commit the file for S-1? [yes]');
    assert.equal(await s.state(), 'S-1: ready_for_review, idle\n');
    assert.deepEqual(boxes(s, 'S-1'), [
      'prepare_live success',
      'implement_live success',
      ...SELF_CHECK.map((box) => box.slice('deliver/'.length)),
      'child_check failure', // a loose story: it waits for review
    ]);
    // The session's work: its commit on the story's branch.
    assert.match(git(s.repo, 'log', '--all', '--format=%s'), /^feat: utop\.txt \(S-1\)$/m);
  },
);

test(
  'scenario 11: with an open Deferred bullet and no terminal, the triage stops before triage_resolution; bl resume on a terminal applies the resolution and the story is done',
  ON_TERMINAL,
  async (t) => {
    const s = await utopBacklog('story-triage-live.yaml');
    await s.story();
    await s.bl(['item', 'set', 'S-1', 'Deferred', '- [ ] cache the list']);
    // S-1 as a merge leaves it before its triage.
    await s.bl(['force', 'S-1', '/status', 'merged']);
    await s.bl(['force', 'S-1', '/next', 'triage']);

    const stopped = await s.blNoTerminal('resume', 'S-1');
    assert.equal(stopped.status, 0, stopped.stderr);
    assert.equal(await s.state(), 'S-1: merged, idle\n');
    assert.equal((await s.stateJson()).next, 'triage_resolution');
    assert.deepEqual(boxes(s, 'S-1'), [
      'triage success',
      'deferred_closed failure', // the bullet is open
      'at_terminal failure',
      'notify_triage success',
    ]);
    assert.equal(s.notices().length, 1, 'the triage notice');

    await s.onTerminal(t, ['resume', 'S-1'], 'Drop bullet 1 of S-1? [yes]');
    assert.equal(await s.state(), 'S-1: done, idle\n');
    assert.deepEqual(boxes(s, 'S-1').slice(-2), ['triage_resolution success', 'set_triage_tasks_refined success']);
    // The session's answer: bl applied its resolution to the bullet.
    assert.match(await s.itemText('S-1', 'index.md'), /- \[x\] ~~cache the list~~ dropped: The list is short\.\n/);
  },
);
