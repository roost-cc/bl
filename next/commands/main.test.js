/**
 * The process start of `bl-next` (F-136 D8, F-138 D3): `next/bin/bl-next` run
 * on fixture backlogs, with `BL_BACKLOG_DIR`, `HOME` and `XDG_CONFIG_HOME` set
 * to fixture directories.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { delimiter, dirname, join } from 'path';
import { fileURLToPath } from 'url';
import {
  ALERTS,
  ALERTS_PATH,
  BACKLOG_PATH,
  itemStatusLines,
  TEMPLATES,
  TEMPLATES_PATH,
  withRequiredKeys,
} from '../test/helpers/config-fixture.js';
import { createItems } from '../test/helpers/engine-backlog.js';
import { withEnv } from '../test/helpers/env.js';
import { fakeAgent, fakeAgentPath } from '../test/helpers/fake-agent.js';
import { fakeTmux, renamedTitles } from '../test/helpers/fake-tmux.js';
import { git } from '../test/helpers/git.js';
import { spawnToFiles } from '../test/helpers/spawn-files.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { blNextEnv, MOCHA, utopBacklog } from '../test/helpers/utop-backlog.js';
import { withRecorder } from '../lib/command-history.js';
import { commandLines, historyLineFaults, itemHistory, itemLogs, readHistory } from '../store/history.js';
import { itemDir } from '../store/items.js';
import { storeWrite } from '../store/write.js';
import { TMUX_TIMEOUT_MS } from './tab-title.js';

const BL_NEXT = fileURLToPath(new URL('../bin/bl-next', import.meta.url));
const MOCHA_FILE = 'backlog/config/color-schemes/mocha.yaml';
const FLOW_SET_FILE = 'backlog/config/flows/flow-set.yaml';
const FLOW_SET = 'max_box_visits: 20\ngate_recheck_minutes: 15\n';

/**
 * Run `bl-next` in a fresh home with `files` written under it; the backlog is
 * `<home>/backlog`, the operator's directory `<home>/.config/bl`. It runs
 * outside tmux unless `env` sets `TMUX`, so it never renames a real window.
 * @param {Record<string, string>} files  path under the home → text
 * @param {{ backlog?: boolean, argv?: string[], env?: Record<string, string|undefined>, bin?: string }} [opts]
 *   `backlog: false` leaves BL_BACKLOG_DIR unset; `argv` are the arguments;
 *   `env` adds to or (undefined) removes from the environment; `bin` is the
 *   script to run, `bl-next` by default
 */
async function runBlNext(files, { backlog = true, argv = [], env: extra = {}, bin = BL_NEXT } = {}) {
  const home = mkTempDir('bl-main-');
  // Every fixture backlog names the color scheme `mocha`, which the start check needs (D8), and
  // has a flow set with its two settings, which the flow set needs (F-139 D4), and the alert
  // routing (F-140 D2), and a template file for its language (F-140 D9), and its backlog.yaml
  // has the backlog stages it does not set (F-153 Decision A2).
  const defaults = {
    [MOCHA_FILE]: MOCHA,
    [FLOW_SET_FILE]: FLOW_SET,
    [ALERTS_PATH]: ALERTS,
    [TEMPLATES_PATH]: TEMPLATES,
  };
  for (const [path, text] of Object.entries({ ...defaults, ...files })) {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    writeFileSync(join(home, path), path === BACKLOG_PATH ? withRequiredKeys(text) : text);
  }
  return blNextIn(home, { backlog, argv, env: extra, bin });
}

/**
 * Run `bl-next` as `runBlNext` does, in the home `home` as it is: its backlog is `<home>/backlog`.
 * @param {string} home
 * @param {{ backlog?: boolean, argv?: string[], env?: Record<string, string|undefined>, bin?: string,
 *   timeout?: number }} [opts]  `timeout`: the ms after which SIGKILL ends the child
 *   (bl-next handles SIGTERM on its event loop, which a runaway cycle can starve)
 */
async function blNextIn(home, { backlog = true, argv = [], env: extra = {}, bin = BL_NEXT, timeout } = {}) {
  const env = blNextEnv(home, { BL_BACKLOG_DIR: backlog ? join(home, 'backlog') : undefined, ...extra });
  return spawnToFiles(process.execPath, [bin, ...argv], { cwd: home, env, timeout, killSignal: 'SIGKILL' }).closed;
}

/**
 * Run `bl-next` as `runBlNext` does, under a fake tmux with window `@7`;
 * resolve with its exit status and the titles it set.
 * @param {Record<string, string>} files
 * @param {{ backlog?: boolean, argv?: string[], env?: Record<string, string|undefined> }} [opts]
 */
async function runUnderFakeTmux(files, { env = {}, ...opts } = {}) {
  const fake = fakeTmux();
  const tmuxEnv = {
    PATH: `${fake.dir}${delimiter}${process.env.PATH}`,
    TMUX: '/tmp/tmux-fake,1,0',
    BL_TMUX_WINDOW_ID: '@7',
  };
  const { status } = await runBlNext(files, { ...opts, env: { ...tmuxEnv, ...env } });
  return { status, calls: fake.calls(), titles: renamedTitles(fake.calls()) };
}

const ADDITIONAL = 'additionalProperties: must NOT have additional properties';
/** The last line of a configuration fault report (D-423). */
const DOES_NOT_LOAD = 'bl-next: the configuration does not load; bl-validate checks it\n';
const BACKLOG = 'color_scheme: mocha\nlanguage: en\nrepos: {}\n';

test('bl-next exits 1 on an unknown top-level key in backlog.yaml, with one line that names it', async () => {
  const { status, stdout, stderr, error } = await runBlNext({
    'backlog/backlog.yaml': 'color_scheme: mocha\nlanguage: en\nrepos: {}\nsigning_kye: x\n',
  });
  assert.equal(error, null);
  assert.equal(stderr, `backlog.yaml: /signing_kye: ${ADDITIONAL}\n${DOES_NOT_LOAD}`);
  assert.equal(status, 1);
  assert.equal(stdout, '');
});

test("bl-next exits 1 on a bad key under repos.utop of the operator's config.yaml, and names that file", async () => {
  const { status, stderr } = await runBlNext({
    'backlog/backlog.yaml': 'color_scheme: mocha\nlanguage: en\nrepos:\n  utop: {}\n',
    '.config/bl/config.yaml': 'repos:\n  utop:\n    signing_kye: x\n',
  });
  assert.equal(stderr, `~/.config/bl/config.yaml: /repos/utop/signing_kye: ${ADDITIONAL}\n${DOES_NOT_LOAD}`);
  assert.equal(status, 1);
});

test('bl-next exits 1 on a partial with an unclosed section, with one line that names the partial file', async () => {
  const { status, stdout, stderr } = await runBlNext({
    'backlog/backlog.yaml': 'color_scheme: mocha\nlanguage: en\nrepos: {}\n',
    'backlog/config/partials/head.mustache': '{{#items}}- {{title}}\n',
  });
  assert.equal(stderr, `config/partials/head.mustache: : mustache: Unclosed section "items" at 22\n${DOES_NOT_LOAD}`);
  assert.equal(status, 1);
  assert.equal(stdout, '');
});

test('bl-next exits 1 on a null, false, 0 or empty repos, found by BL_BACKLOG_DIR or the walk, and names backlog.yaml and the rule', async () => {
  const rows = [
    [
      'color_scheme: mocha\nlanguage: en\nrepos: null\n',
      "backlog.yaml: /repos: required: must have required property 'repos'\n",
    ],
    ['color_scheme: mocha\nlanguage: en\nrepos: false\n', 'backlog.yaml: /repos: type: must be object\n'],
    ['color_scheme: mocha\nlanguage: en\nrepos: 0\n', 'backlog.yaml: /repos: type: must be object\n'],
    ["color_scheme: mocha\nlanguage: en\nrepos: ''\n", 'backlog.yaml: /repos: type: must be object\n'],
  ];
  for (const [yaml, line] of rows) {
    for (const backlog of [true, false]) {
      const { status, stderr } = await runBlNext({ 'backlog/backlog.yaml': yaml }, { backlog });
      assert.equal(stderr, `${line}${DOES_NOT_LOAD}`, `${yaml} backlog=${backlog}`);
      assert.equal(status, 1);
    }
  }
});

test('bl-next with a valid backlog and no arguments exits 2: the command is required', async () => {
  const { status, stdout, stderr } = await runBlNext({
    'backlog/backlog.yaml': 'color_scheme: mocha\nlanguage: en\nrepos:\n  utop: {}\n',
    '.config/bl/config.yaml': 'repos:\n  utop: {}\n',
  });
  assert.match(stderr, /\nbl-next: error: the following arguments are required: command\n$/);
  assert.equal(status, 2);
  assert.equal(stdout, '');
});

test('bl-next exits 1 on an op that the registry does not hold, naming config/commands.yaml and /<name>/op', async () => {
  const { status, stdout, stderr } = await runBlNext({
    'backlog/backlog.yaml': BACKLOG,
    'backlog/config/commands.yaml': 'list:\n  op: no-such-op\n  help: list the items\n',
  });
  assert.equal(stderr, `config/commands.yaml: /list/op: op: no op named 'no-such-op'\n${DOES_NOT_LOAD}`);
  assert.equal(status, 1);
  assert.equal(stdout, '');
});

test('bl-next exits 1 on a commands.yaml line whose title is not a string, a null too, naming /<name>/title (S-2202)', async () => {
  for (const value of ['5', 'null', '~', '', 'false', '[]', '{}']) {
    const { status, stdout, stderr } = await runBlNext(
      {
        'backlog/backlog.yaml': BACKLOG,
        'backlog/config/commands.yaml': `list:\n  op: list\n  help: list the items\n  title: ${value}\n`,
      },
      { argv: ['--help'] },
    );
    assert.equal(stderr, `config/commands.yaml: /list/title: type: must be string\n${DOES_NOT_LOAD}`, value);
    assert.equal(status, 1, value);
    assert.equal(stdout, '', value);
  }
});

test("bl-next loads a commands.yaml line with no title, and one whose title is ''", async () => {
  for (const title of ['', "  title: ''\n"]) {
    const { status, stderr } = await runBlNext(
      {
        'backlog/backlog.yaml': BACKLOG,
        'backlog/config/commands.yaml': `list:\n  op: list\n  help: list the items\n${title}`,
      },
      { argv: ['--help'] },
    );
    assert.equal(stderr, '', title);
    assert.equal(status, 0, title);
  }
});

test('bl-next exits 1 on a plugin command that fills a name raw, naming backlog.yaml and its path', async () => {
  const { status, stdout, stderr } = await runBlNext({
    'backlog/backlog.yaml': `${BACKLOG}plugin_registry: { steps: { tag: "tag {{{with.a}}}", fine: "tag {{with.a}}" } }\n`,
  });
  assert.equal(
    stderr,
    "backlog.yaml: /plugin_registry/steps/tag: raw-name: 'with.a' is filled raw, which puts its value into the command; write {{with.a}}\n" +
      DOES_NOT_LOAD,
  );
  assert.equal(status, 1);
  assert.equal(stdout, '');
});

/** A commands.yaml of entry lines, which need no op. */
const ENTRIES = 'list:\n  entry: list\n  help: list the items\nstart:\n  entry: start\n  help: start an item\n';

test('bl-next --help lists each command with its help', async () => {
  const { status, stdout, stderr } = await runBlNext(
    { 'backlog/backlog.yaml': BACKLOG, 'backlog/config/commands.yaml': ENTRIES },
    { argv: ['--help'] },
  );
  assert.equal(stderr, '');
  assert.equal(status, 0);
  assert.match(stdout, /^usage: bl-next \[-h\] command \.\.\./);
  assert.match(stdout, /\n {4}list +list the items\n {4}start +start an item\n/);
});

test("bl-next lsit exits 2 and suggests 'list'", async () => {
  const { status, stdout, stderr } = await runBlNext(
    { 'backlog/backlog.yaml': BACKLOG, 'backlog/config/commands.yaml': ENTRIES },
    { argv: ['lsit'] },
  );
  assert.equal(stderr, "bl-next: 'lsit' is not a command. Did you mean 'list'?\n");
  assert.equal(status, 2);
  assert.equal(stdout, '');
});

/** bl-next with the fixture ops `story` (one record) and `stories` (an async iterable). */
const WITH_FIXTURE_OPS = fileURLToPath(new URL('../test/helpers/bl-next-fixture-ops.js', import.meta.url));
const FIXTURE_COMMANDS = 'story:\n  op: story\n  help: show a story\nstories:\n  op: stories\n  help: list stories\n';

test('bl-next <command> --json prints one record as one JSON document, a record set as JSON Lines', async () => {
  const files = { 'backlog/backlog.yaml': BACKLOG, 'backlog/config/commands.yaml': FIXTURE_COMMANDS };
  const one = await runBlNext(files, { bin: WITH_FIXTURE_OPS, argv: ['story', 'S-1', '--json'] });
  assert.equal(one.stderr, '');
  assert.equal(one.status, 0);
  assert.equal(one.stdout, '{"id":"S-1","title":"Story S-1"}\n');
  const set = await runBlNext(files, { bin: WITH_FIXTURE_OPS, argv: ['stories', 'S-1', 'S-2', '--json'] });
  assert.equal(set.stderr, '');
  assert.equal(set.status, 0);
  assert.equal(set.stdout, '{"id":"S-1","title":"Story S-1"}\n{"id":"S-2","title":"Story S-2"}\n');
  // With no view in views.yaml, the output is the same without --json.
  const noView = await runBlNext(files, { bin: WITH_FIXTURE_OPS, argv: ['stories', 'S-1', 'S-2'] });
  assert.equal(noView.stdout, set.stdout);
});

test("bl-next <command> whose op has a status prints every record, then exits with the op's status (F-153 D5)", async () => {
  const files = {
    'backlog/backlog.yaml': BACKLOG,
    'backlog/config/commands.yaml': 'graded:\n  op: graded\n  help: grade stories\n',
  };
  const run = await runBlNext(files, { bin: WITH_FIXTURE_OPS, argv: ['graded', 'S-1', 'S-2', '--json'] });
  assert.equal(run.stderr, '');
  assert.equal(run.status, 3);
  assert.equal(run.stdout, '{"id":"S-1","title":"Story S-1"}\n{"id":"S-2","title":"Story S-2"}\n');
});

test('bl-next <command> whose op is a pass-through op prints nothing and exits with the status its run gave (F-206 D4)', async () => {
  const files = {
    'backlog/backlog.yaml': BACKLOG,
    'backlog/config/commands.yaml': 'exits:\n  op: exits\n  help: exit with a status\n',
  };
  const run = await runBlNext(files, { bin: WITH_FIXTURE_OPS, argv: ['exits', '4'] });
  assert.deepEqual([run.status, run.stdout, run.stderr], [4, '', '']);
  // A pass-through op has no --json.
  const json = await runBlNext(files, { bin: WITH_FIXTURE_OPS, argv: ['exits', '0', '--json'] });
  assert.equal(json.status, 2);
  assert.match(json.stderr, /'--json' is not an option of 'exits'/);
});

const STORIES_VIEW = `
stories:
  columns:
    - { field: id, header: ID, justify: left, truncate: true }
    - { field: title, header: Title, justify: right, truncate: true }
  footer: 'string(size(records)) + " stories"'
`;

test('bl-next <command> without --json prints its columns view, unshortened off a terminal', async () => {
  const files = {
    'backlog/backlog.yaml': BACKLOG,
    'backlog/config/commands.yaml': FIXTURE_COMMANDS,
    'backlog/config/views.yaml': STORIES_VIEW,
  };
  const { status, stdout, stderr } = await runBlNext(files, {
    bin: WITH_FIXTURE_OPS,
    argv: ['stories', 'S-1', 'S-22'],
  });
  assert.equal(stderr, '');
  assert.equal(status, 0);
  assert.equal(stdout, 'ID         Title\nS-1    Story S-1\nS-22  Story S-22\n2 stories\n');
});

test('bl-next exits 1 before the op runs on a view expression that names an unknown field', async () => {
  const { status, stdout, stderr } = await runBlNext(
    {
      'backlog/backlog.yaml': BACKLOG,
      'backlog/config/commands.yaml': FIXTURE_COMMANDS,
      'backlog/config/views.yaml': STORIES_VIEW.replace('field: title', 'field: titel'),
    },
    { bin: WITH_FIXTURE_OPS, argv: ['stories', 'S-1'] },
  );
  assert.equal(stderr, `config/views.yaml: /stories/columns/1/field: cel: Unknown variable: titel\n${DOES_NOT_LOAD}`);
  assert.equal(status, 1);
  assert.equal(stdout, '');
});

const PAGE_FILES = {
  'backlog/backlog.yaml': BACKLOG,
  'backlog/config/commands.yaml': FIXTURE_COMMANDS,
  'backlog/config/partials/heading.mustache': '# {{title}}\n',
  'backlog/config/views.yaml': `${STORIES_VIEW}
story:
  template: "{{> heading}}\\n\\n{{#bl}}stories {{id}} 'S-9'{{/bl}}"
`,
};

test('bl-next <command> renders a template view with a partial and a {{#bl}} Markdown table', async () => {
  const { status, stdout, stderr } = await runBlNext(PAGE_FILES, { bin: WITH_FIXTURE_OPS, argv: ['story', 'S-1'] });
  assert.equal(stderr, '');
  assert.equal(status, 0);
  assert.equal(stdout, '# Story S-1\n\n| ID | Title |\n| :-- | --: |\n| S-1 | Story S-1 |\n| S-9 | Story S-9 |\n');
});

test('bl-next fails with the inner message when a {{#bl}} command fails', async () => {
  const files = { ...PAGE_FILES, 'backlog/config/partials/heading.mustache': '{{#bl}}stroies{{/bl}}' };
  const { status, stdout, stderr } = await runBlNext(files, { bin: WITH_FIXTURE_OPS, argv: ['story', 'S-1'] });
  assert.equal(stderr, "bl-next: 'stroies' is not a command. Did you mean 'stories'?\n");
  assert.equal(status, 2);
  assert.equal(stdout, '');
});

/** The story's item definition, which a flow's statuses come from (F-191 D2). */
const STORY_ITEM = { 'backlog/config/items/story.yaml': `dir: stories\n${itemStatusLines('story')}` };

test('bl-next exits 1 on two entry options with one dest, at the second, and runs no command', async () => {
  const files = {
    'backlog/backlog.yaml': BACKLOG,
    'backlog/config/commands.yaml': FIXTURE_COMMANDS,
    ...STORY_ITEM,
    'backlog/config/flows/story.yaml': [
      'flows:',
      '  story:',
      '    entries:',
      "      fix: { from: [draft], start: work, args: { '--a': { dest: shared }, '--b': { dest: shared } } }",
      '    steps:',
      '      work: { success: stop, failure: stop }',
      '',
    ].join('\n'),
  };
  const { status, stdout, stderr } = await runBlNext(files, { bin: WITH_FIXTURE_OPS, argv: ['story', 'S-1'] });
  assert.equal(
    stderr,
    `config/flows/story.yaml: /flows/story/entries/fix/args/--b: args: the parser of the entry command 'fix' refuses '--b': it stores its value under 'shared', as --a does\n${DOES_NOT_LOAD}`,
  );
  assert.equal(status, 1);
  assert.equal(stdout, '');
});

test('bl-next exits 1 when a repo.test definition misses a scope that a test box uses, and runs no command', async () => {
  const backlog = (/** @type {string} */ jsTests) =>
    [
      'color_scheme: mocha',
      'language: en',
      'repos:',
      '  r:',
      '    path: ../r',
      '    deployable: false',
      '    plugin_registry:',
      '      stages:',
      ...['pre-checkout', 'post-checkout', 'pre-agent', 'regenerate', 'cleanup', 'format', 'lint', 'change'].map(
        (stage) => `        repo.${stage}: none`,
      ),
      '        repo.test: [go-tests, js-tests]',
      'plugin_registry:',
      '  stages:',
      '    go-tests: { test: { unit: go test ./..., int: none } }',
      `    js-tests: { test: ${jsTests} }`,
      '',
    ].join('\n');
  const files = {
    'backlog/backlog.yaml': backlog('{ int: npm run test:int }'),
    'backlog/config/commands.yaml': FIXTURE_COMMANDS,
    ...STORY_ITEM,
    'backlog/config/flows/story.yaml': [
      'flows:',
      '  story:',
      '    steps:',
      '      test_unit: { use: test, with: { scope: unit }, success: test_int, failure: stop }',
      '      test_int: { use: test, with: { scope: int }, success: stop, failure: stop }',
      '',
    ].join('\n'),
  };
  const { status, stdout, stderr } = await runBlNext(files, { bin: WITH_FIXTURE_OPS, argv: ['story', 'S-1'] });
  assert.equal(
    stderr,
    `backlog.yaml: /plugin_registry/stages/js-tests/test/unit: test: stage 'repo.test' has no command for the scope 'unit' in 'js-tests'\n${DOES_NOT_LOAD}`,
  );
  assert.equal(status, 1);
  assert.equal(stdout, '');
  // With unit: none in js-tests, the same command runs.
  const fixed = await runBlNext(
    { ...files, 'backlog/backlog.yaml': backlog('{ unit: none, int: npm run test:int }') },
    { bin: WITH_FIXTURE_OPS, argv: ['story', 'S-1'] },
  );
  assert.equal(fixed.stderr, '');
  assert.equal(fixed.status, 0);
});

test('bl-next exits 1 on a flow set with a missing arrow, with the fault on stderr, and runs no command', async () => {
  const files = {
    'backlog/backlog.yaml': BACKLOG,
    'backlog/config/commands.yaml': FIXTURE_COMMANDS,
    ...STORY_ITEM,
    'backlog/config/flows/story.yaml': ['flows:', '  story:', '    steps:', '      work: { success: stop }', ''].join(
      '\n',
    ),
  };
  const { status, stdout, stderr } = await runBlNext(files, { bin: WITH_FIXTURE_OPS, argv: ['story', 'S-1'] });
  assert.equal(
    stderr,
    `config/flows/story.yaml: /flows/story/steps/work: arrow: no failure arrow: the step 'work' can end with failure\n${DOES_NOT_LOAD}`,
  );
  assert.equal(status, 1);
  assert.equal(stdout, '');
  // With the arrow, the same command runs.
  const fixed = await runBlNext(
    {
      ...files,
      'backlog/config/flows/story.yaml': files['backlog/config/flows/story.yaml'].replace(
        '{ success: stop }',
        '{ success: stop, failure: stop }',
      ),
    },
    { bin: WITH_FIXTURE_OPS, argv: ['story', 'S-1', '--json'] },
  );
  assert.equal(fixed.stderr, '');
  assert.equal(fixed.status, 0);
  assert.equal(fixed.stdout, '{"id":"S-1","title":"Story S-1"}\n');
});

// ---------------------------------------------------------------------------
// an entry command (F-152 D6)
// ---------------------------------------------------------------------------

/** bl-next with the fake steps of the uTop flow set; its agent step stages a usage entry. */
const WITH_UTOP_STEPS = fileURLToPath(new URL('../test/helpers/bl-next-utop-steps.js', import.meta.url));

/** A fake claude and codex on the PATH, which the start check needs for the uTop profiles claude and codex (D-479). */
const UTOP_AGENTS = { PATH: fakeAgentPath('claude', 'codex') };

test('bl-next run <id> --json on a refined uTop story with fake steps starts at prepare, streams each log and usage entry with item_id as JSON Lines, and stops', async () => {
  const ctx = utopBacklog();
  const [id] = await createItems(ctx, [{ type: 'story', state: { status: 'refined', run: 'idle' } }]);
  const { status, stdout, stderr } = await blNextIn(dirname(ctx.backlogDir), {
    bin: WITH_UTOP_STEPS,
    argv: ['run', id, '--json'],
    env: UTOP_AGENTS,
  });
  assert.equal(stderr, '');
  assert.equal(status, 0);
  const records = stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.ok(
    records.every(({ item_id }) => item_id === id),
    stdout,
  );
  const entries = records.map(({ item_id, ...entry }) => entry);
  const path = join(ctx.backlogDir, itemDir(ctx, id).path);
  const lines = (/** @type {string} */ file) =>
    readFileSync(join(path, file), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  // Each log entry after created, and each usage entry, as the files hold them, in commit order.
  assert.deepEqual(
    entries.filter((entry) => 'event' in entry),
    lines('log.jsonl').slice(1),
  );
  assert.deepEqual(
    entries.filter((entry) => !('event' in entry)),
    lines('usage.jsonl'),
  );
  assert.equal(entries.at(0).event, 'flow_start');
  assert.equal(entries.at(-1).event, 'flow_end');
  assert.equal(entries[1].step, 'implement', 'prepare is the start box: implement runs after it');
  assert.deepEqual(JSON.parse(readFileSync(join(path, 'state.json'), 'utf8')), { status: 'implemented', run: 'idle' });
});

test('bl-next run <id> on a story whose status the entry does not start from exits 1 with the reason, and commits nothing', async () => {
  const ctx = utopBacklog();
  const [id] = await createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'idle' } }]);
  const base = git(ctx.backlogDir, 'rev-parse', 'HEAD');
  const { status, stdout, stderr } = await blNextIn(dirname(ctx.backlogDir), {
    bin: WITH_UTOP_STEPS,
    argv: ['run', id],
    env: UTOP_AGENTS,
  });
  assert.equal(stderr, `bl-next: ${id}: the entry run is refused: the status is draft; it starts only from refined\n`);
  assert.equal(status, 1);
  assert.equal(stdout, '');
  assert.equal(git(ctx.backlogDir, 'rev-parse', 'HEAD'), base);
});

// ---------------------------------------------------------------------------
// the command history (F-175 D3, D4)
// ---------------------------------------------------------------------------

test('bl-next run <id> records its git add and git update-ref in the command history, and no git read', async () => {
  const ctx = utopBacklog();
  const [id] = await createItems(ctx, [{ type: 'story', state: { status: 'refined', run: 'idle' } }]);
  const { status, stderr } = await blNextIn(dirname(ctx.backlogDir), {
    bin: WITH_UTOP_STEPS,
    argv: ['run', id],
    env: UTOP_AGENTS,
  });
  assert.equal(stderr, '');
  assert.equal(status, 0);
  const lines = commandLines(ctx.backlogDir);
  const gitForms = new Set(lines.filter((l) => l.argv[0] === 'git').map((l) => l.argv[1]));
  assert.ok(gitForms.has('add') && gitForms.has('update-ref'), JSON.stringify([...gitForms]));
  for (const read of ['rev-parse', 'ls-files', 'status', 'log', 'cat-file']) assert.ok(!gitForms.has(read), read);
  for (const line of lines) {
    assert.deepEqual(line.bl, ['bl', 'run', id]);
    assert.deepEqual(Object.keys(line).slice(0, 7), ['id', 'bl', 'cwd', 'argv', 'exit', 'signal', 'ms']);
  }
  const commit = lines.find((l) => l.argv[0] === 'git' && l.argv[1] === 'update-ref');
  assert.equal(commit?.exit, 0);
  assert.equal(commit?.cwd, ctx.backlogDir);
});

test('bl-next run <id> on a backlog without history.keep_days exits 1 and names the key', async () => {
  const ctx = utopBacklog();
  const [id] = await createItems(ctx, [{ type: 'story', state: { status: 'refined', run: 'idle' } }]);
  const file = join(ctx.backlogDir, 'backlog.yaml');
  writeFileSync(file, readFileSync(file, 'utf8').replace('history:\n  keep_days: 14\n', ''));
  git(ctx.backlogDir, 'commit', '-q', '-am', 'no history');
  const { status, stdout, stderr } = await blNextIn(dirname(ctx.backlogDir), {
    bin: WITH_UTOP_STEPS,
    argv: ['run', id],
    env: UTOP_AGENTS,
  });
  // The run_start record is lost with a warning (F-225 D13); the first recorded command stops the run.
  assert.equal(
    stderr,
    'bl: the command history has no run_start record: backlog.yaml: history.keep_days is not set\n' +
      'bl-next: backlog.yaml: history.keep_days is not set\n',
  );
  assert.equal(status, 1);
  assert.equal(stdout, '');
  assert.deepEqual(readHistory(ctx.backlogDir), []);
});

// ---------------------------------------------------------------------------
// the history op and its view (F-151 D3, F-175 D6)
// ---------------------------------------------------------------------------

/** The uTop sample's `history` view, from its `config/views.yaml` in the backlog repo. */
const HISTORY_VIEW = `history:
  template: |-
    {{item_id}}
    {{#log}}
      {{at}}  {{event}}{{#status}}  {{status}}{{/status}}{{#note}}  {{note}}{{/note}}
    {{/log}}
    {{#commits}}
      {{at}}  {{sha}}{{#status}}  {{status}}{{/status}}  {{subject}}
    {{/commits}}
    {{#commands}}
      {{id}}  exit {{exit}}  {{#argv}}{{.}} {{/argv}}
    {{/commands}}
`;

test('bl-next history <id> --commits with the uTop history view prints the item id, then a line per log entry and per commit', async () => {
  const ctx = utopBacklog({
    commands: "history: { op: history, help: Show an item's history }\n",
    files: { 'config/views.yaml': HISTORY_VIEW },
  });
  const [id] = await createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'idle' } }]);
  const force = { event: 'force', path: '/status', to: 'done', status: 'done', by: 'operator', note: 'by hand' };
  await storeWrite(ctx, { message: 'chore: force' }, (w) => {
    w.state(id, { status: 'done', run: 'idle' });
    w.log(id, { at: '2026-03-01T00:00:00Z', ...force });
  });
  const item = itemDir(ctx, id);
  const [created] = itemLogs(ctx, [item]).get(id) ?? [];
  const [first, second] = itemHistory(ctx, [item]).get(id)?.commits ?? [];
  const { status, stdout, stderr } = await blNextIn(dirname(ctx.backlogDir), {
    bin: WITH_UTOP_STEPS,
    argv: ['history', id, '--commits'],
    env: UTOP_AGENTS,
  });
  assert.equal(stderr, '');
  assert.equal(status, 0);
  assert.equal(
    stdout,
    [
      id,
      `  ${created.at}  created`,
      '  2026-03-01T00:00:00Z  force  done  by hand',
      `  ${first.at}  ${first.sha}  draft  chore: items`,
      `  ${second.at}  ${second.sha}  done  chore: force`,
      '',
    ].join('\n'),
  );
});

test('bl-next history <id> --commands with the uTop history view prints a line per command after the log', async () => {
  const ctx = utopBacklog({
    commands: "history: { op: history, help: Show an item's history }\n",
    files: { 'config/views.yaml': HISTORY_VIEW },
  });
  const [id] = await createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'idle' } }]);
  await withRecorder(
    { backlogDir: ctx.backlogDir, keepDays: 14, bl: ['bl', 'force', id], check: historyLineFaults },
    () => storeWrite(ctx, { message: 'chore: force' }, (w) => w.state(id, { status: 'done', run: 'idle' })),
  );
  const item = itemDir(ctx, id);
  const [created] = itemLogs(ctx, [item]).get(id) ?? [];
  const lines = commandLines(ctx.backlogDir).filter(({ items }) => items?.includes(id));
  assert.ok(lines.some(({ argv }) => argv[0] === 'git' && argv[1] === 'update-ref'));
  const { status, stdout, stderr } = await blNextIn(dirname(ctx.backlogDir), {
    bin: WITH_UTOP_STEPS,
    argv: ['history', id, '--commands'],
    env: UTOP_AGENTS,
  });
  assert.equal(stderr, '');
  assert.equal(status, 0);
  assert.equal(
    stdout,
    [
      id,
      `  ${created.at}  created`,
      ...lines.map((line) => `  ${line.id}  exit ${line.exit}  ${line.argv.map((word) => `${word} `).join('')}`),
      '',
    ].join('\n'),
  );
});

// ---------------------------------------------------------------------------
// the burnup op and its view (F-151 D5)
// ---------------------------------------------------------------------------

/** The uTop sample's `burnup` line and view, from its `config/` in the backlog repo. */
const BURNUP_FILES = {
  'config/views.yaml': `burnup:
  columns:
    - { field: date, header: Date, justify: left, truncate: false }
    - field: 'by_status.map(s, s + ": " + string(by_status[s])).join(", ")'
      header: Points
      justify: left
      truncate: true
`,
  'config/items/story.yaml': [
    'dir: stories',
    itemStatusLines('story').trimEnd(),
    'parents:',
    '  - { name: unit, types: [feature], min: 0, max: 1 }',
    'attributes:',
    '  - { name: points, schema: { type: integer, minimum: 0 } }',
    '',
  ].join('\n'),
};
const BURNUP_LINE = `burnup:
  op: burnup
  args: [--type, story, --measure, 'attributes.?points.orValue(0)']
  help: Show points per status over time
`;

test('bl-next burnup with the uTop line and view prints a line per day; --json gives the same records', async () => {
  const ctx = utopBacklog({ commands: BURNUP_LINE, files: BURNUP_FILES });
  await withEnv({ GIT_COMMITTER_DATE: '2026-03-01T09:00:00Z' }, async () => {
    await createItems(ctx, [
      { type: 'story', state: { status: 'draft', run: 'idle' } },
      { type: 'story', state: { status: 'draft', run: 'idle' } },
      { type: 'feature', state: { status: 'draft', run: 'idle' } },
    ]);
    await storeWrite(ctx, { message: 'chore: points' }, (w) => {
      w.attributes('S-1', { points: 3 });
      w.attributes('S-2', { points: 5 });
    });
  });
  await withEnv({ GIT_COMMITTER_DATE: '2026-03-02T09:00:00Z' }, () =>
    storeWrite(ctx, { message: 'refine: S-1', trailers: ['Bl-Flow: story'] }, (w) =>
      w.state('S-1', { status: 'in_review', run: 'idle' }),
    ),
  );
  const run = (/** @type {string[]} */ argv) =>
    blNextIn(dirname(ctx.backlogDir), { bin: WITH_UTOP_STEPS, argv: ['burnup', ...argv], env: UTOP_AGENTS });
  const text = await run([]);
  assert.equal(text.stderr, '');
  assert.equal(text.status, 0);
  assert.equal(
    text.stdout,
    ['Date        Points', '2026-03-01  draft: 8', '2026-03-02  in_review: 3, draft: 5', ''].join('\n'),
  );
  const json = await run(['--json']);
  assert.equal(json.stderr, '');
  assert.deepEqual(
    json.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line)),
    [
      { date: '2026-03-01', by_status: { draft: 8 } },
      { date: '2026-03-02', by_status: { draft: 5, in_review: 3 } },
    ],
  );
});

// ---------------------------------------------------------------------------
// the timing op and its view (F-174 D5)
// ---------------------------------------------------------------------------

/** The uTop sample's `timing` line and view, from its `config/` in the backlog repo. */
const TIMING_LINE = `timing:
  op: timing
  args: [--type, story, --where, 'status == "done"']
  help: Show when each done story was created, started and closed
`;
const TIMING_VIEW = `timing:
  columns:
    - { field: item_id, header: ID, justify: left, truncate: false }
    - { field: 'created == null ? "" : created.substring(0, 10)', header: Created, justify: left, truncate: false }
    - { field: 'started == null ? "" : started.substring(0, 10)', header: Started, justify: left, truncate: false }
    - { field: 'closed == null ? "" : closed.substring(0, 10)', header: Closed, justify: left, truncate: false }
    - { field: title, header: Title, justify: left, truncate: true }
`;

test('bl-next timing with the uTop line and view prints a line per done story; --json gives its times', async () => {
  const ctx = utopBacklog({ commands: TIMING_LINE, files: { 'config/views.yaml': TIMING_VIEW } });
  await withEnv({ GIT_COMMITTER_DATE: '2026-03-01T09:00:00Z' }, () =>
    createItems(ctx, [
      { type: 'story', state: { status: 'draft', run: 'idle' } },
      { type: 'story', state: { status: 'draft', run: 'idle' } },
    ]),
  );
  await withEnv({ GIT_COMMITTER_DATE: '2026-03-02T09:00:00Z' }, () =>
    storeWrite(ctx, { message: 'chore: done' }, (w) => {
      w.state('S-1', { status: 'done', run: 'idle' });
      w.log('S-1', {
        at: '2026-03-02T09:00:00Z',
        event: 'force',
        path: '/status',
        to: 'done',
        status: 'done',
        by: 'operator',
        note: 'n',
      });
    }),
  );
  const run = (/** @type {string[]} */ argv) =>
    blNextIn(dirname(ctx.backlogDir), { bin: WITH_UTOP_STEPS, argv: ['timing', ...argv], env: UTOP_AGENTS });
  const text = await run([]);
  assert.equal(text.stderr, '');
  assert.equal(text.status, 0);
  assert.match(text.stdout, /^ID\s+Created\s+Started\s+Closed\s+Title\nS-1\s+2026-03-01\s+2026-03-02\s+\S.*\n$/);
  const json = await run(['--json']);
  assert.equal(json.stderr, '');
  const records = json.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(
    records.map(({ item_id, created, started, closed }) => ({ item_id, created, started, closed })),
    [{ item_id: 'S-1', created: '2026-03-01T09:00:00Z', started: null, closed: '2026-03-02T09:00:00Z' }],
  );
});

// ---------------------------------------------------------------------------
// the report op: a page of {{#bl}} figures (F-174 D6)
// ---------------------------------------------------------------------------

const POINTS = "'attributes.?points.orValue(0)'";
/** The page's commands: a burn-up chart, the progress of one parent and the cost per story. */
const REPORT_LINES = `report:
  op: report
  help: Write the report page
burnup-chart:
  op: burnup
  args: [--type, story, --measure, ${POINTS}]
  help: Chart the points per status
progress:
  op: burnup
  args: [--type, story, --measure, ${POINTS}, --last]
  help: Show the points per status as of now
cost:
  op: list
  args: [--type, story]
  help: Show the output tokens per story
`;
const REPORT_VIEWS = `report:
  template: "{{path}}\\n"
burnup-chart:
  records_template: "\`\`\`vega-lite\\n{{{records_json}}}\\n\`\`\`\\n"
progress:
  columns:
    - { field: 'by_status.?draft.orValue(0)', header: Draft, justify: right, truncate: false }
    - { field: 'by_status.?in_review.orValue(0)', header: Reviewing, justify: right, truncate: false }
cost:
  columns:
    - { field: item_id, header: ID, justify: left, truncate: false }
    - { field: 'usage == null ? 0 : usage.output', header: Output, justify: right, truncate: false }
`;
const REPORT_PARTIAL = [
  '# Report',
  '',
  '{{#bl}}burnup-chart{{/bl}}',
  '{{#bl}}progress --under F-1{{/bl}}',
  '{{#bl}}cost{{/bl}}',
  '',
].join('\n');

test('bl-next report writes a page of a burnup chart, a progress table and a cost column, and prints its path', async () => {
  const ctx = utopBacklog({
    commands: REPORT_LINES,
    files: {
      ...BURNUP_FILES,
      'config/views.yaml': REPORT_VIEWS,
      'config/partials/report.mustache': REPORT_PARTIAL,
    },
  });
  await withEnv({ GIT_COMMITTER_DATE: '2026-03-01T09:00:00Z' }, async () => {
    await createItems(ctx, [
      { type: 'story', state: { status: 'draft', run: 'idle' } },
      { type: 'story', state: { status: 'draft', run: 'idle' } },
      { type: 'feature', state: { status: 'draft', run: 'idle' } },
    ]);
    await storeWrite(ctx, { message: 'chore: points' }, (w) => {
      w.attributes('S-1', { points: 3 });
      w.attributes('S-2', { points: 5 });
      w.graph('containment', () => ({ 'S-1': { unit: 'F-1' } }));
      w.usage('S-1', {
        at: '2026-03-01T09:00:00Z',
        step: 'implement',
        agent: 'headless',
        input: 1,
        output: 20,
        cache_creation: 3,
        cache_read: 4,
      });
    });
  });
  await withEnv({ GIT_COMMITTER_DATE: '2026-03-02T09:00:00Z' }, () =>
    storeWrite(ctx, { message: 'refine: S-1', trailers: ['Bl-Flow: story'] }, (w) =>
      w.state('S-1', { status: 'in_review', run: 'idle' }),
    ),
  );
  const run = (/** @type {string[]} */ argv) =>
    blNextIn(dirname(ctx.backlogDir), { bin: WITH_UTOP_STEPS, argv: ['report', ...argv], env: UTOP_AGENTS });
  const path = join(ctx.backlogDir, 'reports', 'index.md');
  const text = await run([]);
  assert.equal(text.stderr, '');
  assert.equal(text.status, 0);
  assert.equal(text.stdout, `${path}\n`);
  const json = await run(['--json']);
  assert.equal(json.stderr, '');
  assert.deepEqual(JSON.parse(json.stdout), { path });
  assert.equal(readFileSync(join(ctx.backlogDir, 'reports', '.gitignore'), 'utf8'), '*\n');
  const page = readFileSync(path, 'utf8');
  const chart = /```vega-lite\n(.*)\n```/.exec(page);
  assert.ok(chart, page);
  assert.deepEqual(JSON.parse(chart[1]), [
    { date: '2026-03-01', by_status: { draft: 8 } },
    { date: '2026-03-02', by_status: { draft: 5, in_review: 3 } },
  ]);
  const progress = page.split('\n').filter((line) => /^\|\s*\d/.test(line) && !line.includes('S-'));
  assert.deepEqual(
    progress.map((line) => line.split('|').map((cell) => cell.trim())),
    [['', '0', '3', '']],
  );
  assert.match(page, /\|\s*S-1\s*\|\s*20\s*\|/);
  assert.match(page, /\|\s*S-2\s*\|\s*0\s*\|/);
  assert.equal(git(ctx.backlogDir, 'status', '--porcelain', '--untracked-files=all'), '');
});

test('report refuses a {{#bl}} line that runs report again, directly and through a view', async () => {
  // The third case starts below report (x's view runs report), so only the chain of an op's own `bl` sees the cycle.
  const cases = [
    { argv: ['report'], line: 'report', cycle: 'report → report' },
    { argv: ['report'], line: 'wrap', cycle: 'report → wrap → report' },
    { argv: ['x'], line: 'wrap', cycle: 'x → report → wrap → report' },
  ];
  const view = '  records_template: "{{#bl}}report{{/bl}}"\n';
  for (const { argv, line, cycle } of cases) {
    const ctx = utopBacklog({
      commands: `${REPORT_LINES}wrap:\n  op: list\n  help: Run the report in a view\nx:\n  op: list\n  help: Run the report in a view\n`,
      files: {
        ...BURNUP_FILES,
        'config/views.yaml': `${REPORT_VIEWS}wrap:\n${view}x:\n${view}`,
        'config/partials/report.mustache': `{{#bl}}${line}{{/bl}}\n`,
      },
    });
    // A cycle that the check misses may not end: the time limit makes it fail.
    const out = await blNextIn(dirname(ctx.backlogDir), {
      bin: WITH_UTOP_STEPS,
      argv,
      env: UTOP_AGENTS,
      timeout: 30_000,
    });
    assert.equal(out.status, 2, cycle);
    assert.match(out.stderr, new RegExp(`'report' runs itself: ${cycle}`), cycle);
    assert.equal(existsSync(join(ctx.backlogDir, 'reports')), false, cycle);
  }
});

// ---------------------------------------------------------------------------
// shop steps in the catalogue (F-140 D6)
// ---------------------------------------------------------------------------

const SHOP = `${BACKLOG}plugin_registry: { steps: { tag_release: { command: 'tag {{with.code}} {{with.code}}', exit_codes: { 1: success } }, plain: 'true' } }\n`;

/** The shop backlog with a story flow whose one box is `box`. */
const shopFiles = (/** @type {string} */ box) => ({
  'backlog/backlog.yaml': SHOP,
  'backlog/config/commands.yaml': `${FIXTURE_COMMANDS}catalogue:\n  op: catalogue\n  help: list the steps\n`,
  ...STORY_ITEM,
  'backlog/config/flows/story.yaml': ['flows:', '  story:', '    steps:', `      tag: ${box}`, ''].join('\n'),
});

const ARROWS = 'success: stop, failure: stop';

test("the op context's catalogue holds the code steps and each shop step as steps.<name>", async () => {
  const { status, stdout, stderr } = await runBlNext(
    shopFiles(`{ use: steps.tag_release, with: { code: 1 }, ${ARROWS} }`),
    { bin: WITH_FIXTURE_OPS, argv: ['catalogue', '--json'] },
  );
  assert.equal(stderr, '');
  assert.equal(status, 0);
  assert.deepEqual(
    stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).id),
    ['work', 'run_task_list', 'test', 'steps.tag_release', 'steps.plain'],
  );
});

test("the op context's taskLists gives each type the sections that its run_task_list boxes name (F-144 D2)", async () => {
  const files = {
    ...shopFiles(`{ use: run_task_list, with: { section: Task List }, success: again, failure: stop }`),
    'backlog/config/commands.yaml': `${FIXTURE_COMMANDS}task-lists:\n  op: task_lists\n  help: list the task lists\n`,
    // The story defines the section that its run_task_list boxes name (F-145 S-1900).
    'backlog/config/items/story.yaml': `${STORY_ITEM['backlog/config/items/story.yaml']}sections:\n  - name: Task List\n`,
  };
  files['backlog/config/flows/story.yaml'] +=
    '      again: { use: run_task_list, with: { section: Task List }, success: stop, failure: stop }\n';
  const { status, stdout, stderr } = await runBlNext(files, { bin: WITH_FIXTURE_OPS, argv: ['task-lists', '--json'] });
  assert.equal(stderr, '');
  assert.equal(status, 0);
  assert.deepEqual(JSON.parse(stdout), { id: 'story', title: 'Task List' });
});

test('bl-next exits 1 on a shop step box whose with: lacks or adds a name, or that names no shop step', async () => {
  const at = 'config/flows/story.yaml: /flows/story/steps/tag';
  const rows = [
    [
      `{ use: steps.tag_release, with: {}, ${ARROWS} }`,
      `${at}/with/code: required: must have required property 'code'`,
    ],
    [
      `{ use: steps.tag_release, with: { code: 1, extra: 2 }, ${ARROWS} }`,
      `${at}/with/extra: additionalProperties: must NOT have additional properties`,
    ],
    [`{ use: steps.tag_release, ${ARROWS} }`, `${at}: type: the step 'steps.tag_release' needs with: must be object`],
    [`{ use: steps.plain, with: { code: 1 }, ${ARROWS} }`, `${at}/with: with: the step 'steps.plain' takes no with`],
    [`{ use: steps.nope, ${ARROWS} }`, `${at}/use: box: 'steps.nope' names no code step, defined step or subflow`],
  ];
  for (const [box, line] of rows) {
    const { status, stdout, stderr } = await runBlNext(shopFiles(box), {
      bin: WITH_FIXTURE_OPS,
      argv: ['story', 'S-1'],
    });
    assert.equal(stderr, `${line}\n${DOES_NOT_LOAD}`, box);
    assert.equal(status, 1, box);
    assert.equal(stdout, '', box);
  }
  // A shop step that reads no with. name loads without with:.
  const plain = await runBlNext(shopFiles(`{ use: steps.plain, ${ARROWS} }`), {
    bin: WITH_FIXTURE_OPS,
    argv: ['story', 'S-1', '--json'],
  });
  assert.equal(plain.stderr, '');
  assert.equal(plain.status, 0);
});

// ---------------------------------------------------------------------------
// the rank graph check (F-140 D8, Decision A4)
// ---------------------------------------------------------------------------

test('bl-next exits 1 on a rank box when backlog.yaml has no graph of the engine rank, at the box', async () => {
  // bl-next itself, so the catalogue is STEPS with the real rank step.
  const files = {
    'backlog/backlog.yaml': BACKLOG,
    'backlog/config/commands.yaml': ENTRIES,
    ...STORY_ITEM,
    'backlog/config/flows/story.yaml': shopFiles('{ use: rank, with: { at: last }, success: stop }')[
      'backlog/config/flows/story.yaml'
    ],
  };
  const { status, stdout, stderr } = await runBlNext(files, { argv: ['--help'] });
  assert.equal(
    stderr,
    "config/flows/story.yaml: /flows/story/steps/tag: rank: the step 'rank' needs the graph of the engine rank, and backlog.yaml gives none\n" +
      DOES_NOT_LOAD,
  );
  assert.equal(status, 1);
  assert.equal(stdout, '');
  // With a graph of the engine rank, under any name, the same command runs.
  const graphs = 'id_prefixes: { S: story }\ngraphs:\n  - { name: order, engine: rank, nodes: [story] }\n';
  const ranked = await runBlNext({ ...files, 'backlog/backlog.yaml': `${BACKLOG}${graphs}` }, { argv: ['--help'] });
  assert.equal(ranked.stderr, '');
  assert.equal(ranked.status, 0);
});

test('bl-next exits 1 at start on a second graph of one engine, before any graph read (F-145 S-1900)', async () => {
  const graphs =
    'id_prefixes: { S: story }\ngraphs:\n  - { name: order, engine: rank, nodes: [story] }\n' +
    '  - { name: again, engine: rank, nodes: [story] }\n';
  const { status, stdout, stderr } = await runBlNext(
    { 'backlog/backlog.yaml': `${BACKLOG}${graphs}`, ...STORY_ITEM },
    { argv: ['--help'] },
  );
  assert.equal(
    stderr,
    'backlog.yaml: /graphs: graphs: the graphs order and again have the same engine, rank; each graph needs its own\n' +
      DOES_NOT_LOAD,
  );
  assert.equal(status, 1);
  assert.equal(stdout, '');
});

// ---------------------------------------------------------------------------
// the agent box check (F-141 D5)
// ---------------------------------------------------------------------------

/** The profiles `replay` and `replay-x` of `config/agents.yaml`. */
const REPLAY_AGENTS = 'replay: { adapter: replay }\nreplay-x: { adapter: replay, model: x }\n';

/**
 * The files of a backlog whose story flow's one box is `box`, with the profiles of `agents`
 * (`config/agents.yaml`), the prompt `work.md` and the schema `work.json`.
 * @param {string} box
 * @param {string} [agents]
 */
const sessionBoxFiles = (box, agents = REPLAY_AGENTS) => ({
  'backlog/backlog.yaml': BACKLOG,
  'backlog/config/commands.yaml': ENTRIES,
  ...STORY_ITEM,
  'backlog/config/flows/story.yaml': shopFiles(box)['backlog/config/flows/story.yaml'],
  'backlog/config/agents.yaml': agents,
  'backlog/config/prompts/work.md': 'Work {{item_id}}\n',
  'backlog/config/schemas/work.json':
    '{ "type": "object", "required": ["outcome"], "properties": { "outcome": { "enum": ["success", "failure"] } } }\n',
});

for (const [step, extra, article] of [
  ['agent', ', mode: headless', 'an'],
  ['wait', '', 'a'],
]) {
  test(`bl-next exits 1 with one fault each on ${article} ${step} box that names no profile, no prompt, no schema, a replay profile with a model, or a claude profile with no claude on its PATH`, async () => {
    // claude-gone finds no claude on its PATH (D-479); claude-here finds a fake one.
    const agents = [
      `${REPLAY_AGENTS}claude-gone: { adapter: claude, env: { PATH: '${mkTempDir('bl-empty-path-')}' } }`,
      `claude-here: { adapter: claude, env: { PATH: '${fakeAgent('claude').dir}' } }`,
      '',
    ].join('\n');
    const files = (/** @type {string} */ args) =>
      sessionBoxFiles(`{ use: ${step}, with: { ${args}${extra} }, success: stop, failure: stop }`, agents);
    const { status, stdout, stderr } = await runBlNext(
      files('agents: [replay, nobody, replay-x, claude-gone], prompt: { story: gone.md }, schema: gone.json'),
      { argv: ['--help'] },
    );
    const at = `config/flows/story.yaml: /flows/story/steps/tag: ${step}:`;
    assert.equal(
      stderr,
      [
        `${at} the profile 'claude-gone': claude is not on the PATH`,
        `${at} the profile 'nobody' is not in config/agents.yaml`,
        `${at} the profile 'replay-x': the replay adapter takes no model, and this profile gives 'x'`,
        `${at} the prompt file config/prompts/gone.md does not exist`,
        `${at} the schema file config/schemas/gone.json does not exist`,
        DOES_NOT_LOAD,
      ].join('\n'),
    );
    assert.equal(status, 1);
    assert.equal(stdout, '');
    // With every name configured, the same command runs.
    const fine = await runBlNext(files('agents: [replay, claude-here], prompt: work.md, schema: work.json'), {
      argv: ['--help'],
    });
    assert.equal(fine.stderr, '');
    assert.equal(fine.status, 0);
  });
}

test('bl-next exits 1 with one fault at the box on an agent box with an unknown effort', async () => {
  // An effort outside EFFORT_LEVELS is one fault at the box's with (F-154 A2).
  const huge = await runBlNext(
    sessionBoxFiles(
      '{ use: agent, with: { agents: [replay], prompt: work.md, schema: work.json, effort: huge, mode: headless }, success: stop, failure: stop }',
    ),
    { argv: ['--help'] },
  );
  assert.equal(
    huge.stderr,
    `config/flows/story.yaml: /flows/story/steps/tag/with/effort: enum: must be equal to one of the allowed values\n${DOES_NOT_LOAD}`,
  );
  assert.equal(huge.status, 1);
});

test('bl-next exits 1 with one fault at the box on a wait box whose with lacks agents, prompt or schema', async () => {
  const all = { agents: 'agents: [replay]', prompt: 'prompt: work.md', schema: 'schema: work.json' };
  for (const key of Object.keys(all)) {
    const args = Object.entries(all)
      .filter(([name]) => name !== key)
      .map(([, text]) => text)
      .join(', ');
    const { status, stdout, stderr } = await runBlNext(
      sessionBoxFiles(`{ use: wait, with: { ${args} }, success: stop, failure: stop }`),
      { argv: ['--help'] },
    );
    assert.equal(
      stderr,
      `config/flows/story.yaml: /flows/story/steps/tag/with/${key}: required: must have required property '${key}'\n${DOES_NOT_LOAD}`,
    );
    assert.equal(status, 1);
    assert.equal(stdout, '');
  }
});

test('bl-next with no backlog to find exits 1 with bl-next: and the error', async () => {
  const { status, stderr } = await runBlNext({}, { backlog: false });
  assert.match(stderr, /^bl-next: no backlog found: .*\n$/);
  assert.equal(status, 1);
});

// ---------------------------------------------------------------------------
// the tab title (F-138 D9)
// ---------------------------------------------------------------------------

const VALID = { 'backlog/backlog.yaml': BACKLOG, 'backlog/config/commands.yaml': ENTRIES };

/** A `run` line with a title and a `list` line without one (S-2202). */
const TITLED = `run: { entry: run, help: run a story, title: '{{status}} {{id}}' }
list: { op: list, help: list the items }
`;

/**
 * Run `bl-next <argv>` with the uTop steps on the uTop backlog `ctx`, under a fake tmux with window
 * `@7`; resolve with its exit status and the tmux calls.
 * @param {{ backlogDir: string }} ctx
 * @param {string[]} argv
 * @param {Record<string, string>} [env]
 */
async function utopUnderFakeTmux(ctx, argv, env = {}) {
  const fake = fakeTmux();
  const { status } = await blNextIn(dirname(ctx.backlogDir), {
    bin: WITH_UTOP_STEPS,
    argv,
    env: {
      PATH: `${fake.dir}${delimiter}${UTOP_AGENTS.PATH}`,
      TMUX: '/tmp/tmux-fake,1,0',
      BL_TMUX_WINDOW_ID: '@7',
      ...env,
    },
  });
  return { status, calls: fake.calls(), titles: renamedTitles(fake.calls()) };
}

test('a command whose line has no title renames no window', async () => {
  const ctx = utopBacklog({ commands: TITLED });
  for (const [argv, exit] of [
    [['list', '--json'], 0],
    [['--help'], 0],
    [[], 2],
    [['run', '--help'], 0],
    [['run'], 2],
  ]) {
    const { status, calls } = await utopUnderFakeTmux(ctx, argv);
    assert.equal(status, exit, argv.join(' '));
    assert.deepEqual(calls, [], argv.join(' '));
  }
  const noBacklog = await runUnderFakeTmux({}, { backlog: false, argv: ['list'] });
  assert.equal(noBacklog.status, 1);
  assert.deepEqual(noBacklog.calls, []);
});

test('bl-next run <id> names the window run <id>, then ended <id>', async () => {
  const ctx = utopBacklog({ commands: TITLED });
  const [id, second] = await createItems(ctx, [
    { type: 'story', state: { status: 'refined', run: 'idle' } },
    { type: 'story', state: { status: 'refined', run: 'idle' } },
  ]);
  const run = await utopUnderFakeTmux(ctx, ['run', id]);
  assert.equal(run.status, 0);
  assert.deepEqual(run.titles, [`run ${id}`, `ended ${id}`]);
  // The id in lower case and without its dash shows as the backlog writes it.
  const typed = await utopUnderFakeTmux(ctx, ['run', second.toLowerCase().replace('-', '')]);
  assert.equal(typed.status, 0);
  assert.deepEqual(typed.titles, [`run ${second}`, `ended ${second}`]);
});

test('a refused entry ends the title as failed (exit 1) <id>', async () => {
  const ctx = utopBacklog({ commands: TITLED });
  const [id] = await createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'idle' } }]);
  const { status, titles } = await utopUnderFakeTmux(ctx, ['run', id]);
  assert.equal(status, 1);
  assert.deepEqual(titles, [`run ${id}`, `failed (exit 1) ${id}`]);
});

test("BL_TAB_TITLE='' turns the title off; any other value changes nothing", async () => {
  const ctx = utopBacklog({ commands: TITLED });
  const [off, other] = await createItems(ctx, [
    { type: 'story', state: { status: 'refined', run: 'idle' } },
    { type: 'story', state: { status: 'refined', run: 'idle' } },
  ]);
  const none = await utopUnderFakeTmux(ctx, ['run', off], { BL_TAB_TITLE: '' });
  assert.equal(none.status, 0);
  assert.deepEqual(none.calls, []);
  const kept = await utopUnderFakeTmux(ctx, ['run', other], { BL_TAB_TITLE: 'x {{status}}' });
  assert.equal(kept.status, 0);
  assert.deepEqual(kept.titles, [`run ${other}`, `ended ${other}`]);
});

test('a hung tmux does not hold bl-next back', async () => {
  // Each tmux call hangs for 20 s. Without BL_TMUX_WINDOW_ID, bl-next list
  // --help calls tmux once, for display-message.
  const dir = mkTempDir('bl-tmux-hung-');
  writeFileSync(join(dir, 'tmux'), '#!/bin/sh\nexec sleep 20\n');
  chmodSync(join(dir, 'tmux'), 0o755);
  for (const windowId of ['@7', undefined]) {
    const env = {
      PATH: `${dir}${delimiter}${process.env.PATH}`,
      TMUX: '/tmp/tmux-fake,1,0',
      BL_TMUX_WINDOW_ID: windowId,
    };
    const started = Date.now();
    const { status } = await runBlNext(VALID, { argv: ['list', '--help'], env });
    const ms = Date.now() - started;
    assert.equal(status, 0);
    assert.ok(ms < 3 * TMUX_TIMEOUT_MS + 5000, `bl-next list --help took ${ms} ms (window id ${windowId})`);
  }
});
