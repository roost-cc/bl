/** `bl new <type>`: an item, its attributes, body and parents in one store write. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { itemDir } from '../../store/items.js';
import { OPEN_CLOSED_LINES, itemStatusLines } from '../../test/helpers/config-fixture.js';
import {
  BACKLOG_YAML,
  copyBacklog,
  createItems,
  engineBacklog,
  withItemDefinition,
} from '../../test/helpers/engine-backlog.js';
import { withEnv } from '../../test/helpers/env.js';
import { git } from '../../test/helpers/git.js';
import { mkTempDir } from '../../test/helpers/tempdir.js';
import { utopText } from '../../test/helpers/utop-pattern.js';
import { candidates } from '../complete.js';
import { dispatch } from '../dispatch.js';
import { OPS } from './index.js';

/**
 * A backlog with the uTop flow set; the uTop story definition (`points` required, its sections);
 * a task whose slot takes two parents; the types `component`, `epic` and `theme` with no flow;
 * features F-1 and F-2 and a task T-1; and a `new` line in `commands.yaml`.
 */
async function buildBacklog() {
  const ctx = engineBacklog({}, 'repos: {}\n', undefined, {
    // The uTop story's slots take a batch, an epic and a theme too, so each is an item type, and
    // the batch is a node.
    'backlog.yaml': BACKLOG_YAML.replace('T: task }', 'T: task, B: batch, C: component, E: epic, TH: theme }').replace(
      'nodes: [feature, story, task] }',
      'nodes: [feature, batch, story, task] }',
    ),
    'config/items/story.yaml': utopText('config/items/story.yaml'),
    'config/items/task.yaml': `dir: tasks\n${itemStatusLines('task')}parents:\n  - { name: parent, types: [feature, story], min: 0, max: 2 }\n`,
    'config/items/component.yaml': `dir: components\n${OPEN_CLOSED_LINES}`,
    'config/items/epic.yaml': `dir: epics\n${OPEN_CLOSED_LINES}`,
    'config/items/theme.yaml': `dir: themes\n${OPEN_CLOSED_LINES}`,
    'config/commands.yaml': 'new: { op: new, help: make an item }\nlist: { op: list, help: list the items }\n',
  });
  const idle = (status) => ({ status, run: 'idle' });
  await createItems(ctx, [
    { type: 'feature', state: idle('draft') },
    { type: 'feature', state: idle('draft') },
    { type: 'task', state: idle('draft') },
  ]);
  return ctx;
}

/** @type {ReturnType<typeof buildBacklog>|undefined} */
let built;

/** A copy of its own of the backlog of `buildBacklog`, which the file builds once. */
const backlog = async () => copyBacklog(await (built ??= buildBacklog()));

/** Run `bl-next new <argv>` through `dispatch`, and give its outcome. */
const run = (ctx, ...argv) => dispatch(['new', ...argv], { ...ctx, ops: OPS });

/** Run `bl-next new <argv>`, and give its record. */
const made = async (ctx, ...argv) => /** @type {any} */ (await run(ctx, ...argv)).result;

/** A body file that holds `text`, and its path. */
function bodyFile(text) {
  const path = join(mkTempDir('bl-new-body-'), 'body.md');
  writeFileSync(path, text);
  return path;
}

const head = (ctx) => git(ctx.backlogDir, 'rev-parse', 'HEAD');
const fileOf = (ctx, id, file) => readFileSync(join(ctx.backlogDir, itemDir(ctx, id).path, file), 'utf8');
const jsonOf = (ctx, id, file) => JSON.parse(fileOf(ctx, id, file));
const logOf = (ctx, id) =>
  fileOf(ctx, id, 'log.jsonl')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
const containment = (ctx) => JSON.parse(readFileSync(join(ctx.backlogDir, 'graphs/containment.json'), 'utf8'));

test('bl-next new story makes the story, its attributes, body, created entry and edge in one commit', async () => {
  const ctx = await backlog();
  const base = head(ctx);
  const body = bodyFile('## Summary\n\nThe summary.\n\n## Acceptance Criteria\n\n- [ ] it works\n');
  const record = await made(
    ctx,
    'story',
    '--title',
    'A story',
    '--parent',
    'F-1',
    '--points',
    '3',
    '--body-file',
    body,
  );
  assert.deepEqual(record, { item_id: 'S-1' });

  assert.equal(git(ctx.backlogDir, 'rev-list', '--count', `${base}..HEAD`), '1');
  assert.equal(git(ctx.backlogDir, 'log', '-1', '--format=%s'), 'S-1: new story (bl new)');
  const path = itemDir(ctx, 'S-1').path;
  assert.deepEqual(git(ctx.backlogDir, 'show', '--name-only', '--format=', 'HEAD').trim().split('\n').sort(), [
    '.gitattributes',
    'graphs/containment.json',
    `${path}/attributes.json`,
    `${path}/index.md`,
    `${path}/log.jsonl`,
    `${path}/state.json`,
  ]);
  const document = fileOf(ctx, 'S-1', 'index.md');
  assert.match(document, /^# A story\n\n## Summary\n\nThe summary\.\n\n/);
  assert.match(document, /\n## Acceptance Criteria\n\n- \[ \] it works\n\n/);
  assert.match(document, /\n## Dependencies\n\nNone\.\n/, 'a section the body does not give keeps its initial');
  assert.deepEqual(jsonOf(ctx, 'S-1', 'state.json'), { status: 'draft', run: 'idle' });
  assert.deepEqual(jsonOf(ctx, 'S-1', 'attributes.json'), { points: 3 });
  const log = logOf(ctx, 'S-1');
  assert.equal(log.length, 1);
  const { at: _at, ...entry } = log[0];
  assert.deepEqual(entry, { event: 'created', by: 'operator' });
  assert.deepEqual(containment(ctx)['S-1'], { parent: 'F-1' });
});

test('bl-next new in an agent session logs the item and the box that the session works for', async () => {
  const ctx = await backlog();
  const { item_id: id } = await withEnv({ BL_ITEM: 'F-1', BL_BOX: 'refine' }, () =>
    made(ctx, 'story', '--title', 'Planned', '--parent', 'F-1', '--points', '1'),
  );
  const { at: _at, ...entry } = logOf(ctx, id)[0];
  assert.deepEqual(entry, { event: 'created', by: 'F-1', box: 'refine' });
  // The id as the item has it, and a box nested in a subflow.
  const nested = await withEnv({ BL_ITEM: 'f-1', BL_BOX: 'deliver/fix' }, () => made(ctx, 'task', '--title', 'Nested'));
  const { at: _at2, ...second } = logOf(ctx, nested.item_id)[0];
  assert.deepEqual(second, { event: 'created', by: 'F-1', box: 'deliver/fix' });
});

test('bl-next new refuses half a session, an item that is not there and an empty value, and writes nothing', async () => {
  const ctx = await backlog();
  const head = git(ctx.backlogDir, 'rev-parse', 'HEAD');
  for (const [env, error] of /** @type {const} */ ([
    [{ BL_ITEM: undefined, BL_BOX: 'refine' }, /BL_BOX is set and BL_ITEM is not/],
    [{ BL_ITEM: 'F-1', BL_BOX: undefined }, /BL_ITEM is set and BL_BOX is not/],
    [{ BL_ITEM: 'hmm', BL_BOX: 'refine' }, /not an item id: "hmm"/],
    [{ BL_ITEM: 'F-9', BL_BOX: 'refine' }, /there is no item F-9 in the backlog/],
    [{ BL_ITEM: '', BL_BOX: 'refine' }, /not an item id: ""/],
    [{ BL_ITEM: 'F-1', BL_BOX: '' }, /box/],
  ])) {
    await assert.rejects(
      withEnv(env, () => run(ctx, 'story', '--title', 'Half', '--points', '1')),
      error,
      JSON.stringify(env),
    );
  }
  assert.equal(git(ctx.backlogDir, 'rev-parse', 'HEAD'), head);
});

test('bl-next new --found-by writes found_by on the created entry; two --parent options attach both edges', async () => {
  const ctx = await backlog();
  const { item_id: story } = await made(ctx, 'story', '--title', 'Found', '--points', '1', '--found-by', 'f-1');
  assert.deepEqual(logOf(ctx, story)[0].items, { found_by: 'F-1' });

  const { item_id: task } = await made(ctx, 'task', '--title', 'Both', '--parent', 'F-1', '--parent', 'F-2');
  assert.deepEqual(containment(ctx)[task], { parent: ['F-1', 'F-2'] });

  const { item_id: once } = await made(ctx, 'task', '--title', 'Once', '--parent', 'F-1', '--parent', 'F-1');
  assert.deepEqual(containment(ctx)[once], { parent: ['F-1'] }, 'one --parent given twice makes one edge');
});

test('bl-next new refuses, and writes no file and makes no commit, for each bad input', async () => {
  const ctx = await backlog();
  const base = head(ctx);
  const body = (text) => ['--body-file', bodyFile(text)];
  const story = ['story', '--title', 'Bad', '--points', '1'];
  for (const [name, argv, error] of /** @type {Array<[string, string[], RegExp]>} */ ([
    ['a value that fails its schema', ['story', '--title', 'Bad', '--points', 'many'], /attributes\.json.*\/points/s],
    ['a circular YAML alias', ['story', '--title', 'Bad', '--points', '&a [*a]'], /the value '&a \[\*a\]' has no JSON/],
    ['an unknown section', [...story, ...body('## Summery\n\nx\n')], /unknown section "Summery"/],
    [
      'a section named twice',
      [...story, ...body('## Summary\n\na\n\n## Summary\n\nb\n')],
      /names the section "Summary" twice/,
    ],
    ['a title before the first section', [...story, ...body('# A title\n\n## Summary\n\nx\n')], /text before/],
    ['frontmatter before the first section', [...story, ...body('---\na: 1\n---\n\n## Summary\n\nx\n')], /text before/],
    ['prose with no section', [...story, ...body('Some prose.\n')], /text before its first section/],
    ['a --parent that no slot takes', [...story, '--parent', 'T-1'], /type story has no parent slot that takes a task/],
    ['a type with no slot', ['component', '--title', 'Bad', '--parent', 'F-1'], /component has no parent slot/],
    ['a --parent that names no item', [...story, '--parent', 'F-9'], /there is no item F-9 in the backlog/],
    ['a --found-by that names no item', [...story, '--found-by', 'F-9'], /there is no item F-9 in the backlog/],
  ])) {
    await assert.rejects(run(ctx, ...argv), error, name);
  }
  // A required attribute that is not given is a usage error.
  const missing = /** @type {any} */ (await run(ctx, 'story', '--title', 'Bad'));
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /the following arguments are required: --points/);

  assert.equal(head(ctx), base, 'no commit');
  assert.equal(existsSync(join(ctx.backlogDir, 'stories')), false, 'no story directory');
  assert.equal(existsSync(join(ctx.backlogDir, 'components')), false, 'no component directory');
  assert.equal(git(ctx.backlogDir, 'status', '--porcelain'), '');
});

test('bl new with two parents for a slot of one names the two parents and does not tell the operator to detach the new item', async () => {
  const ctx = await backlog();
  await made(ctx, 'story', '--title', 'Parent', '--points', '1');
  const base = head(ctx);
  // Each refusal names the slot, its limit and the parents that the --parent options give.
  for (const [name, argv, facts] of /** @type {Array<[string, string[], string[]]>} */ ([
    [
      'two parents for a slot of one',
      ['story', '--title', 'Bad', '--points', '1', '--parent', 'F-1', '--parent', 'F-2'],
      ['slot parent', 'at most 1', 'F-1, F-2'],
    ],
    [
      'three parents for a slot of two',
      ['task', '--title', 'Bad', '--parent', 'F-1', '--parent', 'S-1', '--parent', 'F-2'],
      ['slot parent', 'at most 2', 'F-1, S-1, F-2'],
    ],
  ])) {
    const error = await run(ctx, ...argv).then(
      () => assert.fail(`${name}: no error`),
      (e) => e,
    );
    for (const fact of facts) assert.ok(error.message.includes(fact), `${name}: ${fact}: ${error.message}`);
    assert.doesNotMatch(error.message, /detach/, name);
  }
  assert.equal(head(ctx), base, 'no commit');
  assert.equal(git(ctx.backlogDir, 'status', '--porcelain'), '');
});

test('a body file with one, two or three leading BOMs gives the same sections as the same file with none', async () => {
  const ctx = await backlog();
  const text = '## Summary\nA goal\n\n## Acceptance Criteria\n\n- [ ] it works\n';
  const documents = [];
  for (const marks of [0, 1, 2, 3]) {
    const body = `${'﻿'.repeat(marks)}${text}`;
    const { item_id: id } = await made(ctx, 'story', '--title', 'Body', '--points', '1', '--body-file', bodyFile(body));
    documents.push(fileOf(ctx, id, 'index.md'));
  }
  assert.match(documents[0], /\n## Summary\n\nA goal\n\n/);
  for (const [marks, document] of documents.entries()) assert.equal(document, documents[0], `${marks} BOMs`);
});

test('bl-next new component makes an item of a type with no flow at its initial status', async () => {
  const ctx = await backlog();
  assert.equal(ctx.flowSet.flows.component, undefined, 'the component has no flow');
  const { item_id: id } = await made(ctx, 'component', '--title', 'Store');
  assert.equal(id, 'C-1');
  assert.deepEqual(jsonOf(ctx, id, 'state.json'), { status: 'open', run: 'idle' });
});

test("an attribute named as a fixed option's value (action, found_by, body_file) keeps its own value", async () => {
  const ctx = withItemDefinition(await backlog(), 'component', (definition) => ({
    ...definition,
    attributes: ['action', 'found_by', 'body_file'].map((name) => ({ name, schema: { type: 'integer' } })),
  }));
  const argv = ['component', '--title', 'Odd', '--action', '1', '--found_by', '2', '--body_file', '3'];
  const { item_id: id } = await made(ctx, ...argv);
  assert.deepEqual(jsonOf(ctx, id, 'attributes.json'), { action: 1, body_file: 3, found_by: 2 });
  assert.equal(logOf(ctx, id)[0].items, undefined, 'no found_by entry');
});

test('bl new refuses an attribute named as a fixed option: title, parent, found-by, body-file, json, help', async () => {
  for (const name of ['title', 'parent', 'found-by', 'body-file', 'json', 'help']) {
    const ctx = withItemDefinition(await backlog(), 'component', (definition) => ({
      ...definition,
      attributes: [{ name, schema: { type: 'string' } }],
    }));
    const base = head(ctx);
    await assert.rejects(
      run(ctx, 'component', '--title', 'Clash', '--parent', 'F-1'),
      new RegExp(`^Error: the type component has the attribute ${name}, whose option is an option of bl new itself`),
      name,
    );
    assert.equal(head(ctx), base, `${name}: no commit`);
    assert.equal(existsSync(join(ctx.backlogDir, 'components')), false, `${name}: no component directory`);
    // The clash is the only fault: every other command, and `bl new` of another type, still works.
    const list = /** @type {any} */ (await dispatch(['list'], { ...ctx, ops: OPS }));
    assert.equal(list.name, 'list', `${name}: bl list runs`);
    const { item_id: task } = await made(ctx, 'task', '--title', 'Fine', '--parent', 'F-1');
    assert.deepEqual(containment(ctx)[task], { parent: ['F-1'] }, `${name}: --parent keeps its meaning`);
    const words = candidates(['new', 'component'], '--', { ...ctx, ops: OPS }).map(({ word }) => word);
    assert.ok(words.includes('--title'), `${name}: bl-complete offers the fixed options`);
  }
});

test('bl-next new --help lists the item types; new story --help its options; bl-complete offers them', async () => {
  const ctx = await backlog();
  const help = /** @type {any} */ (await run(ctx, '--help'));
  assert.equal(help.status, 0);
  for (const type of ['feature', 'story', 'task', 'component']) {
    assert.match(help.stdout, new RegExp(`\\n {4}${type}\\s+make a ${type}\\n`), type);
  }
  const story = /** @type {any} */ (await run(ctx, 'story', '--help'));
  assert.equal(story.status, 0);
  for (const option of ['--title', '--parent', '--found-by', '--body-file', '--points', '--effort', '--category']) {
    assert.match(story.stdout, new RegExp(`\\n {2}${option} `), option);
  }
  assert.match(story.stdout, /--points POINTS +the attribute points, a YAML value of the schema/);
  assert.match(
    story.stdout.replace(/\s+/g, ' '),
    /quote a string that reads as a number, a boolean, null, a list or a mapping/,
  );

  const words = candidates(['new', 'story'], '--', { ...ctx, ops: OPS }).map(({ word }) => word);
  for (const option of ['--points', '--effort', '--category', '--title', '--parent', '--found-by', '--body-file']) {
    assert.ok(words.includes(option), `${option} in ${words.join(' ')}`);
  }
});

test('a retired type is no type of bl new: no item is made, help and bl-complete leave it out, and its items work as before', async () => {
  // The backlog holds F-1 and F-2 from before the feature is retired.
  const ctx = withItemDefinition(await backlog(), 'feature', (definition) => ({ ...definition, retired: true }));
  const base = head(ctx);
  const refused = /** @type {any} */ (await run(ctx, 'feature', '--title', 'Later'));
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /invalid choice: 'feature'/);
  assert.equal(head(ctx), base, 'no commit');
  const help = /** @type {any} */ (await run(ctx, '--help'));
  assert.doesNotMatch(help.stdout, /\n {4}feature\s/);
  assert.match(help.stdout, /\n {4}story\s/);
  const words = candidates(['new'], '', { ...ctx, ops: OPS }).map(({ word }) => word);
  assert.equal(words.includes('feature'), false, words.join(' '));
  assert.ok(words.includes('story'), words.join(' '));
  // The items that the type has are read, and one takes a new child.
  const list = /** @type {any} */ (await dispatch(['list', '--type', 'feature'], { ...ctx, ops: OPS }));
  assert.deepEqual(
    list.result.map((/** @type {any} */ r) => r.item_id),
    ['F-1', 'F-2'],
  );
  const { item_id: task } = await made(ctx, 'task', '--title', 'In it', '--parent', 'F-1');
  assert.deepEqual(containment(ctx)[task], { parent: ['F-1'] });
});
