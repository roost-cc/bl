/**
 * Stage definitions and the stage runner of `next/steps/stage.js`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { stringify } from 'yaml';
import { REPO_STAGES, stageKey } from '../config/check.js';
import BACKLOG_SCHEMA from '../config/schemas/backlog.schema.json' with { type: 'json' };
import { record } from '../store/record.js';
import { fixture, load, rawFixture } from '../test/helpers/config-fixture.js';
import { createItems, engineBacklog } from '../test/helpers/engine-backlog.js';
import { withEnv } from '../test/helpers/env.js';
import { assertFaults, faultFacts, shownFaults } from '../test/helpers/faults.js';
import { git, initRepo } from '../test/helpers/git.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { stderrOf } from '../test/helpers/streams.js';
import {
  repoCommands,
  runBacklogStage,
  runStage,
  stageDefinitions,
  stageFailureSummary,
  stageFaults,
  stageGroup,
} from './stage.js';

/** The uTop sample's repos and stages (`utop-backlog/backlog.yaml`), and three repos that patch them. */
const REGISTRY = [
  'repos:',
  '  utop:',
  '    plugin_registry:',
  '      stages:',
  '        repo.regenerate: [go-sum]',
  '  quiet: { plugin_registry: { stages: { repo.regenerate: none } } }',
  '  inline: { plugin_registry: { stages: { repo.regenerate: { regenerate: make sum, paths: [sum] } } } }',
  '  both: { plugin_registry: { stages: { repo.regenerate: [npm-lock, go-sum] } } }',
  '  typo: { plugin_registry: { stages: { repo.regenerate: [go-summ] } } }',
  'plugin_registry:',
  '  stages:',
  '    go-sum: { regenerate: go mod tidy, paths: [go.sum] }',
  '    npm-lock: { regenerate: npm install --package-lock-only, paths: [package-lock.json] }',
  '    repo.post-checkout: npm ci',
  '',
].join('\n');

const config = () => load(fixture({ 'backlog/backlog.yaml': `color_scheme: mocha\nlanguage: en\n${REGISTRY}` }));

const GO_SUM = { regenerate: 'go mod tidy', paths: ['go.sum'] };
const NPM_LOCK = { regenerate: 'npm install --package-lock-only', paths: ['package-lock.json'] };

test('stageDefinitions gives a list by its shared definitions in order, none as [], and an inline definition as one', () => {
  const c = config();
  assert.deepEqual(stageDefinitions(c, 'utop', 'repo.regenerate'), [GO_SUM]);
  assert.deepEqual(stageDefinitions(c, 'quiet', 'repo.regenerate'), []);
  assert.deepEqual(stageDefinitions(c, 'inline', 'repo.regenerate'), [{ regenerate: 'make sum', paths: ['sum'] }]);
  assert.deepEqual(stageDefinitions(c, 'both', 'repo.regenerate'), [NPM_LOCK, GO_SUM]);
  assert.deepEqual(stageDefinitions(c, 'utop', 'repo.post-checkout'), [{ 'post-checkout': 'npm ci' }]);
});

test('a stage of a repo that is not configured, or a definition with no command, throws an error that names the repo and the stage', () => {
  const c = config();
  assert.throws(() => stageDefinitions(c, 'gone', 'repo.regenerate'), {
    message:
      "repo 'gone' has no definition for the stage 'repo.regenerate' (a command, a list of shared definitions, or none)",
  });
  assert.throws(() => stageDefinitions(c, 'typo', 'repo.regenerate'), {
    message: "repo 'typo' stage 'repo.regenerate' names 'go-summ', which is not a shared definition",
  });
  const numeric = load(
    fixture({
      'backlog/backlog.yaml':
        'color_scheme: mocha\nlanguage: en\nrepos: { r: {} }\nplugin_registry: { stages: { repo.cleanup: { cleanup: 42 } } }\n',
    }),
  );
  assert.throws(() => stageDefinitions(numeric, 'r', 'repo.cleanup'), {
    message: "repo 'r' stage 'repo.cleanup' has no command under 'cleanup' in 'repo.cleanup'",
  });
});

test("stageGroup gives a group stage's map of commands, a repo's own over the top level's, null for none, and a missing one throws", () => {
  const group = (/** @type {string} */ find) =>
    `{ change.open: open, change.find: ${find}, change.describe: describe, change.close: close, change.body_limit: 9 }`;
  const c = load(
    fixture({
      'backlog/backlog.yaml': [
        'color_scheme: mocha',
        'language: en',
        'repos:',
        '  top: {}',
        `  own: { plugin_registry: { stages: { repo.change: ${group('own-find')} } } }`,
        '  bare: { plugin_registry: { stages: { repo.change: none } } }',
        `plugin_registry: { stages: { repo.change: ${group('top-find')} } }`,
        '',
      ].join('\n'),
    }),
  );
  const commands = (/** @type {string} */ find) => ({
    'change.open': 'open',
    'change.find': find,
    'change.describe': 'describe',
    'change.close': 'close',
    'change.body_limit': 9,
  });
  assert.deepEqual(stageGroup(c, 'top', 'repo.change'), commands('top-find'));
  assert.deepEqual(stageGroup(c, 'own', 'repo.change'), commands('own-find'));
  assert.equal(stageGroup(c, 'bare', 'repo.change'), null);
  assert.throws(() => stageGroup(config(), 'gone', 'repo.change'), {
    message: /^repo 'gone' has no definition for the stage 'repo\.change'/,
  });
});

test("repoCommands gives a repo's test scopes in the order of the file, and its format and lint commands", () => {
  const stages = {
    'repo.test': { test: { unit: 'run-unit', integration: 'run-integration', all: 'run-all' } },
    'repo.format': 'run-format',
    'repo.lint': 'run-lint',
  };
  const yaml = stringify({ color_scheme: 'mocha', language: 'en', repos: { r: { plugin_registry: { stages } } } });
  assert.deepEqual(repoCommands(load(fixture({ 'backlog/backlog.yaml': yaml })), 'r'), {
    tests: [
      { scope: 'unit', lines: ['run-unit'] },
      { scope: 'integration', lines: ['run-integration'] },
      { scope: 'all', lines: ['run-all'] },
    ],
    format: [{ lines: ['run-format'] }],
    lint: [{ lines: ['run-lint'] }],
  });
});

// A multi-line command (a YAML `|` block) gives one entry per line, with no empty last line, and a
// `{{name}}` stays as the configuration writes it, in each of the three stages.
test('repoCommands gives a multi-line command as its lines and a {{name}} unfilled, for test, format and lint', () => {
  const COMMANDS = { named: 'npm test -- {{worktree_path}}', 'multi-line': 'npm run a\n  --flag\nnpm run b\n' };
  for (const stage of ['repo.test', 'repo.format', 'repo.lint']) {
    for (const [shape, command] of Object.entries(COMMANDS)) {
      const value = stage === 'repo.test' ? { test: { unit: command } } : command;
      const stages = { [stage]: value };
      const yaml = stringify({ color_scheme: 'mocha', language: 'en', repos: { r: { plugin_registry: { stages } } } });
      const c = load(fixture({ 'backlog/backlog.yaml': yaml }));
      const lines = shape === 'named' ? [command] : ['npm run a', '  --flag', 'npm run b'];
      const { tests, format, lint } = repoCommands(c, 'r');
      const got = { 'repo.test': tests, 'repo.format': format, 'repo.lint': lint }[stage];
      assert.deepEqual(got, [stage === 'repo.test' ? { scope: 'unit', lines } : { lines }], `${stage} ${shape}`);
    }
  }
});

test('repoCommands gives the scopes of a list of shared definitions in list order, [] for none, and a none command as none', () => {
  const c = load(
    fixture({
      'backlog/backlog.yaml': [
        'color_scheme: mocha',
        'language: en',
        'repos:',
        '  r:',
        '    plugin_registry:',
        '      stages:',
        '        repo.test: [go-tests, js-tests]',
        '        repo.lint: [vet, eslint]',
        'plugin_registry:',
        '  stages:',
        '    go-tests: { test: { unit: go test ./..., e2e: none } }',
        '    js-tests: { test: { int: npm run test:int } }',
        '    vet: { lint: go vet ./... }',
        '    eslint: { lint: npm run lint }',
        '',
      ].join('\n'),
    }),
  );
  assert.deepEqual(repoCommands(c, 'r'), {
    tests: [
      { scope: 'unit', lines: ['go test ./...'] },
      { scope: 'e2e', lines: ['none'] },
      { scope: 'int', lines: ['npm run test:int'] },
    ],
    format: [],
    lint: [{ lines: ['go vet ./...'] }, { lines: ['npm run lint'] }],
  });
});

// repoCommands reads four layers: the shop's top level, the shop's repo entry, the operator's top
// level and the operator's repo entry. A later layer wins for each key, a map merges key by key,
// and a list replaces the value below it whole.
test("repoCommands merges a repo's commands over the shop's and the operator's top level and repo entry", () => {
  const HEAD = 'color_scheme: mocha\nlanguage: en\n';
  const stages = (/** @type {string} */ s) => `plugin_registry: { stages: { ${s} } }`;
  const entry = (/** @type {string} */ s) => `repos: { web: { ${stages(s)} } }`;
  const lines = (/** @type {string} */ command) => ({ lines: [command] });
  for (const [name, shop, operator, key, want] of /** @type {const} */ ([
    [
      'a map merges key by key over the shop top level and entry',
      `${stages('repo.test: { test: { unit: top-unit } }')}\n${entry('repo.test: { test: { e2e: entry-e2e } }')}`,
      undefined,
      'tests',
      [
        { scope: 'unit', lines: ['top-unit'] },
        { scope: 'e2e', lines: ['entry-e2e'] },
      ],
    ],
    [
      'the operator top level wins over the shop entry',
      entry('repo.lint: shop-lint'),
      stages('repo.lint: op-lint'),
      'lint',
      [lines('op-lint')],
    ],
    [
      'the operator entry wins over the operator top level',
      `${stages('repo.format: shop-top')}\n${entry('repo.format: shop-entry')}`,
      `${stages('repo.format: op-top')}\n${entry('repo.format: op-entry')}`,
      'format',
      [lines('op-entry')],
    ],
    [
      'a list replaces the value below it whole',
      `${stages('fa: { lint: lint-a }, fb: { lint: lint-b }')}\n${entry('repo.lint: [fa, fb]')}`,
      entry('repo.lint: [fb]'),
      'lint',
      [lines('lint-b')],
    ],
  ])) {
    const files = { 'backlog/backlog.yaml': `${HEAD}${shop}\n` };
    if (operator) files['.config/bl/config.yaml'] = `${operator}\n`;
    assert.deepEqual(repoCommands(load(fixture(files)), 'web')[key], want, name);
  }
});

/** The faults of `stageFaults` on the fixture `dirs`, as the report shows them. */
function faultsOf(/** @type {{ home: string, backlogDir: string, operatorDir: string }} */ dirs) {
  // The report names a file under $HOME as `~/…`.
  return withEnv({ HOME: dirs.home }, () => shownFaults(stageFaults(load(dirs)), dirs.backlogDir));
}

/** The faults of `stageFaults` on the fixture `dirs`, each as `<file>: <path>: <rule>`. */
const faultLinesOf = (/** @type {{ home: string, backlogDir: string, operatorDir: string }} */ dirs) =>
  faultFacts(faultsOf(dirs));

/** The faults of `stageFaults` on a backlog with this `backlog.yaml` tail. */
const stageFaultsOf = (/** @type {string} */ tail) =>
  faultsOf(fixture({ 'backlog/backlog.yaml': `color_scheme: mocha\nlanguage: en\n${tail}` }));

/** The faults of `stageFaults` on a backlog with this `backlog.yaml` tail, as `<file>: <path>: <rule>`. */
const stageFaultLines = (/** @type {string} */ tail) => faultFacts(stageFaultsOf(tail));

test('stage_definitions_reject_missing_or_non_string_commands_at_load', () => {
  // Each repo stage that holds one command: not repo.test's map, nor the repo.change group.
  const single = REPO_STAGES.filter((stage) => !['repo.test', 'repo.change'].includes(stage));
  // Each bad command under the stage's key: missing, a number, an object; repo.test needs a map of commands.
  const bad = [
    ...single.flatMap((stage) =>
      ['{}', '{ x: 1 }', `{ ${stageKey(stage)}: 42 }`, `{ ${stageKey(stage)}: { a: b } }`].map((d) => [stage, d]),
    ),
    ['repo.test', '{}'],
    ['repo.test', '{ test: npm test }'],
    ['repo.test', '{ test: { unit: 42 } }'],
    ['repo.test', '{ test: {} }'],
  ];
  for (const [stage, definition] of bad) {
    const key = stageKey(stage);
    // An inline and a shared definition, at the top level and in a repo entry.
    const cases = [
      [
        `repos: {}\nplugin_registry: { stages: { ${stage}: ${definition} } }\n`,
        `/plugin_registry/stages/${stage}/${key}`,
        stage,
      ],
      [
        `repos: {}\nplugin_registry: { stages: { ${stage}: [s], s: ${definition} } }\n`,
        `/plugin_registry/stages/s/${key}`,
        's',
      ],
      [
        `repos: { r: { plugin_registry: { stages: { ${stage}: ${definition} } } } }\n`,
        `/repos/r/plugin_registry/stages/${stage}/${key}`,
        stage,
      ],
      [
        `repos: { r: { plugin_registry: { stages: { ${stage}: [s], s: ${definition} } } } }\n`,
        `/repos/r/plugin_registry/stages/s/${key}`,
        's',
      ],
    ];
    for (const [tail, path, name] of cases) {
      const what = `${stage} ${definition} ${tail}`;
      // The message names the stage and the definition that lacks its command.
      assertFaults(stageFaultsOf(tail), [[`backlog.yaml: ${path}: stage`, `'${stage}'`, `'${name}'`]], what);
    }
  }
  /**
   * The one fault of a list entry that is not a shared definition, and the name it gives.
   * @param {string} tail
   * @param {string} stage
   * @param {string} named
   */
  const notShared = (tail, stage, named) =>
    assertFaults(
      stageFaultsOf(tail),
      [[`backlog.yaml: /plugin_registry/stages/${stage}/0: stage`, `'${named}'`]],
      named,
    );
  // A list that names no shared definition is a fault at its entry.
  notShared('repos: {}\nplugin_registry: { stages: { repo.cleanup: [gone] } }\n', 'repo.cleanup', 'gone');
  // A list that names a stage under a reserved prefix is a fault, though the stage is defined.
  for (const named of ['repo.cleanup', 'backlog.lint']) {
    notShared(
      `repos: {}\nplugin_registry: { stages: { repo.regenerate: [${named}], repo.cleanup: none, backlog.lint: none } }\n`,
      'repo.regenerate',
      named,
    );
  }
  // backlog.format comes from the schema's Stage entries too.
  notShared(
    'repos: {}\nplugin_registry: { stages: { backlog.format: [gone], backlog.lint: none } }\n',
    'backlog.format',
    'gone',
  );
  // A top-level fault is reported once, though each repo scope holds it.
  assert.equal(
    stageFaultLines('repos: { a: {}, b: {} }\nplugin_registry: { stages: { repo.cleanup: {} } }\n').length,
    1,
  );
  // The uTop sample's stages, none, an inline command and repo.test's map of commands give none.
  assert.deepEqual(stageFaultLines(`${REGISTRY.replace(/^ {2}typo:.*\n/m, '')}`), []);
  assert.deepEqual(
    stageFaultLines('repos: {}\nplugin_registry: { stages: { repo.test: { test: { unit: npm test, int: none } } } }\n'),
    [],
  );
});

// An empty list would run nothing and skip every check; `none` says that a stage runs nothing.
test('start_rejects_empty_repo_test_list: an empty list is a fault and a crash for every single-command stage', () => {
  const singles = Object.entries(BACKLOG_SCHEMA.$defs.Stages.properties)
    .filter(([, schema]) => schema.$ref === '#/$defs/Stage')
    .map(([stage]) => stage);
  assert.ok(singles.includes('repo.test') && singles.includes('backlog.format'));
  for (const stage of singles) {
    const message = `stage '${stage}' has an empty list; write none to run nothing`;
    const cases = [[`repos: {}\nplugin_registry: { stages: { ${stage}: [] } }\n`, `/plugin_registry/stages/${stage}`]];
    if (stage.startsWith('repo.')) {
      cases.push([
        `repos: { r: { plugin_registry: { stages: { ${stage}: [] } } } }\n`,
        `/repos/r/plugin_registry/stages/${stage}`,
      ]);
      // The run refuses it too, with the same problem.
      const c = load(fixture({ 'backlog/backlog.yaml': `color_scheme: mocha\nlanguage: en\n${cases[1][0]}` }));
      assert.throws(() => stageDefinitions(c, 'r', stage), { message: `repo 'r' ${message}` }, stage);
    }
    for (const [tail, path] of cases) {
      const faults = stageFaultsOf(tail);
      assert.deepEqual(faultFacts(faults), [`backlog.yaml: ${path}: stage`], `${stage} ${tail}`);
      // The message tells the operator to write none.
      assert.match(faults[0].message, /\bnone\b/, `${stage} ${tail}`);
    }
  }
  // none stays the way to run nothing.
  assert.deepEqual(stageFaultLines('repos: {}\nplugin_registry: { stages: { repo.test: none } }\n'), []);
});

test('special_stage_kinds_come_from_the_schema', () => {
  // Each named stage that the schema defines as a Stage is checked;
  // repo.change and the notify.<channel> channels (a pattern, not a
  // name) are not.
  const stages = Object.entries(BACKLOG_SCHEMA.$defs.Stages.properties);
  const single = stages.filter(([, schema]) => schema.$ref === '#/$defs/Stage').map(([stage]) => stage);
  assert.deepEqual(
    stages.map(([stage]) => stage).filter((stage) => !single.includes(stage)),
    ['repo.change'],
  );
  for (const stage of single) {
    assert.equal(stageFaultLines(`repos: {}\nplugin_registry: { stages: { ${stage}: {} } }\n`).length, 1, stage);
  }
  const special = [
    'repo.change: { change.open: a, change.find: b, change.describe: c, change.close: d, change.body_limit: 9 }',
    'notify.terminal: echo',
  ];
  for (const definition of special) {
    assert.deepEqual(stageFaultLines(`repos: {}\nplugin_registry: { stages: { ${definition} } }\n`), [], definition);
  }
});

/** The stage lines of a raw `backlog.yaml` (`rawFixture`): the backlog stages, then `lines`. */
const rawStages = (/** @type {string[]} */ lines) => [
  'plugin_registry:',
  '  stages:',
  '    backlog.format: none',
  '    backlog.lint: none',
  ...lines.map((l) => `    ${l}`),
];

/** Each repo stage but `omit`, as `<stage>: none` lines. */
const noneBut = (/** @type {string} */ omit) =>
  REPO_STAGES.filter((stage) => stage !== omit).map((stage) => `${stage}: none`);

/** The fault of a repo that cannot resolve `stage`, at `where`: its path names the repo and the stage. */
const missing = (/** @type {string} */ where, /** @type {string} */ repo, /** @type {string} */ stage) =>
  `${where}: /repos/${repo}/plugin_registry/stages/${stage}: stage`;

test('every_repo_resolves_every_repo_stage: a repo with no definition of one is a fault at its entry', () => {
  const TOP = 'color_scheme: mocha\nlanguage: en\nworktrees: worktrees\ntime_zone: UTC\n';
  const entry = (/** @type {string} */ name, /** @type {string[]} */ stages) =>
    `  ${name}: { path: ${name}, deployable: false, public: false, plugin_registry: { stages: { ${stages.join(', ')} } } }`;
  // The repo app defines every repo stage but repo.lint, and no layer defines it.
  assert.deepEqual(
    faultLinesOf(rawFixture([TOP, 'repos:', entry('app', noneBut('repo.lint')), ...rawStages([]), ''].join('\n'))),
    [missing('backlog.yaml', 'app', 'repo.lint')],
  );
  // An entry with no plugin_registry: one fault per repo stage, each at the entry's path (the report sorts them).
  assert.deepEqual(
    faultLinesOf(
      rawFixture(
        [TOP, 'repos: { bare: { path: bare, deployable: false, public: false } }', ...rawStages([]), ''].join('\n'),
      ),
    ),
    REPO_STAGES.map((stage) => missing('backlog.yaml', 'bare', stage)).sort(),
  );
  // A repo that only the operator's file names: the fault is in that file.
  const operator = rawFixture([TOP, 'repos: {}', ...rawStages(noneBut('repo.lint')), ''].join('\n'));
  mkdirSync(operator.operatorDir, { recursive: true });
  writeFileSync(
    join(operator.operatorDir, 'config.yaml'),
    'repos: { mine: { path: mine, deployable: false, public: false } }\n',
  );
  assert.deepEqual(faultLinesOf(operator), [missing('~/.config/bl/config.yaml', 'mine', 'repo.lint')]);
  // A top-level repo.lint: none covers every repo; a repo entry's command overrides it for that repo.
  const covered = rawFixture(
    [
      TOP,
      'repos:',
      entry('app', ["repo.lint: 'npm run lint'"]),
      '  web: { path: web, deployable: false, public: false }',
      ...rawStages([...noneBut('repo.lint'), 'repo.lint: none']),
      '',
    ].join('\n'),
  );
  assert.deepEqual(faultLinesOf(covered), []);
  const c = load(covered);
  assert.deepEqual(stageDefinitions(c, 'app', 'repo.lint'), [{ lint: 'npm run lint' }]);
  assert.deepEqual(stageDefinitions(c, 'web', 'repo.lint'), []);
  // A backlog with no repo and no repo stage has nothing to resolve.
  assert.deepEqual(faultLinesOf(rawFixture([TOP, 'repos: {}', ...rawStages([]), ''].join('\n'))), []);
});

/**
 * A git repo with a worktree on `f1`, as the repo context of `name`.
 * @param {string} root
 * @param {string} name
 */
function repoContext(root, name) {
  const repo_path = join(root, name);
  mkdirSync(repo_path);
  initRepo(repo_path);
  git(repo_path, 'commit', '-q', '--allow-empty', '-m', 'init');
  const worktree_path = join(root, `${name}-f1`);
  git(repo_path, 'worktree', 'add', '-q', '-b', 'f1', worktree_path);
  return { repo: name, repo_path, worktree_path, branch: 'f1', base: 'main' };
}

/**
 * A backlog whose repos `a` and `b` run `repo.post-checkout`: `a` two shared
 * definitions, `b` its own inline command. Each appends a line to `log` with
 * its working directory and the view's names; `two` fails in a worktree that
 * holds a file `fail`.
 */
async function stageContext() {
  const root = mkTempDir('bl-stage-');
  const log = join(root, 'log');
  const line = (tag) => `echo ${tag} "$PWD" {{repo}} {{worktree_path}} {{branch}} {{base}} {{change.number}} >> ${log}`;
  const yaml = [
    'repos:',
    `  b: { plugin_registry: { stages: { repo.post-checkout: '${line('inline')}' } } }`,
    '  a: {}',
    'plugin_registry:',
    '  stages:',
    `    one: { post-checkout: '${line('one')}' }`,
    `    two: { post-checkout: '${line('two')}; test ! -e fail || { echo "two failed in {{repo}}" >&2; exit 1; }' }`,
    '    repo.post-checkout: [one, two]',
    '',
  ].join('\n');
  const ctx = engineBacklog({}, yaml);
  const changes = { a: { number: 12, url: 'https://forge/a/12' } };
  await createItems(ctx, [{ type: 'feature', state: { status: 'draft', run: 'idle', changes } }]);
  const repos = [repoContext(root, 'a'), repoContext(root, 'b')];
  const stepCtx = { ...ctx, id: 'F-1', type: 'feature', box: 'prepare', record: record(ctx, 'F-1') };
  return { ctx: stepCtx, repos, log };
}

test("failure_summary_keeps_stream_boundary: stdout's last line and stderr's first stay apart", () => {
  for (const [what, stdout, stderr, lines] of [
    ['stdout with no final newline', 'setup', 'not ok 1 - test failed\n', ['setup', 'not ok 1 - test failed']],
    ['stdout with a final newline', 'setup\n', 'not ok 1 - test failed\n', ['setup', 'not ok 1 - test failed']],
    ['empty stdout', '', 'not ok 1 - test failed\n', ['not ok 1 - test failed']],
    ['empty stderr, stdout with no final newline', 'not ok 1 - test failed', '', ['not ok 1 - test failed']],
    ['empty stderr, stdout with a final newline', 'not ok 1 - test failed\n', '', ['not ok 1 - test failed']],
  ]) {
    /** @type {string[]} */
    const blocks = [];
    const ctx = /** @type {any} */ ({
      box: 'test',
      record: { unit: 'S-1' },
      stage: (/** @type {(w: any) => void} */ fn) =>
        fn({ change: (/** @type {string} */ _, block) => blocks.push(block) }),
    });
    stderrOf(() => stageFailureSummary(ctx, 'web', 'npm test', { stdout, stderr, code: 1 }));
    const [block] = blocks;
    // The excerpt holds the marker's line, whole, with the lines before it.
    assert.match(block, /Failure excerpt:\n\n```text\n(?:.*\n)*not ok 1 - test failed\n```/, what);
    assert.ok(block.endsWith(`Last 80 lines:\n\n\`\`\`text\n${lines.join('\n')}\n\`\`\``), `${what}:\n${block}`);
  }
});

test('runStage runs each definition in each worktree in order, with the repo context and change filled', async () => {
  const { ctx, repos, log } = await stageContext();
  const [a, b] = repos;
  assert.deepEqual(await runStage(ctx, 'repo.post-checkout', 'post-checkout', repos), { outcome: 'success' });
  const at = (tag, r, number) =>
    `${tag} ${r.worktree_path} ${r.repo} ${r.worktree_path} f1 main${number === undefined ? '' : ` ${number}`}`;
  assert.deepEqual(readFileSync(log, 'utf8').split('\n'), [at('one', a, 12), at('two', a, 12), at('inline', b), '']);
});

test('runStage stops at the first failure and gives its repo and the note', async () => {
  const { ctx, repos, log } = await stageContext();
  const [a] = repos;
  writeFileSync(join(a.worktree_path, 'fail'), '');
  assert.deepEqual(await runStage(ctx, 'repo.post-checkout', 'post-checkout', repos), {
    outcome: 'failure',
    repo: 'a',
    note: 'two failed in a',
  });
  assert.deepEqual(
    readFileSync(log, 'utf8')
      .split('\n')
      .map((l) => l.split(' ')[0]),
    ['one', 'two', ''],
  );
});

/**
 * A backlog whose top-level `backlog.format` is `format` and
 * `backlog.lint` is `lint`, with a log file outside it that the commands
 * append to.
 * @param {string} format
 * @param {string} lint
 * @param {string} [shared]  more lines under `stages`
 */
function backlogStageContext(format, lint, shared = '') {
  const log = join(mkTempDir('bl-backlog-stage-'), 'log');
  const yaml = [
    'repos: {}',
    'plugin_registry:',
    '  stages:',
    `    backlog.format: ${format}`,
    `    backlog.lint: ${lint}`,
    shared,
  ].join('\n');
  return { ctx: engineBacklog({}, yaml.replaceAll('LOG', log)), log };
}

test('runBacklogStage runs the top-level stage once per file, in the backlog root, with {{path}} set', async () => {
  const { ctx, log } = backlogStageContext(`'echo format "$PWD" {{path}} >> LOG'`, 'none');
  const files = ['docs/a b.md', 'roadmap.md'];
  assert.deepEqual(await runBacklogStage(ctx, 'backlog.format', files), [
    { stage: 'backlog.format', path: 'docs/a b.md', status: 0, note: null },
    { stage: 'backlog.format', path: 'roadmap.md', status: 0, note: null },
  ]);
  assert.equal(
    readFileSync(log, 'utf8'),
    `format ${ctx.backlogDir} docs/a b.md\nformat ${ctx.backlogDir} roadmap.md\n`,
  );
});

test('runBacklogStage runs nothing for none', async () => {
  const { ctx, log } = backlogStageContext('none', 'none');
  assert.deepEqual(await runBacklogStage(ctx, 'backlog.lint', ['roadmap.md']), []);
  assert.throws(() => readFileSync(log), { code: 'ENOENT' });
});

test('runBacklogStage runs each shared definition of a list; the worst status and its note win', async () => {
  const shared = [
    `    soft: { lint: 'echo soft {{path}} >> LOG; echo soft warns >&2; exit 1' }`,
    `    hard: { lint: 'echo hard {{path}} >> LOG; test {{path}} != bad.md || { echo hard fails >&2; exit 3; }' }`,
  ].join('\n');
  const { ctx, log } = backlogStageContext('none', '[soft, hard]', shared);
  assert.deepEqual(await runBacklogStage(ctx, 'backlog.lint', ['good.md', 'bad.md']), [
    { stage: 'backlog.lint', path: 'good.md', status: 1, note: 'soft warns' },
    { stage: 'backlog.lint', path: 'bad.md', status: 3, note: 'hard fails' },
  ]);
  assert.equal(readFileSync(log, 'utf8'), 'soft good.md\nhard good.md\nsoft bad.md\nhard bad.md\n');
});

test('runBacklogStage gives a non-zero exit with its note, and goes on to the next file', async () => {
  const { ctx } = backlogStageContext(`'echo {{path}} is not formatted >&2; exit 2'`, 'none');
  assert.deepEqual(await runBacklogStage(ctx, 'backlog.format', ['a.md', 'b.md']), [
    { stage: 'backlog.format', path: 'a.md', status: 2, note: 'a.md is not formatted' },
    { stage: 'backlog.format', path: 'b.md', status: 2, note: 'b.md is not formatted' },
  ]);
});

test('runBacklogStage gives a command that is not found as a result with status 127 and its stderr line', async () => {
  const { ctx } = backlogStageContext('none', 'no-such-linter-xyz {{path}}');
  const [result, ...rest] = await runBacklogStage(ctx, 'backlog.lint', ['a.md', 'b.md']);
  assert.equal(rest.length, 1);
  assert.equal(result.status, 127);
  assert.match(/** @type {string} */ (result.note), /no-such-linter-xyz.*not found/);
});
