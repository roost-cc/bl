// A backlog with one story whose repos each have a bare `origin`, for the `prepare` step
// (F-143 D4): `next/steps/prepare.test.js`, the `test` and `open_pr` step tests that cut their
// worktrees with it, and the engine's runs of it (`code-steps.test.js`).
import { mkdirSync } from 'fs';
import { join } from 'path';
import { repoContexts } from '../../steps/worktrees.js';
import { branchOf, existingItem, itemDir } from '../../store/items.js';
import { record } from '../../store/record.js';
import { storeWrite } from '../../store/write.js';
import { engineBacklog } from './engine-backlog.js';
import { commitFile, git, initRepo, withOrigin } from './git.js';
import { mkTempDir } from './tempdir.js';

/** The item attribute `repos` (F-143 Decision A1), as a shop declares it. */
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
 * the others `false`. `bl.pre-checkout` and `bl.post-checkout` append
 * `pre <repo> files|empty` and `post <repo> files|empty` to `log`, by whether
 * the worktree holds the file `a`; `bl.post-checkout` fails with the note
 * `post-checkout failed` while the file `<root>/fail` exists. The backlog
 * has `stories` stories (one by default) whose `repos` attribute is `story`
 * (`repos` by default). They are loose, or, when `feature` is given, the
 * children of one feature whose `repos` attribute is `feature` (F-184 D4).
 * Each line of `stages` is one more stage under
 * `plugin_registry.stages`, for example `bl.test: { test: { unit: none } }`.
 * Each line of `sections` is one section of the story type, for example
 * `{ name: Deferred, initial: None. }`.
 *
 * It gives the first story as `id`, with its `branch`, its `worktree` and its
 * `commit`; every story's id in `ids`; the feature's id, or `null`, in
 * `feature`; `itemOf(id)`, which gives those three for any item; and
 * `stepOf(id, box, over)`, a step context of any item.
 * @param {{ repos?: string[], plain?: string[], deployable?: string[], story?: string[], stories?: number,
 *   feature?: string[] | null, stages?: string[], sections?: string[],
 *   flows?: Record<string, string>, catalogue?: Readonly<Record<string, any>>,
 *   files?: Record<string, string> }} [options]
 *   `flows`, `catalogue` and `files` (for example an agent box's prompt) as `engineBacklog` takes them
 */
export async function prepareBacklog({
  repos = ['web'],
  plain = [],
  deployable = [],
  story = repos,
  stories = 1,
  feature = null,
  stages = [],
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
    ...[...repos, ...plain].map(
      (name) => `  ${name}: { path: ${join(root, name)}, deployable: ${deployable.includes(name)} }`,
    ),
    'plugin_registry:',
    '  stages:',
    `    bl.pre-checkout: '${files('pre')}'`,
    `    bl.post-checkout: '${files('post')}; test ! -e ${join(root, 'fail')} || { echo post-checkout failed >&2; exit 1; }'`,
    ...stages.map((line) => `    ${line}`),
    '',
  ].join('\n');
  const storyItem = [
    'dir: stories\nparents:\n  - { name: unit, types: [feature], min: 0, max: 1 }\n' + REPOS_ATTRIBUTE,
    ...(sections.length > 0 ? ['sections:\n', ...sections.map((line) => `  - ${line}\n`)] : []),
  ].join('');
  // A test's own feature type in `files` replaces this one.
  const ctx = engineBacklog(flows, yaml, catalogue, {
    'config/items/feature.yaml': `dir: features\n${REPOS_ATTRIBUTE}`,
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
