/**
 * Stage definitions and the stage runner of `next/steps/stage.js` (F-140 D4).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { ConfigurationFaults } from '../config/check.js';
import BACKLOG_SCHEMA from '../config/schemas/backlog.schema.json' with { type: 'json' };
import { record } from '../store/record.js';
import { fixture, load } from '../test/helpers/config-fixture.js';
import { createItems, engineBacklog } from '../test/helpers/engine-backlog.js';
import { git, initRepo } from '../test/helpers/git.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { stderrOf } from '../test/helpers/streams.js';
import { runBacklogStage, runStage, stageDefinitions, stageFailureSummary, stageFaults, stageGroup } from './stage.js';

/** The uTop sample's repos and stages (`utop-backlog/backlog.yaml`), and three repos that patch them. */
const REGISTRY = [
  'repos:',
  '  utop:',
  '    plugin_registry:',
  '      stages:',
  '        bl.regenerate: [go-sum]',
  '  quiet: { plugin_registry: { stages: { bl.regenerate: none } } }',
  '  inline: { plugin_registry: { stages: { bl.regenerate: { regenerate: make sum, paths: [sum] } } } }',
  '  both: { plugin_registry: { stages: { bl.regenerate: [npm-lock, go-sum] } } }',
  '  typo: { plugin_registry: { stages: { bl.regenerate: [go-summ] } } }',
  'plugin_registry:',
  '  stages:',
  '    go-sum: { regenerate: go mod tidy, paths: [go.sum] }',
  '    npm-lock: { regenerate: npm install --package-lock-only, paths: [package-lock.json] }',
  '    bl.post-checkout: npm ci',
  '',
].join('\n');

const config = () => load(fixture({ 'backlog/backlog.yaml': `color_scheme: mocha\nlanguage: en\n${REGISTRY}` }));

const GO_SUM = { regenerate: 'go mod tidy', paths: ['go.sum'] };
const NPM_LOCK = { regenerate: 'npm install --package-lock-only', paths: ['package-lock.json'] };

test('stageDefinitions gives a list by its shared definitions in order, none as [], and an inline definition as one', () => {
  const c = config();
  assert.deepEqual(stageDefinitions(c, 'utop', 'bl.regenerate'), [GO_SUM]);
  assert.deepEqual(stageDefinitions(c, 'quiet', 'bl.regenerate'), []);
  assert.deepEqual(stageDefinitions(c, 'inline', 'bl.regenerate'), [{ regenerate: 'make sum', paths: ['sum'] }]);
  assert.deepEqual(stageDefinitions(c, 'both', 'bl.regenerate'), [NPM_LOCK, GO_SUM]);
  assert.deepEqual(stageDefinitions(c, 'utop', 'bl.post-checkout'), [{ 'post-checkout': 'npm ci' }]);
});

test('a stage with no definition at the top level or the repo entry throws an error that names the repo and the stage', () => {
  const c = config();
  assert.throws(() => stageDefinitions(c, 'utop', 'bl.cleanup'), {
    message: /^repo 'utop' has no definition for the stage 'bl\.cleanup'/,
  });
  assert.throws(() => stageDefinitions(c, 'gone', 'bl.regenerate'), { message: /^repo 'gone' .*'bl\.regenerate'/ });
  assert.throws(() => stageDefinitions(c, 'typo', 'bl.regenerate'), {
    message: "repo 'typo' stage 'bl.regenerate' names 'go-summ', which is not a shared definition",
  });
  const numeric = load(
    fixture({
      'backlog/backlog.yaml':
        'color_scheme: mocha\nlanguage: en\nrepos: { r: {} }\nplugin_registry: { stages: { bl.cleanup: { cleanup: 42 } } }\n',
    }),
  );
  assert.throws(() => stageDefinitions(numeric, 'r', 'bl.cleanup'), {
    message: "repo 'r' stage 'bl.cleanup' has no command under 'cleanup' in 'bl.cleanup'",
  });
});

test("stageGroup gives a group stage's map of commands, a repo's own over the top level's, and a missing one throws", () => {
  const group = (/** @type {string} */ find) =>
    `{ change.open: open, change.find: ${find}, change.describe: describe, change.close: close }`;
  const c = load(
    fixture({
      'backlog/backlog.yaml': [
        'color_scheme: mocha',
        'language: en',
        `repos: { top: {}, own: { plugin_registry: { stages: { bl.change: ${group('own-find')} } } } }`,
        `plugin_registry: { stages: { bl.change: ${group('top-find')} } }`,
        '',
      ].join('\n'),
    }),
  );
  const commands = (/** @type {string} */ find) => ({
    'change.open': 'open',
    'change.find': find,
    'change.describe': 'describe',
    'change.close': 'close',
  });
  assert.deepEqual(stageGroup(c, 'top', 'bl.change'), commands('top-find'));
  assert.deepEqual(stageGroup(c, 'own', 'bl.change'), commands('own-find'));
  assert.throws(() => stageGroup(config(), 'utop', 'bl.change'), {
    message: /^repo 'utop' has no definition for the stage 'bl\.change'/,
  });
});

/** The fault lines of `stageFaults` on a backlog with this `backlog.yaml` tail. */
function stageFaultLines(tail) {
  const dirs = fixture({ 'backlog/backlog.yaml': `color_scheme: mocha\nlanguage: en\n${tail}` });
  const faults = stageFaults(load(dirs));
  return faults.length === 0 ? [] : new ConfigurationFaults(faults, dirs.backlogDir).message.split('\n');
}

test('stage_definitions_reject_missing_or_non_string_commands_at_load', () => {
  const single = ['bl.pre-checkout', 'bl.post-checkout', 'bl.pre-agent', 'bl.regenerate', 'bl.cleanup'];
  // Each bad command under the stage's key: missing, a number, an object; bl.test needs a map of commands.
  const bad = [
    ...single.flatMap((stage) =>
      ['{}', '{ x: 1 }', `{ ${stage.slice(3)}: 42 }`, `{ ${stage.slice(3)}: { a: b } }`].map((d) => [stage, d]),
    ),
    ['bl.test', '{}'],
    ['bl.test', '{ test: npm test }'],
    ['bl.test', '{ test: { unit: 42 } }'],
  ];
  for (const [stage, definition] of bad) {
    const key = stage.slice(3);
    const what = stage === 'bl.test' ? 'map of scope to command' : 'command';
    const message = (name) => `stage: stage '${stage}' has no ${what} under '${key}' in '${name}'`;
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
      assert.deepEqual(
        stageFaultLines(tail),
        [`backlog.yaml: ${path}: ${message(name)}`],
        `${stage} ${definition} ${tail}`,
      );
    }
  }
  // A list that names no shared definition is a fault at its entry.
  assert.deepEqual(stageFaultLines('repos: {}\nplugin_registry: { stages: { bl.cleanup: [gone] } }\n'), [
    "backlog.yaml: /plugin_registry/stages/bl.cleanup/0: stage: stage 'bl.cleanup' names 'gone', which is not a shared definition",
  ]);
  // bl.format comes from the schema's Stage entries too (F-153 D1).
  assert.deepEqual(stageFaultLines('repos: {}\nplugin_registry: { stages: { bl.format: [gone], bl.lint: none } }\n'), [
    "backlog.yaml: /plugin_registry/stages/bl.format/0: stage: stage 'bl.format' names 'gone', which is not a shared definition",
  ]);
  // A top-level fault is reported once, though each repo scope holds it.
  assert.equal(stageFaultLines('repos: { a: {}, b: {} }\nplugin_registry: { stages: { bl.cleanup: {} } }\n').length, 1);
  // The uTop sample's stages, none, an inline command and bl.test's map of commands give none.
  assert.deepEqual(stageFaultLines(`${REGISTRY.replace(/^ {2}typo:.*\n/m, '')}`), []);
  assert.deepEqual(
    stageFaultLines('repos: {}\nplugin_registry: { stages: { bl.test: { test: { unit: npm test, int: none } } } }\n'),
    [],
  );
});

test('special_stage_kinds_come_from_the_schema', () => {
  // Each bl. stage that the schema defines as a Stage is checked; bl.change and bl.notify are not.
  const stages = Object.entries(BACKLOG_SCHEMA.$defs.Stages.properties);
  const single = stages.filter(([, schema]) => schema.$ref === '#/$defs/Stage').map(([stage]) => stage);
  assert.deepEqual(
    stages.map(([stage]) => stage).filter((stage) => !single.includes(stage)),
    ['bl.change', 'bl.notify'],
  );
  for (const stage of single) {
    assert.equal(stageFaultLines(`repos: {}\nplugin_registry: { stages: { ${stage}: {} } }\n`).length, 1, stage);
  }
  const special = [
    'bl.change: { change.open: a, change.find: b, change.describe: c, change.close: d }',
    'bl.notify: { terminal: echo }',
  ];
  for (const definition of special) {
    assert.deepEqual(stageFaultLines(`repos: {}\nplugin_registry: { stages: { ${definition} } }\n`), [], definition);
  }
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
 * A backlog whose repos `a` and `b` run `bl.post-checkout`: `a` two shared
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
    `  b: { plugin_registry: { stages: { bl.post-checkout: '${line('inline')}' } } }`,
    '  a: {}',
    'plugin_registry:',
    '  stages:',
    `    one: { post-checkout: '${line('one')}' }`,
    `    two: { post-checkout: '${line('two')}; test ! -e fail || { echo "two failed in {{repo}}" >&2; exit 1; }' }`,
    '    bl.post-checkout: [one, two]',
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
  assert.deepEqual(await runStage(ctx, 'bl.post-checkout', 'post-checkout', repos), { outcome: 'success' });
  const at = (tag, r, number) =>
    `${tag} ${r.worktree_path} ${r.repo} ${r.worktree_path} f1 main${number === undefined ? '' : ` ${number}`}`;
  assert.deepEqual(readFileSync(log, 'utf8').split('\n'), [at('one', a, 12), at('two', a, 12), at('inline', b), '']);
});

test('runStage stops at the first failure and gives its repo and the note', async () => {
  const { ctx, repos, log } = await stageContext();
  const [a] = repos;
  writeFileSync(join(a.worktree_path, 'fail'), '');
  assert.deepEqual(await runStage(ctx, 'bl.post-checkout', 'post-checkout', repos), {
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
 * A backlog whose top-level `bl.format` is `format` and `bl.lint` is `lint`,
 * with a log file outside it that the commands append to.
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
    `    bl.format: ${format}`,
    `    bl.lint: ${lint}`,
    shared,
  ].join('\n');
  return { ctx: engineBacklog({}, yaml.replaceAll('LOG', log)), log };
}

test('runBacklogStage runs the top-level stage once per file, in the backlog root, with {{path}} set', async () => {
  const { ctx, log } = backlogStageContext(`'echo format "$PWD" {{path}} >> LOG'`, 'none');
  const files = ['docs/a b.md', 'roadmap.md'];
  assert.deepEqual(await runBacklogStage(ctx, 'bl.format', files), [
    { stage: 'bl.format', path: 'docs/a b.md', status: 0, note: null },
    { stage: 'bl.format', path: 'roadmap.md', status: 0, note: null },
  ]);
  assert.equal(
    readFileSync(log, 'utf8'),
    `format ${ctx.backlogDir} docs/a b.md\nformat ${ctx.backlogDir} roadmap.md\n`,
  );
});

test('runBacklogStage runs nothing for none', async () => {
  const { ctx, log } = backlogStageContext('none', 'none');
  assert.deepEqual(await runBacklogStage(ctx, 'bl.lint', ['roadmap.md']), []);
  assert.throws(() => readFileSync(log), { code: 'ENOENT' });
});

test('runBacklogStage runs each shared definition of a list; the worst status and its note win', async () => {
  const shared = [
    `    soft: { lint: 'echo soft {{path}} >> LOG; echo soft warns >&2; exit 1' }`,
    `    hard: { lint: 'echo hard {{path}} >> LOG; test {{path}} != bad.md || { echo hard fails >&2; exit 3; }' }`,
  ].join('\n');
  const { ctx, log } = backlogStageContext('none', '[soft, hard]', shared);
  assert.deepEqual(await runBacklogStage(ctx, 'bl.lint', ['good.md', 'bad.md']), [
    { stage: 'bl.lint', path: 'good.md', status: 1, note: 'soft warns' },
    { stage: 'bl.lint', path: 'bad.md', status: 3, note: 'hard fails' },
  ]);
  assert.equal(readFileSync(log, 'utf8'), 'soft good.md\nhard good.md\nsoft bad.md\nhard bad.md\n');
});

test('runBacklogStage gives a non-zero exit with its note, and goes on to the next file', async () => {
  const { ctx } = backlogStageContext(`'echo {{path}} is not formatted >&2; exit 2'`, 'none');
  assert.deepEqual(await runBacklogStage(ctx, 'bl.format', ['a.md', 'b.md']), [
    { stage: 'bl.format', path: 'a.md', status: 2, note: 'a.md is not formatted' },
    { stage: 'bl.format', path: 'b.md', status: 2, note: 'b.md is not formatted' },
  ]);
});

test('runBacklogStage gives a command that is not found as a result with status 127 and its stderr line', async () => {
  const { ctx } = backlogStageContext('none', 'no-such-linter-xyz {{path}}');
  const [result, ...rest] = await runBacklogStage(ctx, 'bl.lint', ['a.md', 'b.md']);
  assert.equal(rest.length, 1);
  assert.equal(result.status, 127);
  assert.match(/** @type {string} */ (result.note), /no-such-linter-xyz.*not found/);
});
