/**
 * The uTop flows end to end (F-194, Design, "The end-to-end flow tests"; Decision A2): the real
 * `next/bin/bl-next` runs every real step on a `bl-init utop` backlog (`utopRun`), with the seed's
 * prompts and schemas, and `replay` answers each session from a committed script of
 * `next/test/flows/`. An item starts at its status by `bl force`, as an operator would, because
 * the `refine` entry is interactive.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { findOnPath } from '../lib/child.js';
import { git } from './helpers/git.js';
import { boxes, onOrigin } from './helpers/prepare-backlog.js';
import { replaySessions } from './helpers/replay.js';
import { utopRun } from './helpers/seed-backlog.js';

/** The story's body: one acceptance criterion, which the implement session ticks. */
const BODY = '## Summary\n\nuTop shows a file.\n\n## Acceptance Criteria\n\n- [ ] `utop.txt` exists.\n';

/**
 * A `utopRun` for the script `script` with the refined loose story S-1 in the repo `utop`. It
 * checks that `bl-validate` finds nothing and that no `claude` or `codex` is on the `PATH`.
 * `bl(...argv)` runs `bl-next` and asserts its exit code, 0 unless `status` says otherwise.
 * @param {string} script
 */
async function refinedStory(script) {
  const u = await utopRun(script);
  for (const program of ['claude', 'codex']) assert.equal(findOnPath(program, u.env.PATH), undefined, program);
  const validate = await u.run('bl-validate');
  assert.deepEqual([validate.status, validate.stdout, validate.stderr], [0, '', '']);
  const bl = async (/** @type {string[]} */ argv, status = 0) => {
    const r = await u.bl(...argv);
    assert.equal(r.status, status, `bl ${argv.join(' ')}: ${r.stderr}`);
    return r;
  };
  const body = join(u.home, 'body.md');
  writeFileSync(body, BODY);
  await bl(['new', 'story', '--title', 'A file', '--points', '1', '--repos', '[utop]', '--body-file', body]);
  await bl(['force', 'S-1', '/status', 'refined']);
  /** The story's `bl state` line. */
  const state = async () => (await bl(['state', 'S-1'])).stdout;
  /** The story's `state.json` in the backlog's work tree. */
  const stateJson = async () =>
    JSON.parse(readFileSync(join(dirname((await bl(['which', 'S-1'])).stdout.trim()), 'state.json'), 'utf8'));
  /** The branches on `origin` of the repo `utop`. */
  const heads = () =>
    git(u.repo, 'ls-remote', '--heads', 'origin')
      .split('\n')
      .filter(Boolean)
      .map((line) => line.split('\trefs/heads/')[1]);
  /** The story's branch: the one branch on `origin` beside `main`. */
  const branch = () => {
    const others = heads().filter((name) => name !== 'main');
    assert.equal(others.length, 1, others.join(', '));
    return others[0];
  };
  return { ...u, bl, state, stateJson, heads, branch };
}

/** The boxes of a self_check with no finding, in `deliver`. */
const SELF_CHECK = [
  'deliver/self_check/test_unit success',
  'deliver/self_check/self_review/self_round success',
  'deliver/self_check/self_review/self_closing_round failure',
  'deliver/self_check/self_review/self_correctness success',
  'deliver/self_check/self_review/self_failure_paths success',
  'deliver/self_check/self_review/self_verify success',
  'deliver/self_check/self_review/findings_closed success',
];

/** The boxes of a peer review whose findings end `closed` (success) or open (failure), in `deliver`. */
const peerReview = (/** @type {'success'|'failure'} */ closed) => [
  'deliver/peer_review/peer_round success',
  'deliver/peer_review/peer_closing_round failure',
  'deliver/peer_review/peer_correctness success',
  'deliver/peer_review/peer_failure_paths success',
  'deliver/peer_review/peer_verify success',
  `deliver/peer_review/findings_closed ${closed}`,
];

/** The boxes of a loose story's run from `implement` to `ready_for_merge` with no finding. */
const DELIVERED = [
  'implement success',
  'in_unit failure',
  ...SELF_CHECK,
  'deliver/open_pr success',
  ...peerReview('success'),
];

test('scenario 1: bl run takes a loose story from refined to ready_for_merge, and bl merge to done', async () => {
  const s = await refinedStory('story-run-merge.yaml');
  await s.bl(['run', 'S-1']);
  assert.equal(await s.state(), 'S-1: ready_for_merge, idle\n');
  assert.deepEqual(boxes(s, 'S-1'), ['prepare success', ...DELIVERED]);
  const branch = s.branch();
  const worktree = join(s.home, 'worktrees', branch, 'utop');
  assert.equal(onOrigin(s.repo, `refs/heads/${branch}`), git(worktree, 'rev-parse', 'HEAD'), 'open_pr pushed');

  const merge = await s.bl(['merge', 'S-1']);
  assert.equal(await s.state(), 'S-1: done, idle\n');
  assert.deepEqual(boxes(s, 'S-1').slice(1 + DELIVERED.length), [
    'merge_unit/join success',
    'merge_unit/test_merge success',
    'merge_unit/merge success',
    'merge_unit/releasable failure',
    'merge_unit/cleanup success',
    'triage success',
    'deferred_closed success',
  ]);
  // The story's commit is on origin's main, at the commit that flow_end lists.
  const main = onOrigin(s.repo, 'refs/heads/main');
  const end = merge.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .find((record) => record.event === 'flow_end');
  assert.deepEqual(end.commits, [{ repo: 'utop', sha: main }]);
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
    ...SELF_CHECK,
    'deliver/open_pr success',
    ...peerReview('success'),
  ]);
  // The second open_pr pushed the fix.
  const branch = s.branch();
  assert.equal(
    onOrigin(s.repo, `refs/heads/${branch}`),
    git(join(s.home, 'worktrees', branch, 'utop'), 'rev-parse', 'HEAD'),
  );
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
  // The resume continued the session: the one implement session has its result now.
  const implement = sessions()[session.id];
  assert.deepEqual(implement?.result, { outcome: 'success', summary: 'Wrote utop.txt.' });
  assert.equal(s.notices().length, 2, 'the resumed path sends no other notice');
});
