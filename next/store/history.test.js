// The history reader: item logs, commits with their trailers and status, and the
// status timeline, over a backlog repo that store writes and plain git commits build.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import { DatabaseSync } from 'node:sqlite';
import { recorded, recordingFor, withRecorder } from '../lib/command-history.js';
import { cacheFile, raiseVersion, withConnection } from '../test/helpers/commit-cache.js';
import { itemStatusLines } from '../test/helpers/config-fixture.js';
import { gitCalls } from '../test/helpers/dir-reads.js';
import { createItems, engineBacklog } from '../test/helpers/engine-backlog.js';
import { withEnv } from '../test/helpers/env.js';
import { commitFile, git } from '../test/helpers/git.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { VERSION, writeCache } from './commit-cache.js';
import { headOf } from './commit.js';
import { commitView } from './commit-view.js';
import { historyLineFaults, itemCommands, itemHistory, itemLogs, readHistory, statusTimeline } from './history.js';
import { backlogText, existingItem } from './items.js';
import { storeWrite } from './write.js';

const BOX = 'deliver/self_check/test_unit';

/** Run `fn` with git's committer date set to `date`, so a commit's `at` is known. */
const at = (/** @type {string} */ date, /** @type {() => any} */ fn) => withEnv({ GIT_COMMITTER_DATE: date }, fn);

/**
 * Each item's log and commits, from `itemHistory`. It reads them twice, and the reads must agree,
 * also when they fail. When the first read used the commit cache, it either wrote the commit that
 * is read in it or took the commits from it with no `git log`. The second read then takes the
 * commits from the cache: it starts no `git log` (`gitCalls` of the test `t`). A shallow clone, or
 * a cache that cannot be used, leaves the cache as it was, and both reads list the commits from
 * git. A failed read throws the error of the first read.
 */
const historyTwice = (t, ctx, list) => {
  const calls = gitCalls(t, ctx);
  const read = () => {
    try {
      return { value: itemHistory(ctx, list) };
    } catch (error) {
      return { error };
    }
  };
  const logs = () => calls().filter(({ args }) => args[0] === 'log');
  const before = cachedCommit(ctx);
  calls();
  const first = read();
  const after = cachedCommit(ctx);
  const listed = logs().length > 0;
  const used = after !== before || !listed;
  const filled = list.length > 0 && used && after === (ctx.commit ?? headOf(ctx.backlogDir));
  const second = read();
  const again = logs();
  if (filled) assert.deepEqual(again, [], 'the second read takes the commits from the commit cache');
  assert.deepEqual(second.error?.message, first.error?.message, 'the two reads fail alike');
  if (first.error !== undefined) throw first.error;
  assert.deepEqual(second.value, first.value);
  return first.value;
};

/** Each item's commits, from `historyTwice`. */
const itemCommits = (t, ctx, list) =>
  new Map([...historyTwice(t, ctx, list)].map(([id, { commits }]) => [id, commits]));

/** The commit that the commit cache of `ctx` holds every commit up to, or `undefined` for none or no cache file. */
const cachedCommit = (ctx) => {
  if (!existsSync(cacheFile(ctx))) return undefined;
  try {
    return keptIn(ctx);
  } catch {
    return undefined;
  }
};

/**
 * Watch the git children through `gitCalls` until the test `t` ends: `run(fn)` gives the value
 * of `fn` and the arguments of each git child that `fn` started.
 */
function gitRuns(t, ctx) {
  const calls = gitCalls(t, ctx);
  return (/** @type {() => any} */ fn) => {
    calls();
    const value = fn();
    return { value, args: calls().map(({ args }) => args) };
  };
}

/**
 * The subcommand of each git child of `gitRuns`, and `is-shallow` for the `git rev-parse
 * --is-shallow-repository` that checks whether the history may change (`historyMayChange`).
 */
const subcommands = (/** @type {string[][]} */ args) =>
  args.map(([subcommand, option]) => (option === '--is-shallow-repository' ? 'is-shallow' : subcommand));

/** The commit that the commit cache of `ctx` holds every commit up to. */
const keptIn = (ctx) => withConnection(ctx, (db) => db.prepare('SELECT sha FROM kept').get()?.sha);

/** The items of `ids` in `ctx`. */
const items = (ctx, ids) => ids.map((id) => existingItem(ctx, id));

/** Make the story S-1 in draft, committed at `date`. */
const draftStory = (ctx, /** @type {string} */ date) =>
  at(date, () => createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'idle' } }]));

test('itemLogs gives each item its log entries in file order', async () => {
  const ctx = engineBacklog();
  await createItems(ctx, [
    { type: 'story', state: { status: 'draft', run: 'idle' } },
    { type: 'story', state: { status: 'refined', run: 'idle' } },
  ]);
  await storeWrite(ctx, { message: 'chore: force' }, (w) => {
    w.state('S-2', { status: 'done', run: 'idle' });
    w.log('S-2', {
      at: '2026-03-01T00:00:00Z',
      event: 'force',
      path: '/status',
      to: 'done',
      status: 'done',
      by: 'operator',
      note: 'n',
    });
  });
  const logs = itemLogs(ctx, items(ctx, ['S-1', 'S-2']));
  assert.deepEqual([...logs.keys()], ['S-1', 'S-2']);
  assert.deepEqual(
    logs.get('S-1')?.map(({ event }) => event),
    ['created'],
  );
  assert.deepEqual(
    logs.get('S-2')?.map(({ event }) => event),
    ['created', 'force'],
  );
});

test('itemCommands gives every item its lines of the command history, sorted by id, from every day file', async () => {
  const ctx = engineBacklog();
  await createItems(ctx, [
    { type: 'story', state: { status: 'draft', run: 'idle' } },
    { type: 'story', state: { status: 'draft', run: 'idle' } },
    { type: 'story', state: { status: 'draft', run: 'idle' } },
  ]);
  const root = join(ctx.backlogDir, '.bl', 'history');
  mkdirSync(root, { recursive: true });
  const line = (/** @type {string} */ id, /** @type {string[] | undefined} */ lineItems) => ({
    id,
    bl: ['bl', 'run', 'S-1'],
    cwd: ctx.backlogDir,
    argv: ['git', 'commit'],
    exit: 0,
    signal: null,
    ms: 1,
    ...(lineItems && { items: lineItems }),
  });
  const both = line('2026-03-02T00:00:00.000Z-7-00', ['S-1', 'S-2']);
  const late = line('2026-03-02T00:00:00.001Z-7-00', ['S-1']);
  const early = line('2026-03-01T00:00:00.000Z-7-00', ['S-1']);
  const none = line('2026-03-01T00:00:00.001Z-7-00', undefined);
  // Two processes append to one day file, so a file's lines may be out of id order.
  const write = (/** @type {string} */ day, /** @type {object[]} */ lines) =>
    writeFileSync(join(root, `${day}.jsonl`), lines.map((l) => `${JSON.stringify(l)}\n`).join(''));
  write('2026-03-02', [late, both]);
  write('2026-03-01', [none, early]);
  const commands = itemCommands(ctx, items(ctx, ['S-3', 'S-2', 'S-1']));
  assert.deepEqual([...commands.keys()], ['S-3', 'S-2', 'S-1']);
  assert.deepEqual(commands.get('S-1'), [early, both, late]);
  assert.deepEqual(commands.get('S-2'), [both]);
  assert.deepEqual(commands.get('S-3'), []);
});

test('itemCommands gives an empty list for each item when there is no command history', async () => {
  const ctx = engineBacklog();
  await createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'idle' } }]);
  assert.deepEqual([...itemCommands(ctx, items(ctx, ['S-1']))], [['S-1', []]]);
});

/** A valid command history line, with `fields` over it. */
const historyLine = (fields = {}) => ({
  id: '2026-11-13T00:00:00.000Z-7-00',
  bl: ['bl', 'run', 'S-1'],
  cwd: '/repo',
  argv: ['git', 'commit'],
  exit: 0,
  signal: null,
  ms: 1,
  ...fields,
});

test('readHistory gives [] without a history directory', () => {
  assert.deepEqual(readHistory(mkTempDir('bl-history-')), []);
});

test('readHistory gives every line of the day files, in date and file order, and skips other files', () => {
  const backlogDir = mkTempDir('bl-history-');
  const root = join(backlogDir, '.bl', 'history');
  mkdirSync(join(root, '2026-11-14'), { recursive: true });
  const day = (/** @type {string} */ name, /** @type {string[]} */ ids) =>
    writeFileSync(join(root, name), ids.map((id) => `${JSON.stringify(historyLine({ id }))}\n`).join(''));
  day('2026-11-14.jsonl', ['2026-11-14T00:00:00.000Z-7-00']);
  day('2026-11-13.jsonl', ['2026-11-13T00:00:00.001Z-7-00', '2026-11-13T00:00:00.000Z-7-00']);
  writeFileSync(join(root, '.swept'), '2026-11-14T00:00:00.000Z\n');
  writeFileSync(join(root, 'notes.jsonl'), 'not json\n');
  assert.deepEqual(
    readHistory(backlogDir).map((l) => l.id),
    ['2026-11-13T00:00:00.001Z-7-00', '2026-11-13T00:00:00.000Z-7-00', '2026-11-14T00:00:00.000Z-7-00'],
  );
});

test('itemCommands_checks_items_shape_at_history_boundary: a malformed line is an error naming its file and line', async () => {
  const ctx = engineBacklog();
  await createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'idle' } }]);
  const root = join(ctx.backlogDir, '.bl', 'history');
  mkdirSync(root, { recursive: true });
  const file = join(root, '2026-11-13.jsonl');
  const { id: _id, ...noId } = historyLine();
  // Each bad second line, and the rule and path of its fault. A line that is not JSON is skipped, not an error.
  const cases = [
    ['[1]', 'type', ''],
    ['"text"', 'type', ''],
    ['null', 'type', ''],
    [historyLine({ items: 'S-1' }), 'type', '/items'],
    [historyLine({ items: 12 }), 'type', '/items'],
    [historyLine({ items: { x: 1 } }), 'type', '/items'],
    [historyLine({ items: [1] }), 'type', '/items/0'],
    [historyLine({ items: [] }), 'minItems', '/items'],
    [noId, 'required', ''],
    [historyLine({ id: 'S-1' }), 'pattern', '/id'],
    [historyLine({ id: 7 }), 'type', '/id'],
    [historyLine({ bl: 'bl run' }), 'type', '/bl'],
    [historyLine({ bl: [1] }), 'type', '/bl/0'],
    [historyLine({ cwd: 1 }), 'type', '/cwd'],
    [historyLine({ argv: [] }), 'minItems', '/argv'],
    [historyLine({ argv: [null] }), 'type', '/argv/0'],
    [historyLine({ exit: '0' }), 'type', '/exit'],
    [historyLine({ exit: 1.5 }), 'type', '/exit'],
    [historyLine({ signal: 9 }), 'type', '/signal'],
    [historyLine({ ms: -1 }), 'minimum', '/ms'],
    [historyLine({ ms: 'x' }), 'type', '/ms'],
    [historyLine({ extra: 1 }), 'additionalProperties', ''],
  ];
  for (const [bad, rule, path] of cases) {
    const text = typeof bad === 'string' ? bad : JSON.stringify(bad);
    writeFileSync(file, `${JSON.stringify(historyLine({ items: ['S-1'] }))}\n${text}\n`);
    assert.throws(
      () => itemCommands(ctx, items(ctx, ['S-1'])),
      (/** @type {Error} */ e) =>
        e.message.startsWith(`${file} line 2: ${rule}${path ? ` at ${path}` : ''}`) && !e.message.includes('line 1'),
      text,
    );
  }
});

test('readHistory_skips_torn_line: the lines around a torn line come back, and stderr names the file and the count', (t) => {
  const backlogDir = mkTempDir('bl-history-');
  const root = join(backlogDir, '.bl', 'history');
  mkdirSync(root, { recursive: true });
  const ids = ['2026-11-13T00:00:00.000Z-7-00', '2026-11-13T00:00:00.001Z-7-00', '2026-11-13T00:00:00.002Z-7-00'];
  const [first, torn, last] = ids.map((id) => JSON.stringify(historyLine({ id })));
  const file = join(root, '2026-11-13.jsonl');
  const clean = join(root, '2026-11-14.jsonl');
  // A torn append, and the next append joined to it, between two whole lines; then a second torn line.
  writeFileSync(file, `${first}\n${torn.slice(0, 20)}${last}\n${last}\n{"id"\n`);
  writeFileSync(clean, `${JSON.stringify(historyLine({ id: '2026-11-14T00:00:00.000Z-7-00' }))}\n`);
  const stderr = [];
  t.mock.method(process.stderr, 'write', (text) => (stderr.push(String(text)), true));
  assert.deepEqual(
    readHistory(backlogDir).map((l) => l.id),
    [ids[0], ids[2], '2026-11-14T00:00:00.000Z-7-00'],
  );
  assert.deepEqual(stderr, [`bl: ${file}: skipped 2 lines that are not JSON\n`]);
  // A history with no torn line writes nothing on stderr.
  writeFileSync(file, `${first}\n`);
  stderr.length = 0;
  assert.equal(readHistory(backlogDir).length, 2);
  assert.deepEqual(stderr, []);
  // A line that is JSON and fails the schema is still an error, also next to a torn line.
  writeFileSync(file, `${torn.slice(0, 20)}\n${JSON.stringify(historyLine({ ms: -1 }))}\n`);
  assert.throws(
    () => readHistory(backlogDir),
    (/** @type {Error} */ e) => e.message.startsWith(`${file} line 2: minimum at /ms`),
  );
});

test('readHistory reads the lines that recorded writes', () => {
  const backlogDir = mkTempDir('bl-history-');
  const recorder = { backlogDir, keepDays: 14, bl: ['bl', 'run', 'F-1'], check: historyLineFaults };
  withRecorder(recorder, () =>
    recordingFor(['S-9'], () => recorded(['git', 'add', 'x'], '/repo', () => ({ pid: 1, status: 0, signal: null }))),
  );
  const [start, line, ...rest] = readHistory(backlogDir);
  assert.deepEqual(rest, []);
  assert.deepEqual(
    { ...start, at: undefined, id: undefined },
    { kind: 'command_start', at: undefined, id: undefined, cwd: '/repo', argv: ['git', 'add', 'x'] },
  );
  assert.equal(start.id, line.id);
  assert.deepEqual(
    { ...line, id: undefined, ms: undefined },
    { ...historyLine({ bl: recorder.bl, argv: ['git', 'add', 'x'], items: ['S-9'] }), id: undefined, ms: undefined },
  );
});

const RUN = '2026-11-13T00:00:00.000Z-7-00';
const AT = '2026-11-13T00:00:01.000Z';
const IN_BOX = { run: RUN, item: 'S-1', box: 'merge_unit/merge' };

/** A good record of each `kind` of the command history, and a bad one with the rule and path of its first fault. */
const KINDS = [
  [{ kind: 'run_start', at: AT, run: RUN, item: 'S-1' }, { item: undefined }, 'required', ''],
  [{ kind: 'box_start', at: AT, ...IN_BOX }, { box: '' }, 'minLength', '/box'],
  [
    { kind: 'box_end', at: AT, ...IN_BOX, outcome: 'crash', ms: 4, note: 'boom' },
    { outcome: 'done' },
    'enum',
    '/outcome',
  ],
  [{ kind: 'box_end', at: AT, ...IN_BOX, outcome: 'success', ms: 0 }, { ms: undefined }, 'required', ''],
  [{ kind: 'command_start', at: AT, id: RUN, cwd: '/repo', argv: ['git', 'push'] }, { argv: [] }, 'minItems', '/argv'],
  [
    { kind: 'command_start', at: AT, id: RUN, cwd: '/repo', argv: ['git', 'push'], ...IN_BOX },
    { box: undefined },
    'dependentRequired',
    '',
  ],
  [{ kind: 'message', at: AT, ...IN_BOX, text: 'bl: pushed' }, { at: 'yesterday' }, 'format', '/at'],
  [{ kind: 'child_start', at: AT, ...IN_BOX, child: 'S-2' }, { child: 2 }, 'type', '/child'],
  [
    {
      kind: 'child_end',
      at: AT,
      ...IN_BOX,
      child: 'S-2',
      status: 'implemented',
      run_state: 'idle',
      exit: null,
      signal: 'SIGTERM',
    },
    { signal: undefined },
    'required',
    '',
  ],
  [{ kind: 'run_start', at: AT, run: RUN, item: 'S-1' }, { kind: 'run_started' }, 'enum', '/kind'],
  [{ kind: 'run_start', at: AT, run: RUN, item: 'S-1' }, { exit: 0 }, 'additionalProperties', ''],
];

test('readHistory takes a good line of each kind and a line with no kind; a bad one is a fault that names the file and the line', () => {
  const backlogDir = mkTempDir('bl-history-');
  const root = join(backlogDir, '.bl', 'history');
  mkdirSync(root, { recursive: true });
  const file = join(root, '2026-11-13.jsonl');
  const goods = [historyLine(), ...KINDS.map(([good]) => good)];
  writeFileSync(file, goods.map((good) => `${JSON.stringify(good)}\n`).join(''));
  assert.deepEqual(readHistory(backlogDir), goods);
  for (const [good, change, rule, path] of KINDS) {
    const bad = JSON.parse(JSON.stringify({ ...good, ...change }));
    writeFileSync(file, `${JSON.stringify(good)}\n${JSON.stringify(bad)}\n`);
    assert.throws(
      () => readHistory(backlogDir),
      (/** @type {Error} */ e) =>
        e.message.startsWith(`${file} line 2: ${rule}${path ? ` at ${path}` : ''}`) && !e.message.includes('line 1'),
      JSON.stringify(bad),
    );
  }
});

test('itemCommands leaves out the records with a kind', async () => {
  const ctx = engineBacklog();
  await createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'idle' } }]);
  const root = join(ctx.backlogDir, '.bl', 'history');
  mkdirSync(root, { recursive: true });
  const end = historyLine({ id: RUN, items: ['S-1'] });
  const records = KINDS.map(([good]) => good);
  writeFileSync(join(root, '2026-11-13.jsonl'), [...records, end].map((r) => `${JSON.stringify(r)}\n`).join(''));
  assert.deepEqual(itemCommands(ctx, items(ctx, ['S-1'])).get('S-1'), [end]);
});

test('a commit that changes two items is listed for each, with the status in each own state.json and its at in UTC', async (t) => {
  const ctx = engineBacklog();
  await at('2026-03-01T10:00:05+02:00', () =>
    createItems(ctx, [
      { type: 'story', state: { status: 'draft', run: 'idle' } },
      { type: 'story', state: { status: 'refined', run: 'idle' } },
    ]),
  );
  const sha = git(ctx.backlogDir, 'rev-parse', 'HEAD');
  const commits = itemCommits(t, ctx, items(ctx, ['S-1', 'S-2']));
  const entry = { sha, at: '2026-03-01T08:00:05Z', subject: 'chore: items', items: ['S-1', 'S-2'] };
  assert.deepEqual(commits.get('S-1'), [{ ...entry, status: 'draft' }]);
  assert.deepEqual(commits.get('S-2'), [{ ...entry, status: 'refined' }]);
});

test('a commit with Bl-Item, Bl-Flow and Bl-Step gives items, flow and step; a plain commit gives none and is listed', async (t) => {
  const ctx = engineBacklog();
  await draftStory(ctx, '2026-03-01T00:00:01Z');
  await at('2026-03-01T00:00:02Z', () =>
    storeWrite(ctx, { message: 'refine: S-1', trailers: ['Bl-Flow: story', `Bl-Step: ${BOX}`] }, (w) =>
      w.state('S-1', { status: 'in_review', run: 'idle' }),
    ),
  );
  const [item] = items(ctx, ['S-1']);
  writeFileSync(join(ctx.backlogDir, item.path, 'notes.txt'), 'by hand\n');
  git(ctx.backlogDir, 'add', '.');
  await at('2026-03-01T00:00:03Z', () => git(ctx.backlogDir, 'commit', '-q', '-m', 'docs: a note by hand'));
  const commits = itemCommits(t, ctx, [item]).get('S-1') ?? [];
  assert.deepEqual(
    commits.map(({ sha: _sha, ...rest }) => rest),
    [
      { at: '2026-03-01T00:00:01Z', subject: 'chore: items', items: ['S-1'], status: 'draft' },
      {
        at: '2026-03-01T00:00:02Z',
        subject: 'refine: S-1',
        items: ['S-1'],
        flow: 'story',
        step: BOX,
        status: 'in_review',
      },
      { at: '2026-03-01T00:00:03Z', subject: 'docs: a note by hand', status: 'in_review' },
    ],
  );
});

test("the git settings of the repository do not change a commit's subject or trailers, from the commit cache or from git", async (t) => {
  // Each setting changes what a plain `git log` prints for a subject or a trailer.
  const settings = {
    'trailer.separators': '',
    'i18n.logOutputEncoding': 'ISO-8859-1',
    'core.commentString': 'Bl',
    'trailer.bl-step.key': 'Other',
    'color.ui': 'always',
    'diff.relative': 'true',
    'log.showRoot': 'false',
  };
  for (const [key, value] of Object.entries(settings)) {
    const ctx = engineBacklog();
    await draftStory(ctx, '2026-03-01T00:00:01Z');
    await at('2026-03-01T00:00:02Z', () =>
      storeWrite(ctx, { message: 'refine: café', trailers: [`Bl-Step: ${BOX}`] }, (w) =>
        w.state('S-1', { status: 'in_review', run: 'idle' }),
      ),
    );
    const [item] = items(ctx, ['S-1']);
    const read = () =>
      itemCommits(t, ctx, [item])
        .get('S-1')
        ?.map(({ subject, items: ids, step }) => ({ subject, items: ids, step }));
    const want = [
      { subject: 'chore: items', items: ['S-1'], step: undefined },
      { subject: 'refine: café', items: ['S-1'], step: BOX },
    ];
    // The cache is filled before the setting, and built again after it.
    assert.deepEqual(read(), want, key);
    git(ctx.backlogDir, 'config', key, value);
    assert.deepEqual(read(), want, `${key}: from the commit cache`);
    rmSync(cacheFile(ctx));
    assert.deepEqual(read(), want, `${key}: from git`);
  }
});

test('a legacy commit from before state.json gives no status; the later commits give theirs', async (t) => {
  const ctx = engineBacklog();
  const dir = join(ctx.backlogDir, 'stories', 'S1-legacy');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.md'), '# legacy\n');
  git(ctx.backlogDir, 'add', '.');
  await at('2026-01-01T00:00:00Z', () => git(ctx.backlogDir, 'commit', '-q', '-m', 'feat: a legacy story'));
  // A commit outside the item's directory is not the item's.
  writeFileSync(join(ctx.backlogDir, 'README.md'), 'x\n');
  git(ctx.backlogDir, 'add', '.');
  git(ctx.backlogDir, 'commit', '-q', '-m', 'docs: readme');
  writeFileSync(join(dir, 'state.json'), '{ "status": "done", "run": "idle" }\n');
  git(ctx.backlogDir, 'add', '.');
  await at('2026-01-02T00:00:00Z', () => git(ctx.backlogDir, 'commit', '-q', '-m', 'chore: migrate'));
  const commits = itemCommits(t, ctx, items(ctx, ['S-1'])).get('S-1') ?? [];
  assert.deepEqual(
    commits.map(({ sha: _sha, ...rest }) => rest),
    [
      { at: '2026-01-01T00:00:00Z', subject: 'feat: a legacy story' },
      { at: '2026-01-02T00:00:00Z', subject: 'chore: migrate', status: 'done' },
    ],
  );
});

test('a state.json whose object the repository lacks for a while: the commit cache keeps nothing of it, and the read with the object back gives its status; a commit view fails on such an object', async (t) => {
  const ctx = engineBacklog();
  await draftStory(ctx, '2026-03-01T00:00:00Z');
  await at('2026-03-02T00:00:00Z', () =>
    storeWrite(ctx, { message: 'chore: done' }, (w) => w.state('S-1', { status: 'done', run: 'idle' })),
  );
  const [s1] = items(ctx, ['S-1']);
  const first = git(ctx.backlogDir, 'rev-parse', `HEAD~1:${s1.path}/state.json`);
  const loose = join(
    ctx.backlogDir,
    git(ctx.backlogDir, 'rev-parse', '--git-path', `objects/${first.slice(0, 2)}/${first.slice(2)}`),
  );
  const aside = join(mkTempDir('bl-history-object-'), 'object');
  const read = () =>
    itemHistory(ctx, [s1])
      .get('S-1')
      ?.commits.map(({ status }) => status);
  renameSync(loose, aside);
  const run = gitRuns(t, ctx);
  try {
    // git cannot give the first state.json: the read gives no status for it, as git shows it.
    const { value, args } = run(read);
    assert.deepEqual(value, [undefined, 'done']);
    assert.ok(subcommands(args).includes('rev-list'), 'the read looks for the objects that git lacks');
    assert.deepEqual(read(), [undefined, 'done']);
    assert.equal(
      withConnection(ctx, (db) => db.prepare('SELECT count(*) AS n FROM sqlite_master').get().n),
      0,
      'the cache keeps nothing',
    );
  } finally {
    renameSync(aside, loose);
  }
  assert.deepEqual(
    historyTwice(t, ctx, [s1])
      .get('S-1')
      ?.commits.map(({ status }) => status),
    ['draft', 'done'],
  );
  assert.equal(keptIn(ctx), headOf(ctx.backlogDir));
});

test('a commit view fails at the first read of a text when the repository lacks an object of its commit', async () => {
  const ctx = engineBacklog();
  await draftStory(ctx, '2026-03-01T00:00:00Z');
  const [s1] = items(ctx, ['S-1']);
  const oid = git(ctx.backlogDir, 'rev-parse', `HEAD:${s1.path}/log.jsonl`);
  const loose = join(
    ctx.backlogDir,
    git(ctx.backlogDir, 'rev-parse', '--git-path', `objects/${oid.slice(0, 2)}/${oid.slice(2)}`),
  );
  const aside = join(mkTempDir('bl-history-object-'), 'object');
  const view = await commitView(ctx);
  renameSync(loose, aside);
  try {
    assert.throws(() => backlogText(view, `${s1.path}/index.md`), {
      message: new RegExp(
        `${RegExp.escape(`${s1.path}/log.jsonl`)} in commit ${view.commit}: object ${oid} is missing`,
      ),
    });
  } finally {
    renameSync(aside, loose);
  }
});

test('a state.json with multi-byte characters does not shift the next reply of git cat-file', async (t) => {
  const ctx = engineBacklog();
  for (const [name, status] of [
    ['S1-first', 'brouillon é ✓'],
    ['S2-second', 'done'],
  ]) {
    const dir = join(ctx.backlogDir, 'stories', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'state.json'), `${JSON.stringify({ status, run: 'idle' })}\n`);
  }
  git(ctx.backlogDir, 'add', '.');
  git(ctx.backlogDir, 'commit', '-q', '-m', 'feat: two stories');
  const commits = itemCommits(t, ctx, items(ctx, ['S-1', 'S-2']));
  assert.equal(commits.get('S-1')?.[0].status, 'brouillon é ✓');
  assert.equal(commits.get('S-2')?.[0].status, 'done');
});

test('itemCommits decodes quoted paths and preserves subject separators', async (t) => {
  const ctx = engineBacklog();
  await draftStory(ctx, '2026-03-01T00:00:00Z');
  const [item] = items(ctx, ['S-1']);
  git(ctx.backlogDir, 'config', 'core.quotePath', 'true');
  // Each case is one commit of one new file in the item's directory: a path that git quotes, or a
  // subject or trailer value that holds a character a framing could take for its own.
  const cases = [
    { file: 'café.txt', subject: 'a non-ASCII path' },
    { file: 'tab\there.txt', subject: 'a tab in a path' },
    { file: 'line\nbreak.txt', subject: 'a newline in a path' },
    { file: 'quote".txt', subject: 'a quote in a path' },
    { file: 'back\\slash.txt', subject: 'a backslash in a path' },
    { file: 'unit\x1fsep.txt', subject: 'a unit separator in a path' },
    { file: 'a.txt', subject: 'a unit\x1fseparator in a subject' },
    { file: 'b.txt', subject: 'a record\x1eseparator in a subject' },
    { file: 'c.txt', subject: 'a comma, in a subject' },
    {
      file: 'd.txt',
      subject: 'separators in trailer values',
      trailers: ['Bl-Item: S-1', 'Bl-Item: S-2, S-3', 'Bl-Flow: a,b', 'Bl-Step: x\x1fy'],
      fields: { items: ['S-1', 'S-2, S-3'], flow: 'a,b', step: 'x\x1fy' },
    },
  ];
  for (const { file, subject, trailers = [] } of cases) {
    writeFileSync(join(ctx.backlogDir, item.path, file), 'x\n');
    git(ctx.backlogDir, 'add', '.');
    git(ctx.backlogDir, 'commit', '-q', '-m', subject, ...trailers.flatMap((trailer) => ['--trailer', trailer]));
  }
  const commits = itemCommits(t, ctx, [item]).get('S-1') ?? [];
  assert.deepEqual(
    commits.map(({ sha: _sha, at: _at, ...rest }) => rest),
    [
      { subject: 'chore: items', items: ['S-1'], status: 'draft' },
      ...cases.map(({ subject, fields = {} }) => ({ subject, ...fields, status: 'draft' })),
    ],
  );
});

test('itemHistory keeps status and log for a type directory with a newline', async (t) => {
  // Each type directory holds a character that a framing of git's input or output could take for
  // its own: the item's commits keep their status and its log is read, for each.
  const dirs = [
    'sto\nries',
    'sto\rries',
    'sto\tries',
    ' stories ',
    'sto"ries',
    'sto ries missing',
    'st*ries',
    'sto[r]ies',
  ];
  for (const dir of dirs) {
    const ctx = engineBacklog({}, undefined, undefined, {
      'config/items/story.yaml': `dir: ${JSON.stringify(dir)}\n${itemStatusLines('story')}`,
    });
    await draftStory(ctx, '2026-03-01T00:00:00Z');
    await at('2026-03-02T00:00:00Z', () =>
      storeWrite(ctx, { message: 'chore: refine' }, (w) => w.state('S-1', { status: 'refined', run: 'idle' })),
    );
    const [item] = items(ctx, ['S-1']);
    assert.ok(item.path.startsWith(`${dir}/`), JSON.stringify(dir));
    const history = historyTwice(t, ctx, [item]).get('S-1');
    assert.deepEqual(
      history?.commits.map(({ status }) => status),
      ['draft', 'refined'],
      JSON.stringify(dir),
    );
    assert.deepEqual(history?.log, itemLogs(ctx, [item]).get('S-1'), JSON.stringify(dir));
    assert.deepEqual(
      history?.log.map(({ event }) => event),
      ['created'],
      JSON.stringify(dir),
    );
  }
});

test('a state.json in a commit that is not JSON is an error that names the commit and the file', async (t) => {
  const ctx = engineBacklog();
  const dir = join(ctx.backlogDir, 'stories', 'S1-legacy');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'state.json'), '{ not json\n');
  git(ctx.backlogDir, 'add', '.');
  git(ctx.backlogDir, 'commit', '-q', '-m', 'feat: a broken story');
  const sha = git(ctx.backlogDir, 'rev-parse', 'HEAD');
  assert.throws(() => itemCommits(t, ctx, items(ctx, ['S-1'])), {
    message: new RegExp(`^${sha}:stories/S1-legacy/state\\.json`),
  });
});

/**
 * Each committed `state.json` that has no valid status, with the fault that names why, for every
 * test of a committed state that the reader rejects.
 */
const NO_STATUS = [
  { state: '{ "run": "idle" }\n', rule: /required.*status/ },
  { state: '{ "status": null, "run": "idle" }\n', rule: /type at \/status/ },
  { state: '{ "status": 1, "run": "idle" }\n', rule: /type at \/status/ },
  { state: '{ "status": { "name": "done" }, "run": "idle" }\n', rule: /type at \/status/ },
  { state: '["done"]\n', rule: /type/ },
  { state: 'null\n', rule: /type/ },
  { state: '"done"\n', rule: /type/ },
];

test('itemCommits rejects a present state without a valid status', async (t) => {
  // An older state.json with a status and no other field is valid: only the status is read.
  const cases = [...NO_STATUS, { state: '{ "status": "done" }\n', rule: null }];
  for (const { state, rule } of cases) {
    const ctx = engineBacklog();
    const dir = join(ctx.backlogDir, 'stories', 'S1-old');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'state.json'), state);
    git(ctx.backlogDir, 'add', '.');
    git(ctx.backlogDir, 'commit', '-q', '-m', 'feat: an old story');
    const sha = git(ctx.backlogDir, 'rev-parse', 'HEAD');
    const read = () => itemCommits(t, ctx, items(ctx, ['S-1']));
    if (rule === null) {
      assert.equal(read().get('S-1')?.[0].status, 'done', state);
      continue;
    }
    assert.throws(read, (/** @type {Error} */ e) => {
      assert.match(e.message, new RegExp(`^${sha}:stories/S1-old/state\\.json: `), state);
      assert.match(e.message, rule, state);
      return true;
    });
  }
});

test('a committed state.json of T-1 that is not JSON or has no valid status fails a read of T-1, from git and from the commit cache, and leaves a read of S-1 as it was', async (t) => {
  // Each state with no valid status, and one that does not parse.
  const shapes = ['{', ...NO_STATUS.map(({ state }) => state)];
  for (const bad of shapes) {
    const ctx = engineBacklog();
    await createItems(ctx, [
      { type: 'story', state: { status: 'draft', run: 'idle' } },
      { type: 'task', state: { status: 'draft', run: 'idle' } },
    ]);
    const path = `${existingItem(ctx, 'T-1').path}/state.json`;
    const state = readFileSync(join(ctx.backlogDir, path), 'utf8');
    commitFile(ctx.backlogDir, path, bad, 'docs: a state.json with a fault, by hand');
    const sha = headOf(ctx.backlogDir);
    commitFile(ctx.backlogDir, path, state, 'docs: the state back, by hand');
    const fault = { message: new RegExp(`^${sha}:${RegExp.escape(path)}: `) };
    const readS1 = () =>
      historyTwice(t, ctx, items(ctx, ['S-1']))
        .get('S-1')
        ?.commits.map(({ status }) => status);
    const readT1 = () => historyTwice(t, ctx, items(ctx, ['T-1']));
    // The read of S-1 fills the commit cache, and the read of T-1 takes T-1's fault from it.
    assert.deepEqual(readS1(), ['draft'], bad);
    assert.equal(keptIn(ctx), headOf(ctx.backlogDir), bad);
    assert.throws(readT1, fault, bad);
    // The read of T-1 lists the commits from git, fails, and fills the commit cache all the same.
    rmSync(cacheFile(ctx));
    assert.throws(readT1, fault, bad);
    assert.equal(keptIn(ctx), headOf(ctx.backlogDir), bad);
    assert.throws(readT1, fault, bad);
    assert.deepEqual(readS1(), ['draft'], bad);
  }
});

test('two directories for T-1 leave a read of S-1 as it was, on disk and in a commit view', async (t) => {
  const ctx = engineBacklog();
  await createItems(ctx, [
    { type: 'story', state: { status: 'draft', run: 'idle' } },
    { type: 'task', state: { status: 'draft', run: 'idle' } },
  ]);
  const tasks = existingItem(ctx, 'T-1').path.split('/')[0];
  mkdirSync(join(ctx.backlogDir, tasks, 'T1-copy'));
  commitFile(ctx.backlogDir, `${tasks}/T1-copy/index.md`, '# copy\n', 'docs: a second directory of T-1, by hand');
  for (const view of [ctx, await commitView(ctx)]) {
    rmSync(cacheFile(ctx), { force: true });
    assert.deepEqual(
      historyTwice(t, view, items(view, ['S-1']))
        .get('S-1')
        ?.commits.map(({ status }) => status),
      ['draft'],
    );
  }
});

test('an item that a commit deletes and a revert restores at its path gets the same commits from the commit cache as after its removal, whatever the cache held before the deletion', async (t) => {
  for (const before of ['no cache', 'a cache filled before the deletion']) {
    const ctx = engineBacklog();
    await createItems(ctx, [
      { type: 'story', state: { status: 'draft', run: 'idle' } },
      { type: 'task', state: { status: 'draft', run: 'idle' } },
    ]);
    const [s1] = items(ctx, ['S-1']);
    if (before !== 'no cache') itemHistory(ctx, [s1]);
    git(ctx.backlogDir, 'rm', '-q', '-r', s1.path);
    git(ctx.backlogDir, 'commit', '-q', '-m', 'docs: S-1 goes, by hand');
    // A read while S-1 is gone keeps the commits of every item up to the deletion.
    itemHistory(ctx, items(ctx, ['T-1']));
    git(ctx.backlogDir, 'revert', '--no-edit', 'HEAD');
    const subjects = () =>
      historyTwice(t, ctx, [s1])
        .get('S-1')
        ?.commits.map(({ subject }) => subject);
    const cached = subjects();
    rmSync(cacheFile(ctx));
    assert.deepEqual(subjects(), cached, before);
    assert.deepEqual(cached, ['chore: items', 'docs: S-1 goes, by hand', 'Revert "docs: S-1 goes, by hand"'], before);
  }
});

test('a type directory inside an item directory of another type: a commit of a file under both is a commit of each item, from git and from the commit cache', async (t) => {
  for (const dir of ['stories/S1-story-1/tasks', 'stories/S1-story-1', 'stories', 'sub/tasks']) {
    const ctx = engineBacklog({}, undefined, undefined, {
      'config/items/task.yaml':
        `dir: ${dir}\n${itemStatusLines('task')}` +
        'parents:\n  - { name: parent, types: [feature, story], min: 0, max: 1 }\n',
    });
    await createItems(ctx, [
      { type: 'story', state: { status: 'draft', run: 'idle' } },
      { type: 'task', state: { status: 'draft', run: 'idle' } },
    ]);
    await storeWrite(ctx, { message: 'chore: done' }, (w) => w.state('T-1', { status: 'done', run: 'idle' }));
    const [s1, t1] = items(ctx, ['S-1', 'T-1']);
    assert.equal(s1.path, 'stories/S1-story-1', dir);
    assert.ok(t1.path.startsWith(`${dir}/`), dir);
    const read = () => {
      const history = historyTwice(t, ctx, [s1, t1]);
      return ['S-1', 'T-1'].map((id) => history.get(id)?.commits.map(({ status }) => status));
    };
    const cached = read();
    const nested = dir.startsWith(`${s1.path}`);
    assert.deepEqual(cached, [nested ? ['draft', 'draft'] : ['draft'], ['draft', 'done']], dir);
    rmSync(cacheFile(ctx));
    assert.deepEqual(read(), cached, dir);
  }
});

test('a shallow clone that gains its earlier commits with no new HEAD gets the same commits as after the removal of the commit cache', async (t) => {
  const origin = engineBacklog();
  await draftStory(origin, '2026-03-01T00:00:00Z');
  await at('2026-03-02T00:00:00Z', () =>
    storeWrite(origin, { message: 'chore: done' }, (w) => w.state('S-1', { status: 'done', run: 'idle' })),
  );
  const dir = mkTempDir('bl-history-shallow-');
  git(dir, 'clone', '-q', '--depth', '1', `file://${origin.backlogDir}`, 'backlog');
  const ctx = { ...origin, backlogDir: join(dir, 'backlog') };
  const read = () =>
    historyTwice(t, ctx, items(ctx, ['S-1']))
      .get('S-1')
      ?.commits.map(({ status }) => status);
  assert.deepEqual(read(), ['done'], 'the shallow clone holds one commit');
  git(ctx.backlogDir, 'fetch', '-q', '--unshallow');
  const after = read();
  assert.deepEqual(after, ['draft', 'done']);
  rmSync(cacheFile(ctx), { force: true });
  assert.deepEqual(read(), after);
});

test('a replace ref or a grafts file that gives HEAD no parent, made or removed with no new HEAD: each read gets the commits that git shows, as after the removal of the commit cache', async (t) => {
  const graft = {
    'a replace ref': {
      add: (/** @type {any} */ ctx) => git(ctx.backlogDir, 'replace', '--graft', 'HEAD'),
      remove: (/** @type {any} */ ctx) => git(ctx.backlogDir, 'replace', '-d', headOf(ctx.backlogDir)),
    },
    'a grafts file': {
      add: (/** @type {any} */ ctx) =>
        writeFileSync(
          join(ctx.backlogDir, git(ctx.backlogDir, 'rev-parse', '--git-path', 'info/grafts')),
          `${headOf(ctx.backlogDir)}\n`,
        ),
      remove: (/** @type {any} */ ctx) =>
        rmSync(join(ctx.backlogDir, git(ctx.backlogDir, 'rev-parse', '--git-path', 'info/grafts'))),
    },
  };
  for (const [name, { add, remove }] of Object.entries(graft)) {
    const ctx = engineBacklog();
    await draftStory(ctx, '2026-03-01T00:00:00Z');
    await at('2026-03-02T00:00:00Z', () =>
      storeWrite(ctx, { message: 'chore: done' }, (w) => w.state('S-1', { status: 'done', run: 'idle' })),
    );
    const read = () =>
      historyTwice(t, ctx, items(ctx, ['S-1']))
        .get('S-1')
        ?.commits.map(({ status }) => status);
    /** A read, and the read after the removal of the cache, which must agree. */
    const both = () => {
      const cached = read();
      rmSync(cacheFile(ctx), { force: true });
      assert.deepEqual(read(), cached, name);
      return cached;
    };
    // The graft comes after the cache is filled, and goes after a read with it.
    assert.deepEqual(read(), ['draft', 'done'], name);
    add(ctx);
    assert.deepEqual(read(), ['done'], `${name}: git shows HEAD with no parent`);
    remove(ctx);
    assert.deepEqual(read(), ['draft', 'done'], `${name}: removed`);
    assert.deepEqual(both(), ['draft', 'done'], name);
    // The graft is there when the cache is filled.
    add(ctx);
    assert.deepEqual(both(), ['done'], name);
    remove(ctx);
    assert.deepEqual(read(), ['draft', 'done'], `${name}: removed after a fill`);
  }
});

test("itemHistory gives each item's log as the backlog holds it after a merge", async () => {
  // One side of a merge adds a log entry to S-1, the other changes S-1's state, so the merge
  // commit, which lists no path, is the only commit whose tree holds both. Each case adds commits
  // after the merge; S-1's log has the entry from the side in every case.
  const cases = [
    { name: 'the merge is the newest commit', after: [] },
    { name: 'a later commit changes only S-2', after: ['S-2'] },
    { name: 'a later commit changes S-1 and S-2', after: ['S-1', 'S-2'] },
  ];
  for (const { name, after } of cases) {
    const ctx = engineBacklog();
    await at('2026-03-01T00:00:00Z', () =>
      createItems(ctx, [
        { type: 'story', state: { status: 'draft', run: 'idle' } },
        { type: 'story', state: { status: 'draft', run: 'idle' } },
      ]),
    );
    const [s1, s2] = items(ctx, ['S-1', 'S-2']);
    const commitAt = (/** @type {string} */ date, /** @type {string[]} */ args) =>
      withEnv({ GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date }, () => git(ctx.backlogDir, ...args));
    git(ctx.backlogDir, 'checkout', '-q', '-b', 'side');
    const force = { at: '2026-03-02T00:00:00Z', event: 'force', path: '/status', to: 'draft', status: 'draft' };
    const line = JSON.stringify({ ...force, by: 'operator', note: 'n' });
    appendFileSync(join(ctx.backlogDir, s1.path, 'log.jsonl'), `${line}\n`);
    commitAt('2026-03-02T00:00:00Z', ['commit', '-qam', 'side: a log entry']);
    git(ctx.backlogDir, 'checkout', '-q', 'main');
    writeFileSync(join(ctx.backlogDir, s1.path, 'state.json'), '{ "status": "refined", "run": "idle" }\n');
    commitAt('2026-03-03T00:00:00Z', ['commit', '-qam', 'main: a state']);
    commitAt('2026-03-04T00:00:00Z', ['merge', '-q', '--no-edit', 'side']);
    if (after.length > 0) {
      for (const item of items(ctx, after)) writeFileSync(join(ctx.backlogDir, item.path, 'note.txt'), 'x\n');
      git(ctx.backlogDir, 'add', '.');
      commitAt('2026-03-05T00:00:00Z', ['commit', '-qm', 'after the merge']);
    }
    const history = itemHistory(ctx, [s1, s2]);
    assert.deepEqual(
      history.get('S-1')?.log.map(({ event }) => event),
      ['created', 'force'],
      name,
    );
    assert.deepEqual(history.get('S-1')?.log, itemLogs(ctx, [s1]).get('S-1'), name);
    assert.deepEqual(history.get('S-2')?.log, itemLogs(ctx, [s2]).get('S-2'), name);
  }
});

test("itemCommits throws git's error when the backlog is not a git repo", (t) => {
  const ctx = { ...engineBacklog(), backlogDir: mkTempDir('bl-history-no-repo-') };
  const item = { id: 'S-1', prefix: 'S', number: 1, type: 'story', path: 'stories/S1-x' };
  assert.throws(
    () => withEnv({ GIT_CEILING_DIRECTORIES: ctx.backlogDir }, () => itemCommits(t, ctx, [item])),
    /not a git repository/,
  );
});

test('itemCommits of no items runs no git and gives an empty map', (t) => {
  const ctx = { ...engineBacklog(), backlogDir: mkTempDir('bl-history-no-repo-') };
  assert.deepEqual(itemCommits(t, ctx, []), new Map());
});

test('itemHistory gives git log no path, and lists a commit that moves a file out of an item directory for that item; a read of three items after a read of one runs no git log', async (t) => {
  const ctx = engineBacklog();
  await createItems(ctx, [
    { type: 'story', state: { status: 'draft', run: 'idle' } },
    { type: 'story', state: { status: 'draft', run: 'idle' } },
    { type: 'task', state: { status: 'draft', run: 'idle' } },
  ]);
  const [s1] = items(ctx, ['S-1']);
  writeFileSync(
    join(ctx.backlogDir, s1.path, 'notes.txt'),
    'a note that is long enough for git to see the move as a rename\n',
  );
  git(ctx.backlogDir, 'add', '.');
  git(ctx.backlogDir, 'commit', '-q', '-m', 'docs: a note');
  git(ctx.backlogDir, 'mv', `${s1.path}/notes.txt`, 'notes.txt');
  git(ctx.backlogDir, 'commit', '-q', '-m', 'docs: the note moves out');
  const run = gitRuns(t, ctx);
  const { value: one, args } = run(() => itemHistory(ctx, [s1]));
  const logs = args.filter(([subcommand]) => subcommand === 'log');
  assert.equal(logs.length, 1);
  assert.deepEqual(logs[0].slice(-2), [headOf(ctx.backlogDir), '--'], 'the commit that is read, and no path after --');
  // The first read put the commits of every item in the commit cache, not only those of S-1.
  const { value: three, args: again } = run(() => itemHistory(ctx, items(ctx, ['S-1', 'S-2', 'T-1'])));
  assert.deepEqual(subcommands(again), ['rev-parse', 'is-shallow', 'cat-file']);
  for (const found of [one, three]) {
    assert.deepEqual(
      found.get('S-1')?.commits.map(({ subject }) => subject),
      ['chore: items', 'docs: a note', 'docs: the note moves out'],
    );
  }
  for (const id of ['S-2', 'T-1']) {
    assert.deepEqual(
      three.get(id)?.commits.map(({ subject }) => subject),
      ['chore: items'],
      id,
    );
  }
  assert.equal(git(ctx.backlogDir, 'status', '--porcelain'), '', 'git ignores the commit cache');
  // The commits of the three items from the cache are the commits from git.
  rmSync(cacheFile(ctx));
  assert.deepEqual(itemHistory(ctx, items(ctx, ['S-1', 'S-2', 'T-1'])), three);
});

/** Three items, and a store write that sets the status of two of them. */
async function threeItems() {
  const ctx = engineBacklog();
  await createItems(ctx, [
    { type: 'story', state: { status: 'draft', run: 'idle' } },
    { type: 'story', state: { status: 'draft', run: 'idle' } },
    { type: 'task', state: { status: 'draft', run: 'idle' } },
  ]);
  await storeWrite(ctx, { message: 'chore: refine' }, (w) => {
    w.state('S-1', { status: 'in_review', run: 'idle' });
    w.state('T-1', { status: 'done', run: 'idle' });
  });
  return ctx;
}

/** The statuses of the commits of S-1, S-2 and T-1 in `history`. */
const statuses = (history) => ['S-1', 'S-2', 'T-1'].map((id) => history.get(id)?.commits.map(({ status }) => status));

/** The statuses of `threeItems`. */
const THREE = [['draft', 'in_review'], ['draft'], ['draft', 'done']];

/** `itemHistory` of the three items of `ctx`. */
const readThree = (ctx) => itemHistory(ctx, items(ctx, ['S-1', 'S-2', 'T-1']));

test('itemHistory starts one git log and one git cat-file --batch for three items with an empty commit cache, and no git log when the cache holds the commit that is read', async (t) => {
  const ctx = await threeItems();
  const run = gitRuns(t, ctx);
  const { value: cold, args } = run(() => readThree(ctx));
  assert.deepEqual(subcommands(args), ['rev-parse', 'is-shallow', 'log', 'cat-file']);
  assert.equal(keptIn(ctx), headOf(ctx.backlogDir));
  const { value: warm, args: again } = run(() => readThree(ctx));
  assert.deepEqual(subcommands(again), ['rev-parse', 'is-shallow', 'cat-file']);
  assert.deepEqual(statuses(cold), THREE);
  assert.deepEqual(warm, cold);
});

test('after new commits, git log lists only the commits after the one that the commit cache holds, and an item that is created after it gets its commits', async (t) => {
  const ctx = await threeItems();
  readThree(ctx);
  const before = headOf(ctx.backlogDir);
  await storeWrite(ctx, { message: 'chore: approve' }, (w) => w.state('S-2', { status: 'refined', run: 'idle' }));
  await createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'idle' } }]);
  const all = () => itemHistory(ctx, items(ctx, ['S-1', 'S-2', 'T-1', 'S-3']));
  const { value: extended, args } = gitRuns(t, ctx)(all);
  assert.deepEqual(subcommands(args), ['rev-parse', 'is-shallow', 'merge-base', 'log', 'cat-file']);
  assert.deepEqual(args[3].slice(-2), [`${before}..${headOf(ctx.backlogDir)}`, '--']);
  assert.deepEqual(statuses(extended), [
    ['draft', 'in_review'],
    ['draft', 'refined'],
    ['draft', 'done'],
  ]);
  assert.deepEqual(
    extended.get('S-3')?.commits.map(({ status }) => status),
    ['draft'],
  );
  assert.equal(keptIn(ctx), headOf(ctx.backlogDir));
  // The same answer from the extended cache, and from a read of every commit.
  assert.deepEqual(all(), extended);
  rmSync(cacheFile(ctx));
  assert.deepEqual(all(), extended);
});

test('a commit cache whose kept commit is not in the history of HEAD, or that git does not have, is emptied and built again from every commit', async (t) => {
  const ctx = await threeItems();
  readThree(ctx);
  const old = keptIn(ctx);
  // A rewritten history: the newest commit gets a new id.
  git(ctx.backlogDir, 'commit', '-q', '--amend', '-m', 'chore: refine, rewritten');
  const run = gitRuns(t, ctx);
  const rewritten = (/** @type {boolean} */ lacks) => {
    const { value: history, args } = run(() => readThree(ctx));
    // The second git merge-base finds that the cache is not ahead of HEAD. A merge-base that fails
    // is followed by a git rev-parse of each commit, which finds the commit that git does not have.
    const checks = (/** @type {string[]} */ found) => ['merge-base', ...(lacks ? found : [])];
    assert.deepEqual(subcommands(args), [
      'rev-parse',
      'is-shallow',
      ...checks(['rev-parse']),
      'log',
      'cat-file',
      ...checks(['rev-parse', 'rev-parse']),
    ]);
    assert.deepEqual(
      args.find(([subcommand]) => subcommand === 'log')?.slice(-2),
      [headOf(ctx.backlogDir), '--'],
      'git log lists every commit',
    );
    assert.deepEqual(statuses(history), THREE);
    assert.deepEqual(
      history.get('S-1')?.commits.map(({ subject }) => subject),
      ['chore: items', 'chore: refine, rewritten'],
    );
    assert.equal(keptIn(ctx), headOf(ctx.backlogDir));
    assert.equal(
      withConnection(ctx, (db) => db.prepare('SELECT count(*) AS n FROM commits').get().n),
      2,
      'the commits of the old history are gone',
    );
    // The rebuilt cache gives the same commits.
    assert.deepEqual(readThree(ctx), history);
  };
  assert.notEqual(old, headOf(ctx.backlogDir));
  rewritten(false);
  withConnection(ctx, (db) => db.prepare('UPDATE kept SET sha = ?').run('0'.repeat(40)));
  rewritten(true);
});

test('a read of a commit older than the one that the commit cache holds lists every commit and leaves the cache as it is, also when a row that it reads is damaged', async (t) => {
  const damage = {
    'no damage': null,
    'an entry of {}': "UPDATE commits SET entry = '{}'",
    'a status that does not parse': "UPDATE item_commits SET status = 'draft' WHERE status IS NOT NULL",
    'a fault that is not a string': "UPDATE item_commits SET status = NULL, fault = '5' WHERE status IS NOT NULL",
  };
  for (const [name, sql] of Object.entries(damage)) {
    const ctx = await threeItems();
    const older = headOf(ctx.backlogDir);
    await storeWrite(ctx, { message: 'chore: approve' }, (w) => w.state('S-2', { status: 'refined', run: 'idle' }));
    readThree(ctx);
    const newer = keptIn(ctx);
    assert.notEqual(newer, older);
    if (sql !== null) withConnection(ctx, (db) => db.exec(sql));
    const bytes = readFileSync(cacheFile(ctx));
    // This run took its commit view at the older commit, and another process kept the newer one since.
    const { value, args } = gitRuns(t, ctx)(() => readThree({ ...ctx, commit: older }));
    assert.deepEqual(statuses(value), THREE, name);
    const expected = sql === null ? ['merge-base', 'log', 'cat-file', 'merge-base'] : ['log', 'cat-file', 'merge-base'];
    assert.deepEqual(subcommands(args), ['is-shallow', ...expected], name);
    assert.deepEqual(args.find(([subcommand]) => subcommand === 'log')?.slice(-2), [older, '--'], name);
    assert.equal(keptIn(ctx), newer, name);
    assert.deepEqual(readFileSync(cacheFile(ctx)), bytes, name);
  }
});

test('a commit cache of a higher schema version fails the read: the error names the file and both versions and says how to update bl, and the file stays as it is', async () => {
  const ctx = await threeItems();
  readThree(ctx);
  raiseVersion(ctx);
  const bytes = readFileSync(cacheFile(ctx));
  assert.throws(
    () => readThree(ctx),
    (/** @type {Error} */ error) => {
      assert.equal(
        error.message,
        `.bl/commits.sqlite has schema version ${VERSION + 1}, and this bl reads version ${VERSION}.\n` +
          'A newer bl wrote it. Update bl: run `npm run reinstall` in the bl checkout.',
      );
      return true;
    },
  );
  assert.deepEqual(readFileSync(cacheFile(ctx)), bytes);
});

test('an error of SQLite at the rollback or the close after the error of a higher schema version: the read and the write fail with the error of the version, and the file stays as it is', async (t) => {
  for (const at of ['ROLLBACK', 'close']) {
    // SQLite's IOERR, and CORRUPT, which `withCache` takes for a file to remove.
    for (const errcode of [10, 11]) {
      const ctx = await threeItems();
      readThree(ctx);
      raiseVersion(ctx);
      const bytes = readFileSync(cacheFile(ctx));
      const injected = () => Object.assign(new Error(`injected at ${at}`), { code: 'ERR_SQLITE_ERROR', errcode });
      const exec = DatabaseSync.prototype.exec;
      const close = DatabaseSync.prototype.close;
      const patched = [
        t.mock.method(DatabaseSync.prototype, 'exec', function (/** @type {string} */ sql) {
          if (at === 'ROLLBACK' && sql === 'ROLLBACK') throw injected();
          return exec.call(this, sql);
        }),
        t.mock.method(DatabaseSync.prototype, 'close', function () {
          close.call(this);
          if (at === 'close') throw injected();
        }),
      ];
      const version = { message: new RegExp(`schema version ${VERSION + 1}, and this bl`) };
      try {
        assert.throws(() => readThree(ctx), version, `${at}, ${errcode}: the read`);
        assert.throws(
          () => writeCache(ctx, null, null, headOf(ctx.backlogDir), []),
          version,
          `${at}, ${errcode}: the write`,
        );
      } finally {
        for (const mock of patched) mock.mock.restore();
      }
      assert.deepEqual(readFileSync(cacheFile(ctx)), bytes, `${at}, ${errcode}`);
    }
  }
});

test('a write that read another kept commit leaves the cache, its schema version and its rows as they are, also when the cache is now of a lower version', async () => {
  for (const version of [VERSION, VERSION - 1]) {
    const ctx = await threeItems();
    const read = headOf(ctx.backlogDir);
    readThree(ctx);
    await storeWrite(ctx, { message: 'chore: approve' }, (w) => w.state('S-2', { status: 'refined', run: 'idle' }));
    const other = headOf(ctx.backlogDir);
    // Another process kept another commit, and an older bl wrote the file with its own version.
    withConnection(ctx, (db) => {
      db.prepare('UPDATE kept SET sha = ?').run(other);
      db.exec(`PRAGMA user_version = ${version}`);
    });
    const bytes = readFileSync(cacheFile(ctx));
    for (const base of [read, null]) writeCache(ctx, read, base, other, []);
    assert.deepEqual(readFileSync(cacheFile(ctx)), bytes, String(version));
  }
});

test('a commit cache of a lower schema version is emptied and built again with this schema', async (t) => {
  const ctx = await threeItems();
  mkdirSync(join(ctx.backlogDir, '.bl'), { recursive: true });
  // Version 1, of a bl from before the cache's mark.
  withConnection(ctx, (db) =>
    db.exec('CREATE TABLE kept (other TEXT); INSERT INTO kept VALUES (1); PRAGMA user_version = 1;'),
  );
  assert.deepEqual(statuses(historyTwice(t, ctx, items(ctx, ['S-1', 'S-2', 'T-1']))), THREE);
  assert.equal(keptIn(ctx), headOf(ctx.backlogDir));
  assert.equal(
    withConnection(ctx, (db) => db.prepare('PRAGMA user_version').get().user_version),
    VERSION,
  );
});

test('a commit cache of a lower schema version with the rows of version 1, or with a table of AUTOINCREMENT, is built again with this schema, and the next read takes the commits from it', async (t) => {
  const schemas = {
    // The schema of version 1, filled: item_commits references commits.
    'version 1':
      'CREATE TABLE kept (sha TEXT NOT NULL);' +
      'CREATE TABLE commits (seq INTEGER PRIMARY KEY, entry TEXT NOT NULL);' +
      'CREATE TABLE item_commits (path TEXT NOT NULL, seq INTEGER NOT NULL REFERENCES commits, status TEXT,' +
      ' PRIMARY KEY (path, seq)) WITHOUT ROWID;' +
      `INSERT INTO kept VALUES ('${'0'.repeat(40)}'); INSERT INTO commits VALUES (1, '{}');` +
      "INSERT INTO item_commits VALUES ('stories/S1-x', 1, 'draft'); PRAGMA user_version = 1;",
    // SQLite keeps the numbers of an AUTOINCREMENT table in its own table, sqlite_sequence.
    autoincrement:
      'CREATE TABLE commits (seq INTEGER PRIMARY KEY AUTOINCREMENT, entry TEXT NOT NULL);' +
      "INSERT INTO commits (entry) VALUES ('{}'); PRAGMA user_version = 1;",
  };
  for (const [name, schema] of Object.entries(schemas)) {
    const ctx = await threeItems();
    mkdirSync(join(ctx.backlogDir, '.bl'), { recursive: true });
    withConnection(ctx, (db) => db.exec(schema));
    assert.deepEqual(statuses(readThree(ctx)), THREE, name);
    assert.equal(
      withConnection(ctx, (db) => db.prepare('PRAGMA user_version').get().user_version),
      VERSION,
      name,
    );
    assert.equal(keptIn(ctx), headOf(ctx.backlogDir), name);
    const { value, args } = gitRuns(t, ctx)(() => readThree(ctx));
    assert.deepEqual(subcommands(args), ['rev-parse', 'is-shallow', 'cat-file'], `${name}: no git log`);
    assert.deepEqual(statuses(value), THREE, name);
  }
});

test('another file at .bl/commits.sqlite, through a symbolic link, a hard link or a link of .bl, or another database there: the read gives the right commits, and the file stays as it is', async () => {
  // Another database whose table has a name of the cache's, one with a table of its own, and a text file.
  const others = {
    'a table commits': "CREATE TABLE commits (message TEXT); INSERT INTO commits VALUES ('keep me');",
    'a table notes': "CREATE TABLE notes (text TEXT); INSERT INTO notes VALUES ('keep me');",
    'a text file': null,
  };
  for (const how of ['symbolic link', 'hard link', 'link of .bl', 'no link']) {
    for (const [what, sql] of Object.entries(others)) {
      // The cache's own file is the cache: a text file there is removed and built again.
      if (how === 'no link' && sql === null) continue;
      const ctx = await threeItems();
      const other = mkTempDir('bl-history-other-db-');
      const file = join(other, 'commits.sqlite');
      if (sql === null) writeFileSync(file, 'a text file\n'.repeat(400));
      else {
        const db = new DatabaseSync(file);
        db.exec(sql);
        db.close();
      }
      const bytes = readFileSync(file);
      const dotBl = join(ctx.backlogDir, '.bl');
      if (how === 'link of .bl') {
        rmSync(dotBl, { recursive: true, force: true });
        symlinkSync(other, dotBl);
      } else if (how === 'no link') {
        mkdirSync(dotBl, { recursive: true });
        writeFileSync(cacheFile(ctx), bytes);
      } else {
        mkdirSync(dotBl, { recursive: true });
        (how === 'symbolic link' ? symlinkSync : linkSync)(file, cacheFile(ctx));
      }
      for (let run = 0; run < 2; run += 1) assert.deepEqual(statuses(readThree(ctx)), THREE, `${how}, ${what}`);
      assert.deepEqual(readFileSync(how === 'no link' ? cacheFile(ctx) : file), bytes, `${how}, ${what}`);
    }
  }
});

test('a newer bl that raises the schema version after the commit cache is opened and before a transaction starts: the read fails with the error of a higher version, and the file keeps the newer schema', async (t) => {
  // `begin` is the statement that starts the transaction in which the newer bl comes first.
  const cases = [
    { name: 'the write of a new file, which gives it the schema', fill: false, begin: 'BEGIN IMMEDIATE' },
    { name: 'the read of a filled cache', fill: true, begin: 'BEGIN' },
    { name: 'the write of a filled cache', fill: true, begin: 'BEGIN IMMEDIATE' },
  ];
  const exec = DatabaseSync.prototype.exec;
  for (const { name, fill, begin } of cases) {
    const ctx = await threeItems();
    mkdirSync(join(ctx.backlogDir, '.bl'), { recursive: true });
    if (fill) readThree(ctx);
    else withConnection(ctx, () => {});
    // A new commit, so that the read writes the cache.
    await storeWrite(ctx, { message: 'chore: approve' }, (w) => w.state('S-2', { status: 'refined', run: 'idle' }));
    const before = fill ? keptIn(ctx) : undefined;
    let raised = false;
    const patched = t.mock.method(DatabaseSync.prototype, 'exec', function (/** @type {string} */ sql) {
      if (!raised && sql === begin) {
        raised = true;
        withConnection(ctx, (other) => other.exec('CREATE TABLE newer (x)'));
        raiseVersion(ctx);
      }
      return exec.call(this, sql);
    });
    try {
      assert.throws(() => readThree(ctx), { message: new RegExp(`schema version ${VERSION + 1}, and this bl`) }, name);
    } finally {
      patched.mock.restore();
    }
    assert.ok(raised, name);
    withConnection(ctx, (db) => {
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, VERSION + 1, name);
      assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'newer'").get(), name);
    });
    if (fill) assert.equal(keptIn(ctx), before, name);
  }
});

test('a commit cache file that is not a database is removed and built again', async (t) => {
  const ctx = await threeItems();
  mkdirSync(join(ctx.backlogDir, '.bl'), { recursive: true });
  writeFileSync(cacheFile(ctx), 'a text file, as a hand edit leaves it\n'.repeat(200));
  assert.deepEqual(statuses(historyTwice(t, ctx, items(ctx, ['S-1', 'S-2', 'T-1']))), THREE);
  assert.equal(keptIn(ctx), headOf(ctx.backlogDir));
});

test('a damaged row or kept commit of the commit cache gives no commit: the read lists every commit from git and builds the cache again, and the next read takes the commits from it', async (t) => {
  const damage = {
    'an entry of null': "UPDATE commits SET entry = 'null'",
    'an entry that is an array': "UPDATE commits SET entry = '[]'",
    'an entry with only a subject': `UPDATE commits SET entry = '{"subject":"x"}'`,
    'an entry that does not parse': "UPDATE commits SET entry = '{'",
    'an entry with an empty sha': "UPDATE commits SET entry = json_set(entry, '$.sha', '')",
    'an entry with an at that is not a time': "UPDATE commits SET entry = json_set(entry, '$.at', 'yesterday')",
    'an entry with a fault': "UPDATE commits SET entry = json_set(entry, '$.fault', 'fake')",
    'an entry with a status': "UPDATE commits SET entry = json_set(entry, '$.status', 'done')",
    'a status that is not a string': "UPDATE item_commits SET status = '5' WHERE status IS NOT NULL",
    'a status that does not parse': "UPDATE item_commits SET status = 'draft' WHERE status IS NOT NULL",
    'a status and a fault': `UPDATE item_commits SET fault = '"fake"' WHERE status IS NOT NULL`,
    'a row of item_commits with no commit': 'PRAGMA foreign_keys = OFF; DELETE FROM commits WHERE seq = 1',
    'a kept commit that is a name, HEAD': "UPDATE kept SET sha = 'HEAD'",
    'a kept commit that is a name, main': "UPDATE kept SET sha = 'main'",
    'a kept commit with a NUL': 'UPDATE kept SET sha = sha || char(0)',
    'two kept commits': 'INSERT INTO kept SELECT sha FROM kept',
  };
  for (const [name, sql] of Object.entries(damage)) {
    const ctx = await threeItems();
    readThree(ctx);
    withConnection(ctx, (db) => db.exec(sql));
    // A new commit, which a damaged kept commit could hide.
    await storeWrite(ctx, { message: 'chore: approve' }, (w) => w.state('S-2', { status: 'refined', run: 'idle' }));
    const run = gitRuns(t, ctx);
    const { value, args } = run(() => readThree(ctx));
    const logs = args.filter(([subcommand]) => subcommand === 'log');
    assert.deepEqual(
      logs.map((log) => log.slice(-2)),
      [[headOf(ctx.backlogDir), '--']],
      `${name}: git log lists every commit`,
    );
    const { value: again, args: cachedArgs } = run(() => readThree(ctx));
    assert.deepEqual(subcommands(cachedArgs), ['rev-parse', 'is-shallow', 'cat-file'], `${name}: no git log`);
    rmSync(cacheFile(ctx));
    const want = readThree(ctx);
    assert.deepEqual(
      statuses(want),
      [
        ['draft', 'in_review'],
        ['draft', 'refined'],
        ['draft', 'done'],
      ],
      name,
    );
    assert.deepEqual(value, want, name);
    assert.deepEqual(again, want, name);
  }
});

test('a committed status that is not valid UTF-16 stays as it is in the commit cache', (t) => {
  const ctx = engineBacklog();
  const dir = join(ctx.backlogDir, 'stories', 'S1-old');
  mkdirSync(dir, { recursive: true });
  // An unpaired surrogate, which JSON allows as an escape.
  writeFileSync(join(dir, 'state.json'), '{ "status": "\\ud800" }\n');
  git(ctx.backlogDir, 'add', '.');
  git(ctx.backlogDir, 'commit', '-q', '-m', 'feat: an old story');
  assert.deepEqual(
    itemCommits(t, ctx, items(ctx, ['S-1']))
      .get('S-1')
      ?.map(({ status }) => status),
    ['\ud800'],
  );
});

test('a commit cache that another process is writing: the read does not wait, gives the right commits and leaves the cache as it is', async (t) => {
  const ctx = await threeItems();
  readThree(ctx);
  const before = keptIn(ctx);
  await storeWrite(ctx, { message: 'chore: approve' }, (w) => w.state('S-2', { status: 'refined', run: 'idle' }));
  const want = [
    ['draft', 'in_review'],
    ['draft', 'refined'],
    ['draft', 'done'],
  ];
  withConnection(ctx, (other) => {
    // The other process has started its write: this read takes the kept commits, and its own write is refused.
    other.exec('BEGIN IMMEDIATE');
    assert.deepEqual(statuses(readThree(ctx)), want);
    other.exec('ROLLBACK');
    assert.equal(keptIn(ctx), before);
    // The other process is at the end of its write: this read gets nothing from the cache.
    other.exec('BEGIN EXCLUSIVE');
    const { value, args } = gitRuns(t, ctx)(() => readThree(ctx));
    assert.deepEqual(statuses(value), want);
    assert.deepEqual(subcommands(args), ['rev-parse', 'log', 'cat-file']);
    assert.deepEqual(args[1].slice(-2), [headOf(ctx.backlogDir), '--'], 'git log lists every commit');
    other.exec('ROLLBACK');
  });
  assert.equal(keptIn(ctx), before);
  assert.deepEqual(statuses(readThree(ctx)), want);
  assert.equal(keptIn(ctx), headOf(ctx.backlogDir));
  assert.deepEqual(statuses(readFromCache(t, ctx)), want);
});

/** `readThree`, which must take the commits from the commit cache: it starts no `git log`. */
function readFromCache(t, ctx) {
  const { value, args } = gitRuns(t, ctx)(() => readThree(ctx));
  assert.ok(!subcommands(args).includes('log'), 'the read takes the commits from the commit cache');
  return value;
}

test(
  'a .bl that this user cannot make, or in which this user cannot remove a cache file that is not a database: the read gives the right commits and does not fail, and the next read with the rights back builds the cache',
  { skip: process.getuid?.() === 0 },
  async (t) => {
    for (const where of ['the backlog', '.bl']) {
      const ctx = await threeItems();
      const dotBl = join(ctx.backlogDir, '.bl');
      let locked;
      if (where === 'the backlog') {
        rmSync(dotBl, { recursive: true, force: true });
        locked = ctx.backlogDir;
      } else {
        readThree(ctx);
        writeFileSync(cacheFile(ctx), 'a text file, as a hand edit leaves it\n'.repeat(200));
        locked = dotBl;
      }
      try {
        chmodSync(locked, 0o555);
        assert.deepEqual(statuses(readThree(ctx)), THREE, where);
        assert.deepEqual(statuses(readThree(ctx)), THREE, where);
      } finally {
        chmodSync(locked, 0o755);
      }
      assert.deepEqual(statuses(readThree(ctx)), THREE, where);
      assert.equal(keptIn(ctx), headOf(ctx.backlogDir), where);
      assert.deepEqual(statuses(readFromCache(t, ctx)), THREE, where);
    }
  },
);

test(
  'a commit cache that this user cannot write or cannot open: the read gives the right commits and does not fail',
  { skip: process.getuid?.() === 0 },
  async (t) => {
    const ctx = await threeItems();
    readThree(ctx);
    const before = keptIn(ctx);
    await storeWrite(ctx, { message: 'chore: approve' }, (w) => w.state('S-2', { status: 'refined', run: 'idle' }));
    const want = [
      ['draft', 'in_review'],
      ['draft', 'refined'],
      ['draft', 'done'],
    ];
    try {
      // A read-only file: the read takes the kept commits, and its write fails with SQLite's READONLY.
      chmodSync(cacheFile(ctx), 0o444);
      assert.deepEqual(statuses(readThree(ctx)), want);
      assert.equal(keptIn(ctx), before);
      // A file that this user cannot open: the read fails with SQLite's CANTOPEN, and git gives every commit.
      chmodSync(cacheFile(ctx), 0o000);
      assert.deepEqual(statuses(readThree(ctx)), want);
    } finally {
      chmodSync(cacheFile(ctx), 0o644);
    }
    assert.equal(keptIn(ctx), before);
    // With the rights back, the read extends the cache, and the next one takes the commits from it.
    assert.deepEqual(statuses(readThree(ctx)), want);
    assert.equal(keptIn(ctx), headOf(ctx.backlogDir));
    assert.deepEqual(statuses(readFromCache(t, ctx)), want);
  },
);

test('statusTimeline merges the state entries and the commits in time order and drops a repeated status', () => {
  const log = [
    { at: '2026-03-01T00:00:00Z', event: 'created', by: 'operator' },
    { at: '2026-03-01T00:01:00Z', event: 'flow_start', entry: 'refine', status: 'draft', by: 'operator' },
    { at: '2026-03-01T00:01:30.5Z', event: 'signature', section: 'Plan', principal: 'p', sha256: 'x', sig: 'y' },
    { at: '2026-03-01T00:03:00Z', event: 'flow_end', ended: 'stop', status: 'refined', commits: [] },
  ];
  const commits = [
    { sha: 'a', at: '2026-03-01T00:00:00Z', subject: 'chore: items', status: 'draft' },
    { sha: 'b', at: '2026-03-01T00:02:00Z', subject: 'refine: write', status: 'in_review' },
    { sha: 'c', at: '2026-03-01T00:03:00Z', subject: 'refine: end', status: 'refined' },
    { sha: 'd', at: '2026-02-01T00:00:00Z', subject: 'docs: legacy' },
  ];
  assert.deepEqual(statusTimeline(log, commits), [
    { at: '2026-03-01T00:00:00Z', status: 'draft' },
    { at: '2026-03-01T00:02:00Z', status: 'in_review' },
    { at: '2026-03-01T00:03:00Z', status: 'refined' },
  ]);
});

test('statusTimeline keeps distinct statuses within one second', () => {
  // In a second with a commit, every commit stays in git's order and the log entries stay out; in a
  // second with no commit, every log entry stays in file order. Then a repeated status is dropped.
  const [T0, T1, T2] = ['2026-03-01T00:00:00Z', '2026-03-01T00:00:01Z', '2026-03-01T00:00:02Z'];
  const commit = (/** @type {string} */ at, /** @type {string} */ status) => ({ sha: 'x', at, subject: 's', status });
  const entry = (/** @type {string} */ event, /** @type {string} */ at, /** @type {string} */ status) => ({
    event,
    at,
    status,
  });
  const cases = [
    {
      name: 'a force entry of an earlier commit in the second of a later commit',
      log: [entry('force', T1, 'draft')],
      commits: [commit(T0, 'draft'), commit(T1, 'draft'), commit(T1, 'refined')],
      want: [
        { at: T0, status: 'draft' },
        { at: T1, status: 'refined' },
      ],
    },
    {
      name: 'a reset entry of an earlier commit in the second of a later commit',
      log: [entry('reset', T1, 'draft')],
      commits: [commit(T0, 'refined'), commit(T1, 'draft'), commit(T1, 'in_review')],
      want: [
        { at: T0, status: 'refined' },
        { at: T1, status: 'draft' },
        { at: T1, status: 'in_review' },
      ],
    },
    {
      name: 'flow_start and flow_end entries in the second of the flow commits',
      log: [entry('flow_start', T1, 'draft'), entry('flow_end', T1, 'refined')],
      commits: [commit(T0, 'draft'), commit(T1, 'draft'), commit(T1, 'in_review'), commit(T1, 'refined')],
      want: [
        { at: T0, status: 'draft' },
        { at: T1, status: 'in_review' },
        { at: T1, status: 'refined' },
      ],
    },
    {
      name: 'several commits in one second, with no log entry',
      log: [],
      commits: [commit(T1, 'draft'), commit(T1, 'in_review'), commit(T1, 'refined')],
      want: [
        { at: T1, status: 'draft' },
        { at: T1, status: 'in_review' },
        { at: T1, status: 'refined' },
      ],
    },
    {
      name: 'several commits in one second that return to an earlier status',
      log: [],
      commits: [commit(T1, 'draft'), commit(T1, 'refined'), commit(T1, 'draft')],
      want: [
        { at: T1, status: 'draft' },
        { at: T1, status: 'refined' },
        { at: T1, status: 'draft' },
      ],
    },
    {
      name: 'log entries in a second with no commit: every one, in file order',
      log: [entry('force', T1, 'done'), entry('reset', T1, 'refined')],
      commits: [commit(T0, 'draft')],
      want: [
        { at: T0, status: 'draft' },
        { at: T1, status: 'done' },
        { at: T1, status: 'refined' },
      ],
    },
    {
      name: 'log entries in a second with no commit, the same status twice',
      log: [entry('force', T1, 'done'), entry('reset', T1, 'done'), entry('force', T1, 'refined')],
      commits: [commit(T0, 'draft')],
      want: [
        { at: T0, status: 'draft' },
        { at: T1, status: 'done' },
        { at: T1, status: 'refined' },
      ],
    },
    {
      name: 'a commit with no status does not keep the log entries of its second out',
      log: [entry('force', T1, 'done')],
      commits: [commit(T0, 'draft'), { sha: 'y', at: T1, subject: 'docs: legacy' }],
      want: [
        { at: T0, status: 'draft' },
        { at: T1, status: 'done' },
      ],
    },
    {
      name: "a log entry with a part of a second, in a commit's second",
      log: [entry('reset', '2026-03-01T00:00:01.5Z', 'refined')],
      commits: [commit(T0, 'draft'), commit(T1, 'in_progress')],
      want: [
        { at: T0, status: 'draft' },
        { at: T1, status: 'in_progress' },
      ],
    },
    {
      name: 'log entries out of time order in the file',
      log: [entry('force', T2, 'done'), entry('reset', '2026-03-01T00:00:01.5Z', 'refined')],
      commits: [commit(T0, 'draft')],
      want: [
        { at: T0, status: 'draft' },
        { at: '2026-03-01T00:00:01.5Z', status: 'refined' },
        { at: T2, status: 'done' },
      ],
    },
  ];
  for (const { name, log, commits, want } of cases) assert.deepEqual(statusTimeline(log, commits), want, name);
});

test('a status that a flow sets between its flow_start and its flow_end, with no log entry, is in the timeline', async (t) => {
  const ctx = engineBacklog();
  await draftStory(ctx, '2026-03-01T00:00:00Z');
  const flow = { trailers: ['Bl-Flow: story', `Bl-Step: ${BOX}`] };
  const start = { at: '2026-03-01T00:01:00Z', event: 'flow_start', entry: 'refine', status: 'draft', by: 'operator' };
  await at('2026-03-01T00:01:00Z', () =>
    storeWrite(ctx, { message: 'refine: start', ...flow }, (w) => {
      w.state('S-1', { status: 'draft', run: `active: ${BOX}` });
      w.log('S-1', start);
    }),
  );
  await at('2026-03-01T00:02:00Z', () =>
    storeWrite(ctx, { message: 'refine: write', ...flow }, (w) =>
      w.state('S-1', { status: 'in_review', run: `active: ${BOX}` }),
    ),
  );
  await at('2026-03-01T00:03:00Z', () =>
    storeWrite(ctx, { message: 'refine: end', ...flow }, (w) => {
      w.state('S-1', { status: 'refined', run: 'idle' });
      w.log('S-1', { at: '2026-03-01T00:03:00Z', event: 'flow_end', ended: 'stop', status: 'refined', commits: [] });
    }),
  );
  const list = items(ctx, ['S-1']);
  const timeline = statusTimeline(itemLogs(ctx, list).get('S-1') ?? [], itemCommits(t, ctx, list).get('S-1') ?? []);
  assert.deepEqual(timeline, [
    { at: '2026-03-01T00:00:00Z', status: 'draft' },
    { at: '2026-03-01T00:02:00Z', status: 'in_review' },
    { at: '2026-03-01T00:03:00Z', status: 'refined' },
  ]);
});

test('flow writes of two statuses in one second, with no log entry, both stay in the timeline', async (t) => {
  const ctx = engineBacklog();
  await draftStory(ctx, '2026-03-01T00:00:00Z');
  const T = '2026-03-02T00:00:00Z';
  for (const status of ['in_review', 'refined']) {
    await at(T, () =>
      storeWrite(ctx, { message: `refine: ${status}`, trailers: ['Bl-Flow: story'] }, (w) =>
        w.state('S-1', { status, run: 'idle' }),
      ),
    );
  }
  const { log, commits } = historyTwice(t, ctx, items(ctx, ['S-1'])).get('S-1') ?? { log: [], commits: [] };
  assert.deepEqual(statusTimeline(log, commits), [
    { at: '2026-03-01T00:00:00Z', status: 'draft' },
    { at: T, status: 'in_review' },
    { at: T, status: 'refined' },
  ]);
});
