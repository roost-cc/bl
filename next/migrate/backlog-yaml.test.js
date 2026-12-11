import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { parse } from 'yaml';
import { FORK_SKIP, forkDir } from '../test/helpers/backlog-fork.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { BACKLOG_YAML, backlogYaml } from './backlog-yaml.js';
import { oldItems } from './old-items.js';

const SEED = parse(readFileSync(new URL('../seed/roost/backlog.yaml', import.meta.url), 'utf8'));

/** The seed's GitHub group, which every repo resolves `repo.change` from. */
const CHANGE = SEED.plugin_registry.stages['repo.change'];

/** A repo entry's stages when `backlog.json` names none: every repo stage but `repo.change` is `none`. */
const NONE = {
  'repo.pre-checkout': 'none',
  'repo.post-checkout': 'none',
  'repo.pre-agent': 'none',
  'repo.test': 'none',
  'repo.regenerate': 'none',
  'repo.cleanup': 'none',
  'repo.format': 'none',
  'repo.lint': 'none',
};

/** A component of today's backlog, as `old-items.js` gives it. */
const component = (id, repo) => ({
  type: 'component',
  id,
  path: `components/${id}-x/index.md`,
  frontmatter: { component_id: id, repo },
  body: '',
  status: null,
});

/**
 * `backlogYaml` on a backlog whose `backlog.json` is `json`, with `items`:
 * the parsed `backlog.yaml` and the dropped lines.
 */
function migrate(json, items = []) {
  const root = mkTempDir('bl-migrate-backlog-yaml-');
  writeFileSync(join(root, 'backlog.json'), JSON.stringify(json));
  const { text, dropped } = backlogYaml(root, items, 'Europe/Berlin');
  return { yaml: parse(text), text, dropped };
}

/** The smallest `backlog.json` of today's `bl`. */
const MINIMAL = { repos: { bl: { path: '../bl', deployable: false } }, worktrees: '../worktrees' };

test('every seed key that no rule names keeps its seed value', () => {
  const { yaml } = migrate(MINIMAL);
  for (const key of ['id_prefixes', 'work_types', 'graphs', 'history', 'color_scheme', 'language']) {
    assert.deepEqual(yaml[key], SEED[key], key);
  }
  const { 'backlog.format': _f, 'backlog.lint': _l, ...seedStages } = SEED.plugin_registry.stages;
  const { 'backlog.format': format, 'backlog.lint': lint, ...stages } = yaml.plugin_registry.stages;
  assert.deepEqual(stages, seedStages);
  assert.deepEqual([format, lint], ['none', 'none']);
});

test('worktrees comes from backlog.json, and time_zone is the zone the step gets', () => {
  const { yaml } = migrate({ ...MINIMAL, worktrees: '../trees' });
  assert.equal(yaml.worktrees, '../trees');
  assert.equal(yaml.time_zone, 'Europe/Berlin');
});

test('the step writes backlog.yaml with the workstation time zone and prints the dropped keys', (t) => {
  const root = mkTempDir('bl-migrate-backlog-yaml-');
  writeFileSync(join(root, 'backlog.json'), JSON.stringify({ ...MINIMAL, title: 'x' }));
  const written = [];
  const log = t.mock.method(console, 'log', () => {});
  BACKLOG_YAML.run({
    root,
    items: [],
    ops: /** @type {any} */ ({ write: (path, text) => written.push([path, text]) }),
  });
  assert.equal(written.length, 1);
  assert.equal(written[0][0], join(root, 'backlog.yaml'));
  assert.equal(parse(written[0][1]).time_zone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  assert.deepEqual(
    log.mock.calls.map((c) => c.arguments.join(' ')),
    ['backlog.json title: dropped, backlog.yaml has no title (next/config/schemas/backlog.schema.json)'],
  );
});

test('each repo of backlog.json and of a component is an entry with path, deployable and every repo stage', () => {
  const json = {
    ...MINIMAL,
    repos: { app: { path: '../app', deployable: true }, bl: { path: '../bl', deployable: false } },
  };
  const { yaml } = migrate(json, [component('C0', 'app'), component('C1', 'bl')]);
  assert.deepEqual(yaml.repos, {
    app: { path: '../app', deployable: true, plugin_registry: { stages: NONE } },
    bl: { path: '../bl', deployable: false, plugin_registry: { stages: NONE } },
  });
  assert.deepEqual(yaml.plugin_registry.stages['repo.change'], CHANGE);
});

test("a component's repo that backlog.json does not list stops the step, naming the component", () => {
  assert.throws(
    () => migrate(MINIMAL, [component('C7', 'logr')]),
    /^Error: C7 \(components\/C7-x\/index\.md\) names the repo 'logr', which backlog\.json repos does not list$/,
  );
});

// One test per row of steps.md, "The stages `bl` calls", with today's stage.
const PLUGINS = {
  'npm-ci': { bootstrap: 'npm ci' },
  stack: { workon: 'stack up {{worktreePath}}', cleanup: 'stack down {{repoPath}}' },
  'bl-tests': { test: 'npm test' },
  'npm-lock': { regenerate: 'npm install --package-lock-only', paths: ['package-lock.json'], extensions: ['.json'] },
  prettier: { format: '{{roostDir}}/tools/prettier --write {{path}}', extensions: ['.md'] },
  vale: { lint: 'vale {{path}}' },
};

/** The one repo `bl` with `keys`, and the plugins above. */
const withRepo = (keys, extra = {}) =>
  migrate({ ...MINIMAL, repos: { bl: { path: '../bl', deployable: false, ...keys } }, plugins: PLUGINS, ...extra });

for (const [key, stage, definition] of [
  ['plugins-bootstrap', 'repo.post-checkout', { 'npm-ci': { 'post-checkout': 'npm ci' } }],
  ['plugins-workon', 'repo.pre-agent', { stack: { 'pre-agent': 'stack up {{worktree_path}}' } }],
  ['plugins-test', 'repo.test', { 'bl-tests': { test: { unit: 'npm test', merge: 'npm test' } } }],
  [
    'plugins-regenerate',
    'repo.regenerate',
    { 'npm-lock': { regenerate: 'npm install --package-lock-only', paths: ['package-lock.json'] } },
  ],
  ['plugins-cleanup', 'repo.cleanup', { stack: { cleanup: 'stack down {{repo_path}}' } }],
]) {
  test(`today's ${key} becomes ${stage}, each plugin a shared definition`, () => {
    const name = Object.keys(definition)[0];
    const { yaml } = withRepo({ [key]: [name] });
    assert.deepEqual(yaml.repos.bl.plugin_registry.stages, { ...NONE, [stage]: [name] });
    assert.deepEqual(yaml.plugin_registry.stages[name], definition[name]);
  });
}

test('repo.test declares the command for each scope of the seed’s test steps', () => {
  const defined = parse(
    readFileSync(new URL('../seed/roost/config/flows/defined-steps.yaml', import.meta.url), 'utf8'),
  );
  const scopes = Object.values(defined.defined_steps)
    .filter((step) => step.use === 'test')
    .map((step) => step.with.scope);
  const { yaml } = withRepo({ 'plugins-test': ['bl-tests'] });
  assert.deepEqual(Object.keys(yaml.plugin_registry.stages['bl-tests'].test), scopes);
});

test('repo.pre-checkout, repo.format and repo.lint have no stage today and are none; repo.change is the seed’s', () => {
  const { yaml } = withRepo({ 'plugins-bootstrap': ['npm-ci'] });
  const stages = yaml.repos.bl.plugin_registry.stages;
  assert.deepEqual([stages['repo.pre-checkout'], stages['repo.format'], stages['repo.lint']], ['none', 'none', 'none']);
  assert.equal(stages['repo.change'], undefined);
  assert.deepEqual(yaml.plugin_registry.stages['repo.change'], CHANGE);
});

test('a name with no command for the stage counts for nothing, as today', () => {
  const { yaml } = withRepo({ 'plugins-bootstrap': ['bl-tests', 'nowhere'] });
  assert.equal(yaml.repos.bl.plugin_registry.stages['repo.post-checkout'], 'none');
  assert.equal(yaml.plugin_registry.stages['bl-tests'], undefined);
});

test("backlog.format and backlog.lint are the .md entries' commands, with roostDir as the backlog's parent", () => {
  const { yaml } = withRepo({}, { language_dispatch: { format: { '.md': 'prettier' }, lint: { '.md': ['vale'] } } });
  assert.equal(yaml.plugin_registry.stages['backlog.format'], '../tools/prettier --write {{path}}');
  assert.equal(yaml.plugin_registry.stages['backlog.lint'], 'vale {{path}}');
  assert.equal(yaml.plugin_registry.stages.prettier, undefined);
});

test('backlog.lint is none when language_dispatch has no .md lint entry', () => {
  const { yaml } = withRepo({}, { language_dispatch: { format: { '.md': 'prettier' } } });
  assert.equal(yaml.plugin_registry.stages['backlog.lint'], 'none');
});

test("a repo's overrides that change a plugin it uses define the plugin in the repo's entry", () => {
  const overrides = { plugins: { 'npm-ci': { bootstrap: 'npm ci --prefer-offline' } } };
  const { yaml } = migrate({
    ...MINIMAL,
    repos: {
      bl: { path: '../bl', deployable: false, 'plugins-bootstrap': ['npm-ci'], overrides },
      km: { path: '../km', deployable: false, 'plugins-bootstrap': ['npm-ci'] },
    },
    plugins: PLUGINS,
  });
  assert.deepEqual(yaml.repos.bl.plugin_registry.stages['npm-ci'], { 'post-checkout': 'npm ci --prefer-offline' });
  assert.deepEqual(yaml.plugin_registry.stages['npm-ci'], { 'post-checkout': 'npm ci' });
  assert.equal(yaml.repos.km.plugin_registry.stages['npm-ci'], undefined);
});

test('each key with no new home is one output line with its source', () => {
  const { dropped } = withRepo(
    {
      update_tests: ['bl-tests'],
      'plugins-implement': ['npm-ci'],
      overrides: { plugins: { stack: { workon: 'x' } }, agent: 'claude' },
    },
    {
      title: 'Backlog',
      forge: 'github',
      updates: {},
      language_dispatch: { format: { '.md': 'prettier', '.js': 'prettier' } },
    },
  );
  assert.deepEqual(dropped, [
    'backlog.json title: dropped, backlog.yaml has no title (next/config/schemas/backlog.schema.json)',
    "backlog.json forge: dropped, the four-layer cascade and the forge key go; repo.change is the seed's GitHub group (D-83, D-84)",
    'backlog.json updates: dropped, removed with bl updates (items.md, "Not carried over")',
    'backlog.json repos.bl.update_tests: dropped, removed with bl updates (items.md, "Not carried over")',
    'backlog.json repos.bl.plugins-implement: dropped, the implement stage goes (steps.md, "The stages bl calls", D-80)',
    'backlog.json repos.bl.overrides.agent: dropped, the four-layer cascade goes (D-83)',
    'backlog.json repos.bl.overrides.plugins.stack: dropped, no stage of the repo uses it (D-83)',
    "backlog.json language_dispatch.format..js: dropped, a repo's repo.format and repo.lint call the repo's own entry point (steps.md, D-80)",
    'backlog.json plugins.npm-ci: dropped, no stage uses it (D-83)',
    'backlog.json plugins.stack: dropped, no stage uses it (D-83)',
    'backlog.json plugins.bl-tests: dropped, no stage uses it (D-83)',
    'backlog.json plugins.npm-lock: dropped, no stage uses it (D-83)',
    'backlog.json plugins.vale: dropped, no stage uses it (D-83)',
  ]);
});

test('the forge plugin is named as the forge', () => {
  const { dropped } = withRepo({}, { forge: 'github', plugins: { github: { 'change.open': 'gh pr create' } } });
  assert.ok(
    dropped.includes(
      "backlog.json plugins.github: dropped, the four-layer cascade and the forge key go; repo.change is the seed's GitHub group (D-83, D-84)",
    ),
    dropped.join('\n'),
  );
});

test('what no rule covers stops the step, naming it', () => {
  assert.throws(
    () => migrate({ ...MINIMAL, novel: 1 }),
    /backlog\.json has the key 'novel', which no migration rule names/,
  );
  assert.throws(
    () => withRepo({ novel: 1 }),
    /backlog\.json repos\.bl has the key 'novel', which no migration rule names/,
  );
  assert.throws(
    () => migrate({ ...MINIMAL, forge: 'gitlab' }),
    /forge is 'gitlab': the migration knows only the github forge/,
  );
  assert.throws(
    () => withRepo({}, { language_dispatch: { format: { '.md': ['prettier', 'vale'] } } }),
    /language_dispatch\.format\.\.md names 2 plugins; the migration takes one/,
  );
});

test(
  'on the fork, the repos are the union of backlog.json and the components, and backlog.format is prettier',
  { skip: FORK_SKIP },
  () => {
    const root = /** @type {string} */ (forkDir());
    const items = oldItems(root);
    const json = JSON.parse(readFileSync(join(root, 'backlog.json'), 'utf8'));
    const yaml = parse(backlogYaml(root, items, 'UTC').text);
    const components = items.filter((item) => item.type === 'component').map((item) => item.frontmatter.repo);
    assert.deepEqual(Object.keys(yaml.repos).sort(), [...new Set([...Object.keys(json.repos), ...components])].sort());
    for (const [repo, { path, deployable }] of Object.entries(json.repos)) {
      assert.deepEqual([yaml.repos[repo].path, yaml.repos[repo].deployable], [path, deployable], repo);
    }
    assert.equal(yaml.worktrees, json.worktrees);
    const prettier = json.plugins[json.language_dispatch.format['.md']].format;
    assert.equal(yaml.plugin_registry.stages['backlog.format'], prettier.replace('{{roostDir}}', '..'));
  },
);

test('a template variable with no new name stops the step, naming the plugin', () => {
  assert.throws(
    () => withRepo({ 'plugins-test': ['t'] }, { plugins: { t: { test: 'run {{storyId}}' } } }),
    /backlog\.json repos\.bl plugin t: the template variable \{\{storyId\}\} has no new name \(steps\.md, D-81\)/,
  );
  // A repo stage runs in the worktree, where the backlog's parent has no name.
  assert.throws(
    () => withRepo({ 'plugins-test': ['t'] }, { plugins: { t: { test: '{{roostDir}}/x' } } }),
    /the template variable \{\{roostDir\}\} has no new name/,
  );
});
