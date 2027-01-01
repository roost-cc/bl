/**
 * The process start of `bl-next`: `next/bin/bl-next` run
 * on fixture backlogs, with `BL_BACKLOG_DIR`, `HOME` and `XDG_CONFIG_HOME` set
 * to fixture directories. Each test checks what crosses the process boundary: the exit code,
 * stdout and stderr, the argv that the command history records and the window title; and the one
 * process run of `bl history` and of a `{{#bl}}` line that runs `report` again.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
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
import { fakeAgentPath } from '../test/helpers/fake-agent.js';
import { fakeTmux, renamedTitles } from '../test/helpers/fake-tmux.js';
import { git } from '../test/helpers/git.js';
import { spawnToFiles } from '../test/helpers/spawn-files.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { blNextEnv, MOCHA, utopBacklog } from '../test/helpers/utop-backlog.js';
import { commandLines, itemHistory, itemLogs } from '../store/history.js';
import { itemDir } from '../store/items.js';
import { storeWrite } from '../store/write.js';

const BL_NEXT = fileURLToPath(new URL('../bin/bl-next', import.meta.url));
const MOCHA_FILE = 'backlog/config/color-schemes/mocha.yaml';
const FLOW_SET_FILE = 'backlog/config/flows/flow-set.yaml';
const FLOW_SET = 'max_box_visits: 20\ngate_recheck_minutes: 15\n';

/**
 * Run `bl-next` in a fresh home with `files` written under it; the backlog is
 * `<home>/backlog`, the operator's directory `<home>/.config/bl`. It runs
 * outside tmux, so it never renames a real window.
 * @param {Record<string, string>} files  path under the home → text
 * @param {{ backlog?: boolean }} [opts]  `backlog: false` leaves BL_BACKLOG_DIR unset
 */
async function runBlNext(files, { backlog = true } = {}) {
  const home = mkTempDir('bl-main-');
  // Every fixture backlog names the color scheme `mocha`, which the start check needs, and has a
  // flow set with its two settings, which the flow set needs, and the alert routing, and a
  // template file for its language, and its backlog.yaml has the backlog stages it does not set.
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
  return blNextIn(home, { backlog, bin: BL_NEXT });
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

const ADDITIONAL = 'additionalProperties: must NOT have additional properties';
/** The last line of a configuration fault report. */
const DOES_NOT_LOAD = 'bl-next: the configuration does not load; bl-validate checks it\n';

test('bl-next exits 1 on an unknown top-level key in backlog.yaml, with one line that names it', async () => {
  const { status, stdout, stderr, error } = await runBlNext({
    'backlog/backlog.yaml': 'color_scheme: mocha\nlanguage: en\nrepos: {}\nsigning_kye: x\n',
  });
  assert.equal(error, null);
  assert.equal(stderr, `backlog.yaml: /signing_kye: ${ADDITIONAL}\n${DOES_NOT_LOAD}`);
  assert.equal(status, 1);
  assert.equal(stdout, '');
});

// ---------------------------------------------------------------------------
// an entry command
// ---------------------------------------------------------------------------

/** bl-next with the fake steps of the uTop flow set; its agent step stages a usage entry. */
const WITH_UTOP_STEPS = fileURLToPath(new URL('../test/helpers/bl-next-utop-steps.js', import.meta.url));

/** A fake claude and codex on the PATH, which the start check needs for the uTop profiles claude and codex. */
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
// the command history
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

// ---------------------------------------------------------------------------
// the history op and its view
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

// ---------------------------------------------------------------------------
// the report op: a {{#bl}} line that runs report again
// ---------------------------------------------------------------------------

/** The uTop sample's `burnup` view and story definition, from its `config/` in the backlog repo. */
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

test('bl-next with no backlog to find exits 1 with bl-next: and the error', async () => {
  const { status, stderr } = await runBlNext({}, { backlog: false });
  assert.match(stderr, /^bl-next: no backlog found: .*\n$/);
  assert.equal(status, 1);
});

// ---------------------------------------------------------------------------
// the tab title
// ---------------------------------------------------------------------------

/** A `run` line with a title and a `list` line without one. */
const TITLED = `run: { entry: run, help: run a story, title: '{{status}} {{id}}' }
list: { op: list, help: list the items }
`;

/**
 * Run `bl-next <argv>` with the uTop steps on the uTop backlog `ctx`, under a fake tmux with window
 * `@7`; resolve with its exit status and the titles that its tmux calls set.
 * @param {{ backlogDir: string }} ctx
 * @param {string[]} argv
 */
async function utopUnderFakeTmux(ctx, argv) {
  const fake = fakeTmux();
  const { status } = await blNextIn(dirname(ctx.backlogDir), {
    bin: WITH_UTOP_STEPS,
    argv,
    env: fake.env(UTOP_AGENTS.PATH),
  });
  return { status, titles: renamedTitles(fake.calls()) };
}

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
