/**
 * definition-changes.test.js — what `bl` does with the items that exist after a change to their
 * type's definition. Each case changes `config/items/story.yaml` of a `roost` backlog in one way,
 * then runs the real programs on the stories that were written before the change.
 *
 * The rules: a read never fails because an item differs from its type's definition, open or
 * closed. A read gives what the item's files hold. A closed item gets no finding of a definition
 * rule, the rules that compare an item with the configuration. An open item that differs keeps
 * working: a write is refused only for a fault that it adds, and `bl-validate` reports each one.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { git } from './helpers/git.js';
import { seedBacklog } from './helpers/seed-backlog.js';
import { mkTempDir } from './helpers/tempdir.js';

/** The file of the story definition, in the backlog. */
const STORY = 'config/items/story.yaml';

/**
 * The ids of the old stories: an open story in the component C-1, a closed story, and an open story
 * in the feature F-1. Each was written with the category `bug`.
 */
const OPEN = 'S-1';
const CLOSED = 'S-2';
const IN_FEATURE = 'S-3';

/**
 * A `roost` backlog with a component C-1, a feature F-1 and three old stories (`OPEN`, `CLOSED`,
 * `IN_FEATURE`), after `change` edited the story definition. `change` takes the parsed
 * `story.yaml` and changes it in place; the definition is then written back. `prepare`, when
 * given, runs before the change with `bl` and the backlog's directory. It gives the backlog, with
 * `run(prog, argv)` from `seedBacklog`, `bl(...argv)`, which runs `bl-next`, and `ok(...argv)`,
 * which also asserts exit 0.
 * @param {(definition: Record<string, any>) => void} change
 * @param {(ok: (...argv: string[]) => Promise<any>, backlogDir: string) => Promise<void>} [prepare]
 */
async function changed(change, prepare) {
  const seeded = await seedBacklog('roost');
  const bl = (/** @type {string[]} */ ...argv) => seeded.run('bl-next', argv);
  const ok = async (/** @type {string[]} */ ...argv) => {
    const r = await bl(...argv);
    assert.equal(r.status, 0, `bl ${argv.join(' ')}: ${r.stderr}`);
    return r;
  };
  await ok('new', 'component', '--title', 'A component');
  await ok('new', 'feature', '--title', 'A feature');
  const story = ['new', 'story', '--points', '1', '--category', 'bug'];
  await ok(...story, '--title', 'Open', '--parent', 'C-1');
  await ok(...story, '--title', 'Closed');
  await ok('force', CLOSED, '/status', 'done');
  await ok(...story, '--title', 'In the feature', '--parent', 'F-1');
  if (prepare !== undefined) await prepare(ok, seeded.backlogDir);
  editDefinition(seeded.backlogDir, change);
  return { ...seeded, bl, ok };
}

/**
 * Change the story definition of the backlog at `backlogDir` with `change`, which takes the parsed
 * `story.yaml` and changes it in place, and write it back.
 * @param {string} backlogDir
 * @param {(definition: Record<string, any>) => void} change
 */
function editDefinition(backlogDir, change) {
  const path = join(backlogDir, STORY);
  const definition = parseYaml(readFileSync(path, 'utf8'));
  change(definition);
  writeFileSync(path, stringifyYaml(definition));
}

/**
 * The records of `bl-validate <argv>`, one JSON object per line, and its exit status.
 * @param {{ run: (prog: string, argv: string[]) => Promise<any> }} backlog
 * @param {string[]} [argv]
 */
async function validate(backlog, argv = []) {
  const r = await backlog.run('bl-validate', argv);
  const records = r.stdout
    .trim()
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line));
  return { status: r.status, records, stderr: r.stderr };
}

/** The ids that the records of `bl-validate` name, each once, sorted. */
const named = (/** @type {Array<{ where: string }>} */ records) => [...new Set(records.map((r) => r.where))].sort();

/** The section `name` of a parsed item definition. */
const section = (/** @type {Record<string, any>} */ definition, /** @type {string} */ name) =>
  definition.sections.find((/** @type {{ name: string }} */ s) => s.name === name);

/** The attribute `name` of a parsed item definition. */
const attribute = (/** @type {Record<string, any>} */ definition, /** @type {string} */ name) =>
  definition.attributes.find((/** @type {{ name: string }} */ a) => a.name === name);

/** The changes to the story's attributes, each with the fault that an old story then has. */
const ATTRIBUTE_CHANGES = [
  {
    what: 'a new required attribute',
    fault: 'required at /risk',
    change: (/** @type {Record<string, any>} */ d) => {
      d.attributes.push({ name: 'risk', schema: { enum: ['low', 'high'] }, required: true });
    },
  },
  {
    what: 'a removed attribute',
    fault: 'additionalProperties at /category',
    change: (/** @type {Record<string, any>} */ d) => {
      d.attributes = d.attributes.filter((/** @type {{ name: string }} */ a) => a.name !== 'category');
    },
  },
  {
    what: 'a narrowed attribute schema',
    fault: 'enum at /category',
    change: (/** @type {Record<string, any>} */ d) => {
      attribute(d, 'category').schema = { enum: ['feature', 'chore'] };
    },
  },
];

for (const { what, fault, change } of ATTRIBUTE_CHANGES) {
  test(`after ${what}, bl list --all and bl view read the open and the closed old stories (not "${fault}")`, async () => {
    const { bl } = await changed(change);
    const list = await bl('list', '--all', '--json');
    assert.equal(list.status, 0, list.stderr);
    const listed = list.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).item_id);
    for (const id of [OPEN, CLOSED, IN_FEATURE]) assert.ok(listed.includes(id), `${id} in ${listed}`);
    for (const id of [OPEN, CLOSED]) {
      const view = await bl('view', id, '--json');
      assert.equal(view.status, 0, `${id}: ${view.stderr}`);
      const record = JSON.parse(view.stdout);
      // The record holds what attributes.json holds; attribute_list only what the type declares.
      assert.deepEqual(record.attributes, { points: 1, category: 'bug' }, id);
      const declared = what === 'a removed attribute' ? [] : [{ name: 'category', value: 'bug' }];
      assert.deepEqual(record.attribute_list, [{ name: 'points', value: 1 }, ...declared], id);
    }
  });
}

test('after a renamed section, bl item get gives the old section of an old story; a write to it, or a get of a section that neither has, is an unknown section', async () => {
  const { bl } = await changed((d) => {
    section(d, 'Notes').name = 'Remarks';
  });
  for (const id of [OPEN, CLOSED]) {
    const get = await bl('item', 'get', id, 'Notes', '--json');
    assert.equal(get.status, 0, `${id}: ${get.stderr}`);
    assert.deepEqual(JSON.parse(get.stdout), { item_id: id, section: 'Notes', text: 'None.' }, id);
  }
  const neither = await bl('item', 'get', OPEN, 'Plan');
  assert.notEqual(neither.status, 0);
  assert.match(neither.stderr, /unknown section "Plan"/);
  const set = await bl('item', 'set', OPEN, 'Notes', 'x');
  assert.notEqual(set.status, 0);
  assert.match(set.stderr, /unknown section "Notes"/);
});

/** The changes to the story's sections and attributes, each of which every old story differs from. */
const DEFINITION_CHANGES = [
  {
    what: 'a new required section',
    change: (/** @type {Record<string, any>} */ d) => {
      d.sections.push({ name: 'Risk', required: true });
    },
  },
  {
    what: 'a renamed section',
    change: (/** @type {Record<string, any>} */ d) => (section(d, 'Notes').name = 'Remarks'),
  },
  {
    what: 'a removed section',
    change: (/** @type {Record<string, any>} */ d) => {
      d.sections = d.sections.filter((/** @type {{ name: string }} */ s) => s.name !== 'Justification');
    },
  },
  {
    what: 'a reordered section',
    change: (/** @type {Record<string, any>} */ d) => {
      d.sections = [
        section(d, 'Notes'),
        ...d.sections.filter((/** @type {{ name: string }} */ s) => s.name !== 'Notes'),
      ];
    },
  },
  ...ATTRIBUTE_CHANGES,
];

for (const { what, change } of DEFINITION_CHANGES) {
  test(`after ${what}, bl-validate reports each open old story and not the closed one, and writes to the old stories pass`, async () => {
    const backlog = await changed(change);
    const { status, records } = await validate(backlog);
    assert.equal(status, 1);
    assert.deepEqual(named(records), [OPEN, IN_FEATURE]);
    for (const id of [OPEN, CLOSED]) await backlog.ok('item', 'append', id, 'Summary', 'More.');
    await backlog.ok('force', OPEN, '/status', 'refined');
  });
}

test('after a new required section, bl item set gives an open old story the section, and bl-validate then reports it no more', async () => {
  const backlog = await changed(DEFINITION_CHANGES[0].change);
  assert.equal((await validate(backlog, [OPEN])).status, 1);
  await backlog.ok('item', 'set', OPEN, 'Risk', 'Low.');
  assert.deepEqual(await validate(backlog, [OPEN]), { status: 0, records: [], stderr: '' });
});

/** The path of the document of the old story `id` in the backlog. */
const documentOf = (/** @type {string} */ backlogDir, /** @type {string} */ id) => {
  const dir = readdirSync(join(backlogDir, 'stories')).find((name) => name.startsWith(`${id.replace('-', '')}-`));
  return join(backlogDir, 'stories', /** @type {string} */ (dir), 'index.md');
};

test('after a removed section, bl sync --commit refuses a direct edit that adds a second unknown section, names only that one, refuses a second copy of the old unknown section, and commits an edit that adds no fault', async () => {
  const backlog = await changed(DEFINITION_CHANGES[2].change);
  const path = documentOf(backlog.backlogDir, OPEN);
  const text = readFileSync(path, 'utf8');
  assert.match(text, /## Justification/);
  writeFileSync(path, text.replace('## Notes', '## Extra\n\nx\n\n## Notes'));
  const commit = ['sync', '--commit', '-m', 'docs: edit', '--item', OPEN];
  const refused = await backlog.bl(...commit);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /S-1 index\.md: unknown-section \(Extra\)/);
  assert.doesNotMatch(refused.stderr, /Justification/);
  writeFileSync(path, text.replace('## Notes', '## Justification\n\nx\n\n## Notes'));
  const repeated = await backlog.bl(...commit);
  assert.notEqual(repeated.status, 0);
  assert.match(repeated.stderr, /S-1 index\.md: unknown-section \(Justification\)/);
  writeFileSync(path, text.replace(/## Summary\n\n[^\n]*\n/, '## Summary\n\nEdited by hand.\n'));
  await backlog.ok(...commit);
  assert.equal(git(backlog.backlogDir, 'status', '--porcelain', '--', path), '');
});

test('after a renamed section, bl force reopens a closed old story that differs, and bl-validate then reports it', async () => {
  const backlog = await changed(DEFINITION_CHANGES[1].change);
  assert.deepEqual((await validate(backlog, [CLOSED])).records, []);
  await backlog.ok('force', CLOSED, '/status', 'draft');
  const { status, records } = await validate(backlog, [CLOSED]);
  assert.equal(status, 1);
  assert.deepEqual(
    records.map(({ where, rule }) => [where, rule]),
    [[CLOSED, 'unknown-section']],
  );
});

test('a write that closes an open old story that differs passes, and bl-validate then reports it no more', async () => {
  const backlog = await changed(DEFINITION_CHANGES[1].change);
  assert.equal((await validate(backlog, [OPEN])).status, 1);
  await backlog.ok('force', OPEN, '/status', 'done');
  assert.deepEqual(await validate(backlog, [OPEN]), { status: 0, records: [], stderr: '' });
});

test('a closed story whose repos name a repo that backlog.yaml lacks, and a closed task whose task list breaks its shape, get no record; open, they get one', async () => {
  const body = join(mkTempDir('bl-task-body-'), 'task.md');
  writeFileSync(body, '## Why\n\nA test.\n\n## Task List\n\n- [ ] `true`\n');
  const backlog = await changed(
    () => {},
    async (ok) => {
      for (const title of ['Closed task', 'Open task']) {
        await ok('new', 'task', '--title', title, '--owner', 'bl', '--parent', 'F-1', '--body-file', body);
      }
      await ok('force', 'T-1', '/status', 'done');
    },
  );
  for (const id of [OPEN, CLOSED]) {
    const path = join(dirname(documentOf(backlog.backlogDir, id)), 'attributes.json');
    writeFileSync(path, JSON.stringify({ points: 1, category: 'bug', repos: ['gone'] }));
  }
  for (const name of readdirSync(join(backlog.backlogDir, 'tasks'))) {
    const path = join(backlog.backlogDir, 'tasks', name, 'index.md');
    writeFileSync(path, readFileSync(path, 'utf8').replace('- [ ] `true`', 'No list.'));
  }
  const { records } = await validate(backlog);
  assert.deepEqual(
    [...new Set(records.map(({ where, rule }) => `${where} ${rule}`))],
    [`${OPEN} repo`, 'T-2 task-list'],
  );
});

test('a missing log.jsonl and a state.json that fails its schema refuse a write to an old story, open or closed', async () => {
  const backlog = await changed(DEFINITION_CHANGES[1].change);
  for (const id of [OPEN, CLOSED]) {
    const dir = dirname(documentOf(backlog.backlogDir, id));
    const log = readFileSync(join(dir, 'log.jsonl'), 'utf8');
    rmSync(join(dir, 'log.jsonl'));
    const missing = await backlog.bl('item', 'append', id, 'Summary', 'More.');
    assert.notEqual(missing.status, 0, id);
    assert.match(missing.stderr, /log\.jsonl: missing-file/, id);
    writeFileSync(join(dir, 'log.jsonl'), log);
    const state = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ ...state, run: 'later' }));
    const schema = await backlog.bl('item', 'append', id, 'Summary', 'More.');
    assert.notEqual(schema.status, 0, id);
    assert.match(schema.stderr, /state\.json: pattern at \/run/, id);
  }
});

test('for a story whose status the definition no longer gives, bl-validate reports status, bl item append is refused, and bl force to a status of the type passes', async () => {
  // The seed's flows and properties name each of its statuses, so the case writes a status that the
  // definition no longer gives into the story's state.json, as a removal would leave it.
  const backlog = await changed(() => {});
  const state = join(dirname(documentOf(backlog.backlogDir, OPEN)), 'state.json');
  writeFileSync(state, JSON.stringify({ ...JSON.parse(readFileSync(state, 'utf8')), status: 'parked' }));
  const { records } = await validate(backlog, [OPEN]);
  assert.ok(
    records.some(({ rule }) => rule === 'status'),
    JSON.stringify(records),
  );
  const append = await backlog.bl('item', 'append', OPEN, 'Summary', 'More.');
  assert.notEqual(append.status, 0);
  assert.match(append.stderr, /state\.json: status at \/status/);
  await backlog.ok('force', OPEN, '/status', 'draft');
});

/**
 * The status that a dependency entry of the open and of the closed old story has as its key. The
 * seed's flows name each status of the seed, so the cases add this one to the story definition
 * before they write the entries.
 */
const GATED = 'parked';

/**
 * The graph entries of the old stories for the cases of the graph rules: the closed story is in
 * C-1 and in F-1, and the open S-1 and the closed story each have a dependency entry under `GATED`,
 * an open status of the story definition.
 * @param {(...argv: string[]) => Promise<any>} ok
 * @param {string} backlogDir
 */
async function inGraphs(ok, backlogDir) {
  await ok('attach', CLOSED, 'C-1');
  await ok('attach', CLOSED, 'F-1');
  editDefinition(backlogDir, (d) => d.statuses.open.push(GATED));
  for (const id of [OPEN, CLOSED]) await ok('depend', id, GATED, IN_FEATURE, 'status == "done"');
}

/** The parent slot `name` of a parsed item definition. */
const slot = (/** @type {Record<string, any>} */ definition, /** @type {string} */ name) =>
  definition.parents.find((/** @type {{ name: string }} */ s) => s.name === name);

/** The changes to the story's parent slots and statuses, each with the open story that it affects and its rule. */
const GRAPH_CHANGES = [
  {
    what: 'a renamed slot',
    affected: OPEN,
    rule: 'slot',
    change: (/** @type {Record<string, any>} */ d) => (slot(d, 'component').name = 'part'),
  },
  {
    what: 'a raised slot min',
    affected: OPEN,
    rule: 'slot-count',
    change: (/** @type {Record<string, any>} */ d) => (slot(d, 'unit').min = 1),
  },
  {
    what: 'a narrowed slot types',
    affected: IN_FEATURE,
    rule: 'parent-type',
    change: (/** @type {Record<string, any>} */ d) => (slot(d, 'unit').types = ['batch']),
  },
  {
    what: 'a removed status that a dependency entry has as its key',
    affected: OPEN,
    rule: 'status',
    change: (/** @type {Record<string, any>} */ d) => {
      d.statuses.open = d.statuses.open.filter((/** @type {string} */ s) => s !== GATED);
    },
  },
];

for (const { what, affected, rule, change } of GRAPH_CHANGES) {
  test(`after ${what}, bl-validate reports the affected open story (${rule}) and not the closed one, and writes to the open story pass`, async () => {
    const backlog = await changed(change, inGraphs);
    const { status, records } = await validate(backlog);
    assert.equal(status, 1);
    assert.deepEqual([...new Set(records.map(({ where, rule }) => `${where} ${rule}`))], [`${affected} ${rule}`]);
    await backlog.ok('item', 'append', affected, 'Summary', 'More.');
    await backlog.ok('force', affected, '/status', 'refined');
  });
}

test('after a raised slot min, bl new story with no parent in that slot is refused', async () => {
  const backlog = await changed(GRAPH_CHANGES[1].change);
  const r = await backlog.bl('new', 'story', '--points', '1', '--title', 'New');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /slot-count/);
  await backlog.ok('new', 'story', '--points', '1', '--title', 'New', '--parent', 'F-1');
});

test('after a renamed slot, bl detach and bl attach move the entry of an open story to the new slot name, and bl-validate then reports none, though the closed story keeps the old name', async () => {
  const backlog = await changed(GRAPH_CHANGES[0].change, inGraphs);
  assert.equal((await validate(backlog)).status, 1);
  await backlog.ok('detach', OPEN, 'C-1');
  await backlog.ok('attach', OPEN, 'C-1');
  const containment = JSON.parse(readFileSync(join(backlog.backlogDir, 'graphs/containment.json'), 'utf8'));
  assert.deepEqual(containment[OPEN], { part: 'C-1' });
  assert.deepEqual(containment[CLOSED], { component: 'C-1', unit: 'F-1' });
  assert.deepEqual(await validate(backlog), { status: 0, records: [], stderr: '' });
});

test('the rules that are not definition rules apply to the entry of a closed story: closed-parent refuses a write, and bl-validate reports no-item and cycle', async () => {
  const backlog = await changed(GRAPH_CHANGES[0].change, inGraphs);
  await backlog.ok('new', 'component', '--title', 'A closed component');
  await backlog.ok('force', 'C-2', '/status', 'closed');
  const attach = await backlog.bl('attach', CLOSED, 'C-2');
  assert.notEqual(attach.status, 0);
  assert.match(attach.stderr, /closed-parent/);
  assert.doesNotMatch(attach.stderr, /\bslot\b/);
  const path = join(backlog.backlogDir, 'graphs/containment.json');
  const containment = JSON.parse(readFileSync(path, 'utf8'));
  containment[CLOSED].gone = 'S-9';
  containment['C-1'] = { within: CLOSED };
  writeFileSync(path, JSON.stringify(containment));
  const { records } = await validate(backlog, [CLOSED]);
  const rules = records.filter(({ where }) => where === CLOSED).map(({ rule }) => rule);
  assert.ok(rules.includes('no-item'), JSON.stringify(records));
  assert.ok(
    records.some(({ rule, message }) => rule === 'cycle' && message.includes(CLOSED)),
    JSON.stringify(records),
  );
  assert.ok(!rules.includes('slot'), JSON.stringify(records));
});
