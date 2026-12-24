/**
 * `bl-validate` and `bl-validate <id>...` (F-145, "The program"; D-421, D-462, D-621) as a process
 * on a uTop backlog, through `bl-validate-utop-steps.js`, and `next/bin/bl-validate` itself.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { checkValue } from '../config/check.js';
import { itemDir } from '../store/items.js';
import { appendLine, LOG } from '../store/jsonl.js';
import { storeWrite } from '../store/write.js';
import { createItems, setGraph } from '../test/helpers/engine-backlog.js';
import { spawnToFiles } from '../test/helpers/spawn-files.js';
import { blNextEnv, blNextOn, utopBacklog } from '../test/helpers/utop-backlog.js';
import { VALIDATE_RECORD_SCHEMA } from './validate-record.js';

/** bl-validate with the fake steps of the uTop flow set, which its start needs. */
const WITH_UTOP_STEPS = fileURLToPath(new URL('../test/helpers/bl-validate-utop-steps.js', import.meta.url));

/** The program itself, with the real step catalogue. */
const BL_VALIDATE = fileURLToPath(new URL('../bin/bl-validate', import.meta.url));

/**
 * Run `bl-validate <argv>` on the backlog of `ctx` from its fixture home, and give its exit
 * status, stderr and stdout's records, each line checked against `VALIDATE_RECORD_SCHEMA`.
 */
async function blValidate(ctx, argv = [], bin = WITH_UTOP_STEPS) {
  const home = dirname(ctx.backlogDir);
  const env = blNextEnv(home, { BL_BACKLOG_DIR: ctx.backlogDir });
  const { status, stdout, stderr } = await spawnToFiles(process.execPath, [bin, ...argv], { cwd: home, env }).closed;
  const records = stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  for (const record of records)
    assert.deepEqual(checkValue(VALIDATE_RECORD_SCHEMA, record), [], JSON.stringify(record));
  return { status, stderr, records, stdout };
}

/**
 * A uTop backlog that passes every check: the features F-1 (open) and F-2 (closed), the
 * stories S-1 and S-2, S-1 in F-1, and S-3, whose `created` entry names S-2.
 */
async function backlog() {
  const ctx = utopBacklog();
  await createItems(ctx, [
    { type: 'feature', state: { status: 'in_progress', run: 'idle' } },
    { type: 'feature', state: { status: 'done', run: 'idle' } },
    { type: 'story', state: { status: 'draft', run: 'idle' } },
    { type: 'story', state: { status: 'draft', run: 'idle' } },
  ]);
  await storeWrite(ctx, { message: 'chore: S-3' }, (w) =>
    w.create('story', 'three', { state: { status: 'draft', run: 'idle' }, by: 'operator', items: { found_by: 'S-2' } }),
  );
  await setGraph(ctx, 'containment', { 'S-1': { unit: 'F-1' } });
  return ctx;
}

/** Write `text` to the backlog file `path` by hand, as a direct edit does. */
const edit = (ctx, path, text) => writeFileSync(join(ctx.backlogDir, path), text);

/**
 * Hand edits that no write checked: S-1's `attributes.json` holds a key its type does not
 * declare, S-2's directory is gone (S-3's log names it), and the containment file puts S-3 in
 * the closed F-2 and holds an entry for S-9, which is no item.
 */
function breakBacklog(ctx) {
  edit(ctx, `${itemDir(ctx, 'S-1').path}/attributes.json`, '{ "bogus": true }\n');
  rmSync(join(ctx.backlogDir, itemDir(ctx, 'S-2').path), { recursive: true });
  edit(
    ctx,
    'graphs/containment.json',
    JSON.stringify({ 'S-1': { unit: 'F-1' }, 'S-3': { unit: 'F-2' }, 'S-9': { unit: 'F-1' } }),
  );
}

/** The records of `breakBacklog`, by item. */
const BROKEN = {
  'S-1': {
    where: 'S-1',
    rule: 'additionalProperties',
    message: 'attributes.json: additionalProperties at /bogus: must NOT have additional properties',
  },
  'S-9': { where: 'S-9', rule: 'no-item', message: 'graphs/containment.json: no-item: S-9 is no item in the backlog' },
  'S-3 parent': {
    where: 'S-3',
    rule: 'closed-parent',
    message:
      'graphs/containment.json: closed-parent at /S-3/unit: the open item S-3 (draft) has the closed parent F-2 (done)',
  },
};

test('bl-validate on a backlog that passes every check prints nothing and exits 0', async () => {
  const ctx = await backlog();
  assert.deepEqual(await blValidate(ctx), { status: 0, stderr: '', records: [], stdout: '' });
});

test('bl-validate prints one record per finding of a broken item file and an untouched graph entry, none for a log line that names a deleted item (D-625), and exits 1', async () => {
  const ctx = await backlog();
  breakBacklog(ctx);
  const { status, stderr, records } = await blValidate(ctx);
  assert.equal(stderr, '');
  assert.deepEqual(records, [BROKEN['S-1'], BROKEN['S-9'], BROKEN['S-3 parent']]);
  assert.equal(status, 1);
});

test('bl-validate and bl-validate <id> print nothing and exit 0 when a log line names a deleted item (D-625), and bl-validate <id> reports a log line that fails its schema', async () => {
  const ctx = await backlog();
  // S-3's `created` entry names S-2.
  rmSync(join(ctx.backlogDir, itemDir(ctx, 'S-2').path), { recursive: true });
  const nothing = { status: 0, stderr: '', records: [], stdout: '' };
  assert.deepEqual(await blValidate(ctx), nothing);
  assert.deepEqual(await blValidate(ctx, ['S-3']), nothing);
  // A line that fails the log entry's schema is still a finding.
  const log = `${itemDir(ctx, 'S-3').path}/${LOG}`;
  const text = readFileSync(join(ctx.backlogDir, log), 'utf8');
  edit(ctx, log, appendLine(text, { at: '2026-12-09T10:00:00Z', event: 'created', items: {} }));
  const { status, stderr, records } = await blValidate(ctx, ['S-3']);
  assert.equal(stderr, '');
  assert.deepEqual(records, [
    { where: 'S-3', rule: 'required', message: "log.jsonl line 2: required at /by: must have required property 'by'" },
  ]);
  assert.equal(status, 1);
});

test('bl-validate <id>... reports only the named items and their edges, and no-item for an id that names no item', async () => {
  const ctx = await backlog();
  breakBacklog(ctx);
  const named = await blValidate(ctx, ['S-3', 'S-7']);
  assert.equal(named.stderr, '');
  assert.deepEqual(named.records, [
    { where: 'S-7', rule: 'no-item', message: 'stories: no-item: there is no item S-7 in the backlog' },
    BROKEN['S-3 parent'],
  ]);
  assert.equal(named.status, 1);
  // S-9's entry, which names no item, names F-1: an edge that F-1 takes part in.
  assert.deepEqual((await blValidate(ctx, ['F-1'])).records, [BROKEN['S-9']]);
  // A closed parent takes part in its open child's edge, which the whole run gives under the child.
  assert.deepEqual((await blValidate(ctx, ['F-2'])).records, [BROKEN['S-3 parent']]);
});

test('bl-validate reports the rule status for a dependency status key that the gated item type does not have (F-206 D1)', async () => {
  const ctx = await backlog();
  edit(
    ctx,
    'graphs/dependency.json',
    JSON.stringify({ 'S-2': { in_progres: [{ 'S-1': 'status == "implemented"' }] } }),
  );
  const { status, records } = await blValidate(ctx, ['S-2']);
  assert.deepEqual(records, [
    {
      where: 'S-2',
      rule: 'status',
      message: 'graphs/dependency.json: status at /S-2/in_progres: the type story has no status in_progres',
    },
  ]);
  assert.equal(status, 1);
});

test('bl-validate gives a record for each unreadable item, graph or backlog.yaml and still checks the rest', async () => {
  const yamlOf = (/** @type {any} */ ctx) => readFileSync(join(ctx.backlogDir, 'backlog.yaml'), 'utf8');
  const s3 = (/** @type {any} */ ctx) => join(ctx.backlogDir, itemDir(ctx, 'S-3').path);
  /** Each case: a hand edit, the argv, and the records as [where, rule]; S-1's attributes are broken too. */
  const cases = [
    {
      what: 'two directories for one id',
      edit: (/** @type {any} */ ctx) => cpSync(s3(ctx), join(ctx.backlogDir, 'stories/S3-other'), { recursive: true }),
      argv: [],
      want: [
        ['S-3', 'duplicate'],
        ['S-1', 'additionalProperties'],
      ],
    },
    {
      what: 'two directories for an id that is not named',
      edit: (/** @type {any} */ ctx) => cpSync(s3(ctx), join(ctx.backlogDir, 'stories/S3-other'), { recursive: true }),
      argv: ['S-1'],
      want: [['S-1', 'additionalProperties']],
    },
    {
      what: 'an item file that is a directory',
      edit: (/** @type {any} */ ctx) => {
        rmSync(join(s3(ctx), 'index.md'));
        mkdirSync(join(s3(ctx), 'index.md'));
      },
      argv: [],
      want: [
        ['S-1', 'additionalProperties'],
        ['S-3', 'read'],
      ],
    },
    {
      what: 'an item file that links out of the backlog',
      edit: (/** @type {any} */ ctx) => {
        rmSync(join(s3(ctx), 'index.md'));
        symlinkSync(join(dirname(ctx.backlogDir), 'outside.md'), join(s3(ctx), 'index.md'));
        writeFileSync(join(dirname(ctx.backlogDir), 'outside.md'), '# Outside\n');
      },
      argv: [],
      want: [
        ['S-1', 'additionalProperties'],
        ['S-3', 'read'],
      ],
    },
    {
      what: 'an id_prefixes type with no item definition',
      edit: (/** @type {any} */ ctx) =>
        edit(ctx, 'backlog.yaml', yamlOf(ctx).replace('S: story', 'S: story, Z: zebra')),
      argv: [],
      want: [['backlog.yaml', 'id_prefixes']],
    },
    {
      what: 'with ids, a graph file that is not JSON',
      edit: (/** @type {any} */ ctx) => edit(ctx, 'graphs/containment.json', '<<<<<<< HEAD\n{}\n'),
      argv: ['S-1'],
      want: [
        ['S-1', 'additionalProperties'],
        ['graphs/containment.json', 'schema'],
      ],
    },
    {
      what: 'with ids, a graph file that fails its schema',
      edit: (/** @type {any} */ ctx) => edit(ctx, 'graphs/containment.json', '[]'),
      argv: ['S-1'],
      want: [
        ['S-1', 'additionalProperties'],
        ['graphs/containment.json', 'schema'],
      ],
    },
    {
      what: 'a backlog.yaml that is not YAML',
      edit: (/** @type {any} */ ctx) => edit(ctx, 'backlog.yaml', `${yamlOf(ctx)}a: [\n`),
      argv: [],
      want: [['backlog.yaml', 'yaml']],
    },
  ];
  for (const { what, edit: change, argv, want } of cases) {
    const ctx = await backlog();
    edit(ctx, `${itemDir(ctx, 'S-1').path}/attributes.json`, '{ "bogus": true }\n');
    change(ctx);
    const { status, stderr, records } = await blValidate(ctx, argv);
    assert.equal(stderr, '', what);
    assert.deepEqual(
      records.map((record) => [record.where, record.rule]),
      want,
      what,
    );
    assert.equal(status, 1, what);
  }
});

test('bl-validate run in a backlog whose backlog.yaml does not parse prints the yaml record without BL_BACKLOG_DIR', async () => {
  // Each case: how the file is broken; each is run beside the backlog and inside it.
  const cases = [
    ['a syntax error', (/** @type {string} */ yaml) => `${yaml}a: [\n`],
    ['merge conflict markers', (/** @type {string} */ yaml) => `<<<<<<< HEAD\n${yaml}=======\n${yaml}>>>>>>> x\n`],
    ['a duplicate key', (/** @type {string} */ yaml) => `${yaml}repos: {}\n`],
  ];
  for (const [what, broken] of cases) {
    const ctx = await backlog();
    const file = join(ctx.backlogDir, 'backlog.yaml');
    writeFileSync(file, /** @type {Function} */ (broken)(readFileSync(file, 'utf8')));
    const home = dirname(ctx.backlogDir);
    const env = blNextEnv(home, {});
    delete env.BL_BACKLOG_DIR;
    for (const cwd of [home, ctx.backlogDir]) {
      const { status, stdout, stderr } = await spawnToFiles(process.execPath, [WITH_UTOP_STEPS], { cwd, env }).closed;
      const records = stdout
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      assert.equal(stderr, '', `${what} from ${cwd}`);
      assert.ok(records.length > 0, `${what} from ${cwd}`);
      assert.deepEqual(new Set(records.map(({ where, rule }) => `${where} ${rule}`)), new Set(['backlog.yaml yaml']));
      assert.equal(status, 1, `${what} from ${cwd}`);
    }
  }
});

test('bl-validate "" names backlog.yaml, a whole-file fault has no leading ": ", and --help prints the usage', async () => {
  const ctx = await backlog();
  const empty = await blValidate(ctx, ['']);
  assert.deepEqual(
    empty.records.map(({ where, rule }) => [where, rule]),
    [['backlog.yaml', 'no-item']],
  );
  for (const flag of ['--help', '-h']) {
    const env = blNextEnv(dirname(ctx.backlogDir), { BL_BACKLOG_DIR: ctx.backlogDir });
    const help = await spawnToFiles(process.execPath, [WITH_UTOP_STEPS, flag], { env }).closed;
    assert.deepEqual([help.status, help.stdout], [0, 'usage: bl-validate [<id>...]\n'], flag);
  }
  edit(ctx, 'backlog.yaml', `${readFileSync(join(ctx.backlogDir, 'backlog.yaml'), 'utf8')}a: [\n`);
  const [yaml] = (await blValidate(ctx)).records;
  assert.match(yaml.message, /^line \d+: /);
});

test('bl-validate on a configuration that does not load prints one record per configuration fault, checks no item, and exits 1', async () => {
  const ctx = await backlog();
  breakBacklog(ctx);
  const file = join(ctx.backlogDir, 'backlog.yaml');
  writeFileSync(
    file,
    `${readFileSync(file, 'utf8')}bogus: 1\ncolor_scheme: [mocha]\n`.replace('color_scheme: mocha\n', ''),
  );
  const { status, stderr, records } = await blValidate(ctx);
  assert.equal(stderr, '');
  assert.deepEqual(records, [
    { where: 'backlog.yaml', rule: 'additionalProperties', message: '/bogus: must NOT have additional properties' },
    { where: 'backlog.yaml', rule: 'type', message: '/color_scheme: must be string' },
  ]);
  assert.equal(status, 1);
});

test('next/bin/bl-validate on a configuration that fails a start check prints one record per fault, checks no item, and exits 1', async () => {
  const ctx = await backlog();
  breakBacklog(ctx);
  edit(ctx, 'config/commands.yaml', 'run: { entry: run, help: run a story }\nnope: { op: nope, help: no such op }\n');
  const { status, stderr, records } = await blValidate(ctx, [], BL_VALIDATE);
  assert.equal(stderr, '');
  assert.deepEqual(records, [{ where: 'config/commands.yaml', rule: 'op', message: "/nope/op: no op named 'nope'" }]);
  assert.equal(status, 1);
});

test('bl-validate reports a prompt with a conflict marker line and exits 1, and bl list stops with the same fault (F-226 D9)', async () => {
  const ctx = await backlog();
  mkdirSync(join(ctx.backlogDir, 'config/prompts'), { recursive: true });
  edit(ctx, 'config/prompts/mine.md', 'one\n<<<<<<< ours\nmine\n=======\ntheirs\n>>>>>>> theirs\n');
  const { status, stderr, records } = await blValidate(ctx);
  assert.equal(stderr, '');
  const message = 'line 2: a git conflict marker; resolve the merge';
  assert.deepEqual(records, [{ where: 'config/prompts/mine.md', rule: 'conflict-marker', message }]);
  assert.equal(status, 1);
  const list = await blNextOn(ctx, ['list']);
  assert.match(list.stderr, new RegExp(`config/prompts/mine\\.md: : conflict-marker: ${message}`));
  assert.notEqual(list.status, 0);
});

test('bl-validate reports a box check of the start, a gated.<class> alert key that no gate entry gives, as a configuration fault (F-145 S-1902)', async () => {
  const ctx = await backlog();
  edit(ctx, 'config/alerts.yaml', 'gated: []\nended: []\nnotify: []\ngated.nope: []\n');
  const { status, stderr, records } = await blValidate(ctx);
  assert.equal(stderr, '');
  assert.deepEqual(records, [
    { where: 'config/alerts.yaml', rule: 'alert', message: "/gated.nope: no gate entry has the class 'nope'" },
  ]);
  assert.equal(status, 1);
});

test('bl-validate reports a missing history.keep_days and an item that the flow-change reset would reset; bl-next starts without the key', async () => {
  const ctx = await backlog();
  const [id] = await createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'idle', next: 'gone' } }]);
  const file = join(ctx.backlogDir, 'backlog.yaml');
  writeFileSync(file, readFileSync(file, 'utf8').replace('history:\n  keep_days: 14\n', ''));
  const { status, stderr, records } = await blValidate(ctx);
  assert.equal(stderr, '');
  assert.deepEqual(records, [
    {
      where: id,
      rule: 'flow-reset',
      message: "state.json: flow-reset: no longer in the story flow: the box 'gone'",
    },
    { where: 'backlog.yaml', rule: 'history', message: 'backlog.yaml: history.keep_days is not set' },
  ]);
  assert.equal(status, 1);
  // bl-next does not refuse the configuration: only a command that records needs the key.
  const help = await blNextOn(ctx, ['--help']);
  assert.equal(help.stderr, '');
  assert.equal(help.status, 0);
});
