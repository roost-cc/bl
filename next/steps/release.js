/**
 * release.js — the `release` step (F-183, "`release`", Decision A1; D-491;
 * steps.md, catalogue). It carries `src/release.js`.
 *
 * Repos can be out of step on their default branches for a while; a deploy
 * must never promote an out-of-step set. So a deploy reads an immutable,
 * named set of commits that `release` makes at merge time. The step takes no
 * `with:`, knows no item types, and:
 *
 * 1. reads the `origin` default-branch commit (`git ls-remote origin HEAD`)
 *    of every repo whose `repos` entry sets `deployable: true`, touched or
 *    not, in `repos` order, before it tags anything;
 * 2. tags the merge commit of each repo of `merged` in the item's
 *    `state.json` with the item's id (`tagRepos`), with the message
 *    `<id>: <title>`, a blank line and `Change: <change.md path>`;
 * 3. stages the release manifest `releases/<id>.json` in the box's store
 *    write (`w.release`): `{ release, title, date, change, repos }`, where
 *    `date` is the UTC day and `repos` maps each deployable repo to the
 *    commit of step 1.
 *
 * Each read of a repo's `origin` gives the progress message `<repo>: reading
 * origin` before it starts, and once every tag is pushed, each repo of
 * `merged` gives `<repo>: tagged <id>` (F-225 D12).
 *
 * A tag is a pointer for finding a unit's commits from git alone; the
 * manifest is the release. The flow decides which items reach `release`
 * (Decision A1): the seed `merge_unit` sends only a feature there.
 *
 * - `success`: every repo of `merged` has the tag, local and on `origin`.
 * - `failure`: a deployable repo's `origin` cannot be read, and the note names
 *   it; or the tags failed (`tagRepos`), and the note is the error. Nothing is
 *   staged. The flow notifies the operator and waits, then runs `release`
 *   again, which keeps the tags left and completes the rest.
 */

import { gitTry } from '../lib/child.js';
import { progress } from '../lib/command-history.js';
import { readState } from '../store/item-json.js';
import { existingItem } from '../store/items.js';
import { CHANGE } from '../store/record.js';
import { now } from '../store/write.js';
import { repoPaths, shortSha } from './worktrees.js';

/** @typedef {import('./index.js').Step} Step */

/**
 * The commit of the default branch of `origin` of the main checkout
 * `repo_path`, as the remote has it: the local checkout is never a stand-in.
 * @param {string} repo_path
 * @returns {{ commit: string } | { error: string }}
 */
function originHead(repo_path) {
  const remote = gitTry(repo_path, ['ls-remote', 'origin', 'HEAD']);
  const out = remote.stdout.trim();
  if (remote.code !== 0) return { error: `origin unreadable (${remote.stderr.trim() || 'git ls-remote failed'})` };
  const m = /^([0-9a-f]{40}|[0-9a-f]{64})\tHEAD$/.exec(out);
  return m ? { commit: m[1] } : { error: `origin has no single HEAD commit (got ${JSON.stringify(out)})` };
}

/**
 * Tag each `{ repo, repo_path, commit }` with an annotated `tag`, then push
 * every tag. An annotated tag with the same message that already names the
 * same commit is kept (a re-run); one that names another commit, a
 * lightweight tag and a tag with another message stop before anything is
 * pushed. Any failure
 * takes back what this run published: the remote tags that its pushes made
 * (git's push report says so, not an earlier read of the remote), and the
 * local tags it made. A tag, remote or local, is
 * deleted only while it is still the tag object this run made, so one that
 * another caller published or replaced meanwhile stays. A take-back that
 * fails is named in `error`, and a re-run completes the tags left.
 *
 * @param {Array<{ repo: string, repo_path: string, commit: string }>} repos
 * @param {string} tag
 * @param {string} message  its first line, then the rest after a blank line
 * @returns {{ ok: true } | { ok: false, error: string }}
 */
export function tagRepos(repos, tag, message) {
  const lines = message.split('\n');
  const rest = lines.slice(1).join('\n').trim();
  const msgArgs = ['-m', lines[0], ...(lines.length > 1 ? ['-m', rest] : [])];
  // What `for-each-ref` prints for the tag that `msgArgs` makes: its object type, then its text.
  const annotated = ['tag', lines[0], ...(lines.length > 1 ? ['', rest] : [])].join('\n');
  /** @type {Map<string, string>} repo → the tag object this run made */
  const made = new Map();
  /** @type {Array<{ repo: string, repo_path: string, object: string }>} */
  const pushed = [];
  const fail = (/** @type {string} */ error) => {
    const left = [];
    for (const r of pushed) {
      const lease = `--force-with-lease=refs/tags/${tag}:${r.object}`;
      const d = gitTry(r.repo_path, ['push', lease, 'origin', `:refs/tags/${tag}`]);
      if (d.code !== 0) left.push(`${r.repo} remote (${d.stderr.trim()})`);
    }
    for (const r of repos.filter((x) => made.has(x.repo))) {
      const d = gitTry(r.repo_path, ['update-ref', '-d', `refs/tags/${tag}`, /** @type {string} */ (made.get(r.repo))]);
      if (d.code !== 0) left.push(`${r.repo} local (${d.stderr.trim()})`);
    }
    return /** @type {const} */ ({
      ok: false,
      error: left.length ? `${error}; rollback left tag ${tag} on: ${left.join(', ')}` : error,
    });
  };
  for (const r of repos) {
    const want = gitTry(r.repo_path, ['rev-parse', '--verify', `${r.commit}^{commit}`]);
    if (want.code !== 0) return fail(`${r.repo}: ${r.commit} is not a commit`);
    const have = gitTry(r.repo_path, ['rev-parse', '-q', '--verify', `refs/tags/${tag}^{commit}`]);
    if (have.code === 0) {
      if (have.stdout.trim() !== want.stdout.trim()) {
        return fail(`${r.repo}: tag ${tag} already names ${shortSha(have.stdout.trim())}, not ${r.commit}`);
      }
      // A re-run keeps only an annotated tag with this message: a lightweight tag or other text is not this release's.
      const kept = gitTry(r.repo_path, ['for-each-ref', '--format=%(objecttype)%0a%(contents)', `refs/tags/${tag}`]);
      if (kept.stdout.trimEnd() !== annotated) {
        return fail(`${r.repo}: tag ${tag} is not an annotated tag with the message of this release`);
      }
      continue;
    }
    const t = gitTry(r.repo_path, ['tag', '-a', tag, want.stdout.trim(), ...msgArgs]);
    if (t.code !== 0) return fail(`${r.repo}: git tag ${tag} failed: ${t.stderr.trim()}`);
    const o = gitTry(r.repo_path, ['rev-parse', '-q', '--verify', `refs/tags/${tag}`]);
    if (o.code !== 0) return fail(`${r.repo}: tag ${tag} is gone after git tag`);
    made.set(r.repo, o.stdout.trim());
  }
  // Every remote answers before the first push.
  for (const r of repos) {
    progress(`${r.repo}: reading origin`);
    const l = gitTry(r.repo_path, ['ls-remote', 'origin', `refs/tags/${tag}`]);
    if (l.code !== 0) return fail(`${r.repo}: git ls-remote origin failed: ${l.stderr.trim()}`);
  }
  for (const r of repos) {
    const obj = gitTry(r.repo_path, ['rev-parse', '-q', '--verify', `refs/tags/${tag}`]);
    if (obj.code !== 0) return fail(`${r.repo}: tag ${tag} is gone before its push`);
    const object = obj.stdout.trim();
    // The push names the object, so a local tag that changes meanwhile is not pushed. Its own report decides
    // the take-back: `*` is a remote tag that this push made; `=` is one that the remote had already.
    const p = gitTry(r.repo_path, ['push', '--porcelain', 'origin', `${object}:refs/tags/${tag}`]);
    if (/^\*\t/m.test(p.stdout)) pushed.push({ ...r, object });
    if (p.code !== 0) return fail(`${r.repo}: git push of tag ${tag} failed: ${p.stderr.trim()}`);
  }
  return { ok: true };
}

/** @type {Step} */
export const release = Object.freeze({
  outcomes: Object.freeze(/** @type {const} */ (['success', 'failure'])),
  with: null,
  run: async (ctx) => {
    const { merged = {} } = /** @type {{ merged?: Record<string, string> }} */ (
      readState(ctx, existingItem(ctx, ctx.id))
    );
    /** @type {Record<string, { deployable: boolean }>} */
    const entries = ctx.config.scope(null).repos;
    /** @type {Record<string, string>} */
    const commits = {};
    const errors = [];
    for (const [repo, { deployable }] of Object.entries(entries)) {
      if (!deployable) continue;
      progress(`${repo}: reading origin`);
      const head = originHead(repoPaths(ctx, repo).repo_path);
      if ('error' in head) errors.push(`${repo}: ${head.error}`);
      else commits[repo] = head.commit;
    }
    if (errors.length > 0) return { outcome: 'failure', note: errors.join('; ') };

    const title = /** @type {string} */ (ctx.record.title);
    const change = `${existingItem(ctx, /** @type {string} */ (ctx.record.unit)).path}/${CHANGE}`;
    const tagged = tagRepos(
      Object.entries(merged).map(([repo, commit]) => ({ repo, repo_path: repoPaths(ctx, repo).repo_path, commit })),
      ctx.id,
      `${ctx.id}: ${title}\n\nChange: ${change}`,
    );
    if (!tagged.ok) return { outcome: 'failure', note: tagged.error };
    // After every push: a failed push takes back the tags of the repos before it.
    for (const repo of Object.keys(merged)) progress(`${repo}: tagged ${ctx.id}`);
    const manifest = { release: ctx.id, title, date: now().slice(0, 'YYYY-MM-DD'.length), change, repos: commits };
    ctx.stage((/** @type {import('../store/write.js').Writer} */ w) => w.release(ctx.id, manifest));
    return 'success';
  },
});
