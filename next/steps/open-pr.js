/**
 * open-pr.js — the `open_pr` step.
 *
 * It takes no `with:`. For each repo context whose branch has commits that
 * `origin/<base>` does not have, the step:
 *
 * 1. runs the repo's pre-push hook, with the ref line that git gives a
 *    pre-push hook on its stdin, from a file under `.bl/tmp/`;
 * 2. pushes the branch with `--no-verify`, since the hook already ran;
 * 3. runs `repo.change`'s `change.find`, and when it lists no open change,
 *    `change.open` with the item's `title`, and as `body` the title again in
 *    a repo whose entry sets `public: true`, else the unit's `change.md`, or
 *    a notice with its path when it is over the group's `change.body_limit`,
 *    then `change.find` again;
 * 4. commits `changes.<repo>`, the `number` and `url` of the first change
 *    that `change.find` lists, in the item's `state.json` at once
 *    (`commitState`), so a crash in a later repo keeps it.
 *
 * Each repo gives a progress message: `<repo>: change #<number> <url>`
 * after step 4, or `<repo>: no commits to push`.
 *
 * For a repo whose `repo.change` is `none` (the shop has no forge), the step
 * does steps 1 and 2 only: it runs no `change.*` command and records no
 * change for that repo.
 *
 * Before its first push it prints the `gh` credential helper advisory on
 * stderr, when git's config has that helper.
 *
 * - `success`: each repo with commits is pushed, and each such repo with a
 *   `repo.change` group has an open change.
 * - `failure`: a pre-push hook exited non-zero, with any status. The step
 *   stages one `failureSummary` block in `change.md`, and the branch is not
 *   pushed.
 * - Crashes: a hook run that git could not start or that a signal ended, a
 *   push that fails after the hook passed (a network, forge or
 *   authentication fault), a `change.find` or `change.open` that fails, a
 *   `change.find` whose stdout is not a JSON array of `{ number, url }`, and
 *   no open change after `change.open`.
 */

import { rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { checkValue } from '../config/check.js';
import { describeExit, exitStatus } from '../lib/child.js';
import { progress } from '../lib/command-history.js';
import { detectGhCredentialHelper, formatGhCredentialHelperAdvisory } from '../lib/credential-helper.js';
import { runScopedChild } from '../lib/process-scope.js';
import { itemStagingName, makeStagingDir } from '../lib/staging.js';
import { changePath } from '../store/record.js';
import { runPlugin } from './plugin.js';
import { stageFailureSummary, stageGroup, stageView } from './stage.js';
import { commitState } from './state-fields.js';
import { gitIn } from './worktrees.js';

/** @typedef {import('./index.js').Step} Step */
/** @typedef {import('./index.js').StepContext} StepContext */
/** @typedef {import('./stage.js').RepoContext} RepoContext */
/** @typedef {{ number: number, url: string }} Change  a change on the forge, as `state.json`'s `changes` holds it */

/** The hook run as `change.md` names it: the ref file is gone when anyone reads it. */
const HOOK_NAME = 'git hook run pre-push';

/** What `change.find` MUST print: a JSON array of the branch's open changes. */
const FOUND = {
  type: 'array',
  items: {
    type: 'object',
    required: ['number', 'url'],
    properties: { number: { type: 'integer' }, url: { type: 'string' } },
  },
};

/**
 * Run the `repo.change` command `name` of `group` in the worktree of `context`,
 * with the stage view and `extras` over it; it must succeed.
 * @param {StepContext} ctx
 * @param {RepoContext} context
 * @param {Record<string, string|number>} group
 * @param {string} name  `change.find` or `change.open`
 * @param {Record<string, unknown>} [extras]
 * @returns {Promise<string>}  its stdout
 * @throws {Error} when it fails, naming the repo, the command and the note
 */
async function changeCommand(ctx, context, group, name, extras = {}) {
  const view = { ...stageView(ctx, context), ...extras };
  const ran = await runPlugin(ctx, /** @type {string} */ (group[name]), view, context.worktree_path);
  if (ran.outcome === 'failure') {
    const note = ran.note === undefined ? '' : `: ${ran.note}`;
    throw new Error(`${context.repo}: ${name} \`${group[name]}\` exited ${ran.code}${note}`);
  }
  return ran.stdout;
}

/**
 * The open changes of the branch that `change.find` lists.
 * @param {StepContext} ctx
 * @param {RepoContext} context
 * @param {Record<string, string|number>} group
 * @returns {Promise<Change[]>}
 * @throws {Error} when the command fails, or prints no JSON array of `{ number, url }`
 */
async function findChanges(ctx, context, group) {
  const stdout = await changeCommand(ctx, context, group, 'change.find');
  const what = `${context.repo}: change.find \`${group['change.find']}\` printed no JSON array of { number, url }`;
  let found;
  try {
    found = JSON.parse(stdout);
  } catch (error) {
    throw new Error(`${what}: ${/** @type {Error} */ (error).message}`);
  }
  const [fault] = checkValue(FOUND, found);
  if (fault !== undefined) throw new Error(`${what}: ${fault.path || '/'}: ${fault.message}`);
  return found;
}

/**
 * Whether `text` holds more than `limit` characters (Unicode code points). It
 * stops at the character after the limit, so a long text costs no more than
 * one at the limit, and it builds no array of the characters.
 * @param {Iterable<string>} text
 * @param {number} limit
 * @returns {boolean}
 */
export function longerThan(text, limit) {
  let count = 0;
  for (const _ of text) if (++count > limit) return true;
  return false;
}

/**
 * The `body` of the change that the step opens in `repo`: the item's title in
 * a repo whose entry sets `public: true`, else the unit's change document. A
 * forge refuses a body over its length limit. So a change document of more
 * characters (Unicode code points) than the group's `change.body_limit` is not
 * the body: a notice with the document's path in the backlog is.
 * @param {StepContext} ctx
 * @param {string} repo
 * @param {Record<string, string|number>} group
 * @returns {string}
 */
function changeBody(ctx, repo, group) {
  if (ctx.config.scope(null).repos[repo].public) return /** @type {string} */ (ctx.record.title);
  const change = /** @type {string} */ (ctx.record.change);
  const unit = /** @type {string} */ (ctx.record.unit);
  const limit = /** @type {number} */ (group['change.body_limit']);
  if (!longerThan(change, limit)) return change;
  return `The change document is longer than the limit of ${limit} characters for the body of a change. It is \`${changePath(ctx, unit)}\` in the backlog.\n`;
}

/**
 * Run the pre-push hook of the worktree of `context` for its branch, with
 * git's own runner of a hook, which passes when the repo has no `pre-push`
 * hook: `git hook run --ignore-missing
 * --to-stdin=<file> pre-push -- origin <url>`. The ref line goes into a file
 * under `.bl/tmp/`, which the hook reads as its stdin. It runs in a process
 * scope, as a plugin does, and its stderr goes to `bl`'s stderr.
 *
 * Every exit status is the hook's answer: 0 passes, and any other, 126, 127
 * and 128 or more too, is `failure`. A plugin's rule that those are a crash
 * (`exitOutcome`) does not hold here, since git hands on the hook's status.
 * When git cannot start, or a signal ends it, the hook gave no answer: that
 * is a crash.
 * @param {StepContext} ctx
 * @param {RepoContext} context
 * @returns {Promise<{ outcome: 'success'|'failure', stdout: string, stderr: string, code: number }>}
 * @throws {Error} when git cannot start, a signal ends it, or the scope's leftovers cannot be stopped
 */
async function runPrePushHook(ctx, context) {
  const { repo, worktree_path: cwd, branch } = context;
  const ref = `refs/heads/${branch}`;
  const local = gitIn(repo, cwd, ['rev-parse', ref]);
  const [listed] = gitIn(repo, cwd, ['ls-remote', 'origin', ref]).split(/\s/);
  // The zero name of the repo's object format, for a branch the remote does not have.
  const remote = listed || '0'.repeat(local.length);
  const url = gitIn(repo, cwd, ['remote', 'get-url', '--push', 'origin']);
  const dir = makeStagingDir(ctx.backlogDir, `${itemStagingName('pre-push', ctx.id)}-`);
  let ran;
  try {
    const refs = join(dir, 'refs');
    writeFileSync(refs, `${ref} ${local} ${ref} ${remote}\n`);
    const args = ['hook', 'run', '--ignore-missing', `--to-stdin=${refs}`, 'pre-push', '--', 'origin', url];
    ran = await runScopedChild('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }, ctx.id);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const { result, unit, stop } = ran;
  const stderr = String(result.stderr ?? '');
  if (stderr) process.stderr.write(stderr);
  if (!stop.ok) throw new Error(`${repo}: could not stop what ${HOOK_NAME} left in ${unit}.scope: ${stop.output}`);
  if (result.error || result.signal) throw new Error(`${repo}: ${HOOK_NAME}: ${describeExit(result, HOOK_NAME)}`);
  const code = exitStatus(result);
  return { outcome: code === 0 ? 'success' : 'failure', stdout: String(result.stdout ?? ''), stderr, code };
}

/**
 * Commit `change` as the change of `repo` in the item's `state.json` at once,
 * over its other changes, unless it holds that change already. The change is
 * open on the forge now, so a crash later in the step must not lose it
 * (`commitState`).
 * @param {StepContext} ctx
 * @param {string} repo
 * @param {Change} change
 */
async function recordChange(ctx, repo, change) {
  await commitState(ctx, `change ${repo}`, (/** @type {{ changes?: Record<string, Change> }} */ state) => {
    const recorded = state.changes?.[repo];
    if (recorded?.number === change.number && recorded?.url === change.url) return null;
    return { changes: { ...state.changes, [repo]: change } };
  });
}

/** @type {Step} */
export const open_pr = Object.freeze({
  outcomes: Object.freeze(/** @type {const} */ (['success', 'failure'])),
  with: null,
  run: async (ctx) => {
    let advised = false;
    for (const context of ctx.repos) {
      const { repo, worktree_path: cwd, branch, base } = context;
      const group = stageGroup(ctx.config, repo, 'repo.change');
      if (Number(gitIn(repo, cwd, ['rev-list', '--count', `origin/${base}..${branch}`])) === 0) {
        progress(`${repo}: no commits to push`);
        continue;
      }
      if (!advised) {
        const advisory = formatGhCredentialHelperAdvisory(detectGhCredentialHelper());
        if (advisory) process.stderr.write(`${advisory}\n`);
        advised = true;
      }
      const hook = await runPrePushHook(ctx, context);
      if (hook.outcome === 'failure') {
        stageFailureSummary(ctx, repo, HOOK_NAME, hook);
        return { outcome: 'failure', note: `${repo}: the pre-push hook exited ${hook.code}` };
      }
      gitIn(repo, cwd, ['push', '--no-verify', '-u', 'origin', branch]);
      // `repo.change: none`: the shop has no forge, so the push is all.
      if (group === null) continue;
      let changes = await findChanges(ctx, context, group);
      if (changes.length === 0) {
        await changeCommand(ctx, context, group, 'change.open', { body: changeBody(ctx, repo, group) });
        changes = await findChanges(ctx, context, group);
        if (changes.length === 0) {
          throw new Error(`${repo}: change.find \`${group['change.find']}\` listed no open change after change.open`);
        }
      }
      const [{ number, url }] = changes;
      await recordChange(ctx, repo, { number, url });
      progress(`${repo}: change #${number} ${url}`);
    }
    return 'success';
  },
});
