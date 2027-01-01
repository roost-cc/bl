// A backlog with one story whose repos each have a bare `origin`, for the `prepare` step:
// `next/steps/prepare.test.js`, the `test` and `open_pr` step tests that cut their
// worktrees with it, and the engine's runs of it (`code-steps.test.js`, and the flow tests
// `merge-flows.test.js` and `children-flows.test.js` with their checks of a run).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { repoContexts } from '../../steps/worktrees.js';
import { branchOf, existingItem, itemDir } from '../../store/items.js';
import { record } from '../../store/record.js';
import { storeWrite } from '../../store/write.js';
import { itemStatusLines } from './config-fixture.js';
import { engineBacklog } from './engine-backlog.js';
import { commitFile, git, initRepo, withOrigin } from './git.js';
import { mkTempDir } from './tempdir.js';

/** The item attribute `repos`, as a shop declares it. */
const REPOS_ATTRIBUTE = 'attributes:\n  - { name: repos, schema: { type: array, items: { type: string } } }\n';

/**
 * A main checkout `<root>/<name>` on `main` with the file `a`, and a branch
 * `x` with the file `x` too, with a bare `origin` that holds both and whose
 * `origin/HEAD` names `main`.
 * @param {string} root
 * @param {string} name
 */
function originRepo(root, name) {
  const path = join(root, name);
  mkdirSync(path);
  initRepo(path);
  commitFile(path, 'a', 'a\n', 'a');
  git(path, 'checkout', '-q', '-b', 'x');
  commitFile(path, 'x', 'x\n', 'x');
  git(path, 'checkout', '-q', 'main');
  const { bobPushes } = withOrigin(path);
  git(path, 'remote', 'set-head', 'origin', 'main');
  return { path, bobPushes };
}

/**
 * A backlog in `<root>/backlog` whose `worktrees` is `<root>/worktrees`, with
 * a repo entry for each name of `repos`: a repo of `originRepo` at
 * `<root>/<name>`, and for each name of `plain` a directory that is no git
 * repo. The entries of the names of `deployable` set `deployable: true`, and
 * the others `false`. The entries of the names of `publicRepos` set
 * `public: true`, and the others `false`. `repo.pre-checkout` and
 * `repo.post-checkout` append `pre <repo> files|empty` and
 * `post <repo> files|empty` to `log`, by whether the worktree holds the file
 * `a`; `repo.post-checkout` fails with the note
 * `post-checkout failed` while the file `<root>/fail` exists. The backlog
 * has `stories` stories (one by default) whose `repos` attribute is `story`
 * (`repos` by default). They are loose, or, when `feature` is given, the
 * children of one feature whose `repos` attribute is `feature`.
 * Each line of `stages` is one more stage under
 * `plugin_registry.stages`, for example `repo.test: { test: { unit: none } }`.
 * Each entry of `repoStages` gives the repo of its name its own stages, one
 * per line in the same form, for example `{ web: ['repo.change: none'] }`.
 * Each line of `sections` is one section of the story type, for example
 * `{ name: Deferred, initial: None. }`.
 *
 * It gives the first story as `id`, with its `branch`, its `worktree` and its
 * `commit`; every story's id in `ids`; the feature's id, or `null`, in
 * `feature`; `itemOf(id)`, which gives those three for any item; and
 * `stepOf(id, box, over)`, a step context of any item.
 * @param {{ repos?: string[], plain?: string[], deployable?: string[], publicRepos?: string[], story?: string[],
 *   stories?: number, feature?: string[] | null, stages?: string[], repoStages?: Record<string, string[]>,
 *   sections?: string[], flows?: Record<string, string>, catalogue?: Readonly<Record<string, any>>,
 *   files?: Record<string, string> }} [options]
 *   `flows`, `catalogue` and `files` (for example an agent box's prompt) as `engineBacklog` takes them
 */
export async function prepareBacklog({
  repos = ['web'],
  plain = [],
  deployable = [],
  publicRepos = [],
  story = repos,
  stories = 1,
  feature = null,
  stages = [],
  repoStages = {},
  sections = [],
  flows = {},
  catalogue,
  files: more = {},
} = {}) {
  const root = mkTempDir('bl-prepare-');
  const log = join(root, 'log');
  const origins = Object.fromEntries(repos.map((name) => [name, originRepo(root, name)]));
  for (const name of plain) mkdirSync(join(root, name));
  const files = (/** @type {string} */ stage) =>
    `if test -e a; then w=files; else w=empty; fi; echo ${stage} {{repo}} $w >> ${log}`;
  const yaml = [
    `worktrees: ${join(root, 'worktrees')}`,
    'repos:',
    ...[...repos, ...plain].map((name) => {
      const own = repoStages[name] ? `, plugin_registry: { stages: { ${repoStages[name].join(', ')} } }` : '';
      return `  ${name}: { path: ${join(root, name)}, deployable: ${deployable.includes(name)}, public: ${publicRepos.includes(name)}${own} }`;
    }),
    'plugin_registry:',
    '  stages:',
    `    repo.pre-checkout: '${files('pre')}'`,
    `    repo.post-checkout: '${files('post')}; test ! -e ${join(root, 'fail')} || { echo post-checkout failed >&2; exit 1; }'`,
    ...stages.map((line) => `    ${line}`),
    '',
  ].join('\n');
  const storyItem = [
    `dir: stories\n${itemStatusLines('story')}parents:\n  - { name: unit, types: [feature], min: 0, max: 1 }\n` +
      REPOS_ATTRIBUTE,
    ...(sections.length > 0 ? ['sections:\n', ...sections.map((line) => `  - ${line}\n`)] : []),
  ].join('');
  // A test's own feature type in `files` replaces this one.
  const ctx = engineBacklog(flows, yaml, catalogue, {
    'config/items/feature.yaml': `dir: features\n${itemStatusLines('feature')}${REPOS_ATTRIBUTE}`,
    ...more,
    'config/items/story.yaml': storyItem,
  });
  const draft = { status: 'draft', run: 'idle' };
  const [unit, ...ids] = await storeWrite(ctx, { message: 'chore: items' }, (w) => {
    const f =
      feature === null
        ? null
        : w.create('feature', 'feature 1', { state: draft, attributes: { repos: feature }, by: 'operator' });
    const made = Array.from({ length: stories }, (_, i) =>
      w.create('story', `story ${i + 1}`, { state: draft, attributes: { repos: story }, by: 'operator' }),
    );
    if (f !== null) w.graph('containment', () => Object.fromEntries(made.map((s) => [s, { unit: f }])));
    return [f, ...made];
  });
  /**
   * The branch of the item `item`, its worktree in the repo `name`, and a step
   * context's `commit` for it: one store write of `fn` (`StepContext.commit`).
   * @param {string} item
   */
  const itemOf = (item) => {
    const branch = branchOf(/** @type {import('../../store/items.js').Item} */ (itemDir(ctx, item)));
    return {
      branch,
      worktree: (/** @type {string} */ name) => join(root, 'worktrees', branch, name),
      commit: async (/** @type {string} */ message, /** @type {(w: any) => void} */ fn) => {
        await storeWrite(ctx, { message: `${item}: ${message}` }, (w) => {
          fn(w);
          return [];
        });
      },
    };
  };
  /**
   * A step context (`StepContext`) of the item `item` at the box `box`: its
   * type, its record and its repo contexts (`repoContexts`) as they are now,
   * and its own `commit` (`itemOf`). `stage` and `recordCommit` do nothing.
   * Each field of `over` replaces the field of that name.
   * @param {string} item
   * @param {string} box
   * @param {Record<string, unknown>} [over]
   * @returns {any}
   */
  const stepOf = (item, box, over = {}) => {
    const own = { ...ctx, id: item };
    return {
      ...own,
      type: existingItem(ctx, item).type,
      box,
      record: record(ctx, item),
      repos: repoContexts(own),
      stage: () => {},
      commit: itemOf(item).commit,
      recordCommit: () => {},
      ...over,
    };
  };
  const [id] = /** @type {string[]} */ (ids);
  return { ctx, id, ids, feature: unit, itemOf, stepOf, root, log, origins, ...itemOf(id) };
}

/**
 * The box and outcome of each box commit of the item `id`, oldest first: `<box path> <outcome>`.
 * The commits of a session and of a step's state fields are left out.
 * @param {{ backlogDir: string }} ctx
 * @param {string} id
 */
export const boxes = (ctx, id) =>
  git(ctx.backlogDir, 'log', '--reverse', '--format=%s')
    .split('\n')
    .flatMap((subject) => {
      const match = new RegExp(`^${id}: (\\S+) (success|failure)$`).exec(subject);
      return match === null ? [] : [`${match[1]} ${match[2]}`];
    });

/**
 * The item's `state.json` in the work tree.
 * @param {any} ctx
 * @param {string} id
 */
export const stateOf = (ctx, id) =>
  JSON.parse(readFileSync(join(ctx.backlogDir, itemDir(ctx, id).path, 'state.json'), 'utf8'));

/**
 * The item's `state.json` as the commit `rev` holds it: what a step committed, not only wrote.
 * @param {any} ctx
 * @param {string} id
 * @param {string} [rev]
 */
export const committedStateOf = (ctx, id, rev = 'HEAD') =>
  JSON.parse(git(ctx.backlogDir, 'show', `${rev}:${itemDir(ctx, id).path}/state.json`));

/**
 * The commit of `ref` on `origin` of the main checkout `path`, or `''` when it has none.
 * @param {string} path
 * @param {string} ref
 */
export const onOrigin = (path, ref) => git(path, 'ls-remote', 'origin', ref).split('\t')[0];

/**
 * Check that `cleanup` left nothing of the item `id` of `b`, a `prepareBacklog` with the repo
 * `web`: its worktree, its work unit's directory, its local and remote branch are gone, and
 * `state.json` has no `bases`.
 * @param {{ ctx: any, root: string, origins: Record<string, { path: string }> }} b
 * @param {string} id
 */
export function assertCleaned(b, id) {
  const branch = branchOf(existingItem(b.ctx, id));
  const main = b.origins.web.path;
  assert.equal(existsSync(join(b.root, 'worktrees', branch, 'web')), false, id);
  assert.equal(existsSync(join(b.root, 'worktrees', branch)), false, id);
  assert.equal(git(main, 'branch', '--list', branch), '', id);
  assert.equal(onOrigin(main, `refs/heads/${branch}`), '', id);
  assert.equal(Object.hasOwn(stateOf(b.ctx, id), 'bases'), false, id);
}
