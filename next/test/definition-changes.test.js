/**
 * definition-changes.test.js — what `bl` does with the items that exist after a change to their
 * type's definition. Each case changes `config/items/story.yaml` of a `roost` backlog in one way,
 * then runs the real programs on the stories that were written before the change.
 *
 * The rules: a read never fails because an item differs from its type's definition, open or
 * closed. A read gives what the item's files hold. An item that stays closed gets no finding of a
 * definition rule, the rules that compare an item with the configuration. `bl-validate` reports
 * each one of an open item. An edit command (`bl item set` and the other section writes,
 * `bl sync --commit`) on an open item that differs is refused only for a fault that it adds, and
 * so is a write that changes only a graph file (`bl attach`, `bl detach`). Every other write that
 * changes a file of an open item that differs is refused, and so is a write that closes or reopens
 * an item that differs. Work on an item is refused while it has any fault that `bl-validate <id>`
 * gives, and the error lists the faults: a flow start (`bl refine`, `bl run`) also while an open
 * item under it has one, `bl rank` for the units that it moves, and `bl depend` for the gated item
 * and for the other item when that one is open.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { git } from './helpers/git.js';
import { copySeeded, seedBacklog } from './helpers/seed-backlog.js';
import { mkTempDir } from './helpers/tempdir.js';

/** The file of the story definition, in the backlog. */
const STORY = 'config/items/story.yaml';

/** The file of the component definition, in the backlog. */
const COMPONENT = 'config/items/component.yaml';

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
  const seeded = copySeeded(await (items ??= withItems()));
  const { bl, ok } = commands(seeded);
  if (prepare !== undefined) await prepare(ok, seeded.backlogDir);
  editDefinition(seeded.backlogDir, change);
  return { ...seeded, bl, ok };
}

/**
 * `bl(...argv)`, which runs `bl-next` in the backlog of `seeded`, and `ok(...argv)`, which also
 * asserts exit 0.
 * @param {{ run: (prog: string, argv: string[]) => Promise<any> }} seeded
 */
function commands(seeded) {
  const bl = (/** @type {string[]} */ ...argv) => seeded.run('bl-next', argv);
  const ok = async (/** @type {string[]} */ ...argv) => {
    const r = await bl(...argv);
    assert.equal(r.status, 0, `bl ${argv.join(' ')}: ${r.stderr}`);
    return r;
  };
  return { bl, ok };
}

/** A `roost` backlog with the component, the feature and the three old stories of `changed`. */
async function withItems() {
  const seeded = await seedBacklog('roost');
  const { ok } = commands(seeded);
  await ok('new', 'component', '--title', 'A component');
  await ok('new', 'feature', '--title', 'A feature');
  const story = ['new', 'story', '--points', '1', '--category', 'bug'];
  await ok(...story, '--title', 'Open', '--parent', 'C-1');
  await ok(...story, '--title', 'Closed');
  await ok('force', CLOSED, '/status', 'done');
  await ok(...story, '--title', 'In the feature', '--parent', 'F-1');
  return seeded;
}

/**
 * The backlog of `withItems`, built once for the file: `changed` gives each test a copy.
 * @type {ReturnType<typeof withItems>|undefined}
 */
let items;

/**
 * Change an item definition of the backlog at `backlogDir`, by default the story's, with `change`,
 * which takes the parsed file and changes it in place, and write it back.
 * @param {string} backlogDir
 * @param {(definition: Record<string, any>) => void} change
 * @param {string} [file]
 */
function editDefinition(backlogDir, change, file = STORY) {
  const path = join(backlogDir, file);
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

/**
 * Assert that `bl <argv>` exits non-zero, names each fault that `bl-validate <id>` gives, and
 * changes no backlog file and makes no commit.
 * @param {Awaited<ReturnType<typeof changed>>} backlog
 * @param {string} id
 * @param {string[]} argv
 */
async function refusedWithFaults(backlog, id, argv) {
  const { records } = await validate(backlog, [id]);
  assert.notDeepEqual(records, [], `${id} has a fault`);
  const state = () => [git(backlog.backlogDir, 'rev-parse', 'HEAD'), git(backlog.backlogDir, 'status', '--porcelain')];
  const before = state();
  const r = await backlog.bl(...argv);
  assert.notEqual(r.status, 0, `bl ${argv.join(' ')}`);
  for (const { where, message } of records) {
    assert.ok(r.stderr.includes(`${where} ${message}`), `bl ${argv.join(' ')} names ${where} ${message}: ${r.stderr}`);
  }
  assert.deepEqual(state(), before);
  return r;
}

/** The line before the faults when a flow start or `bl resume` is refused on the item `id`. */
const flowRefused = (/** @type {string} */ id) =>
  `${id}: no flow starts or goes on while it or an open item under it has these faults:`;

/** The ids that the records of `bl-validate` name, each once, sorted. */
const named = (/** @type {Array<{ where: string }>} */ records) => [...new Set(records.map((r) => r.where))].sort();

/** The section `name` of a parsed item definition. */
const section = (/** @type {Record<string, any>} */ definition, /** @type {string} */ name) =>
  definition.sections.find((/** @type {{ name: string }} */ s) => s.name === name);

/** The changes to the story's attributes. */
const ATTRIBUTE_CHANGES = [
  {
    what: 'a new required attribute',
    change: (/** @type {Record<string, any>} */ d) => {
      d.attributes.push({ name: 'risk', schema: { enum: ['low', 'high'] }, required: true });
    },
  },
  {
    what: 'a removed attribute',
    change: (/** @type {Record<string, any>} */ d) => {
      d.attributes = d.attributes.filter((/** @type {{ name: string }} */ a) => a.name !== 'category');
    },
  },
];

test('after a removed attribute, bl list --all and bl view read the open and the closed old stories', async () => {
  const { bl } = await changed(ATTRIBUTE_CHANGES[1].change);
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
    assert.deepEqual(record.attribute_list, [{ name: 'points', value: 1 }], id);
  }
});

/** The changes to the story's sections. */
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
];

// One change whose fault is a finding of the document, one whose fault is a finding of attributes.json.
for (const { what, change } of [DEFINITION_CHANGES[0], ATTRIBUTE_CHANGES[0]]) {
  test(`after ${what}, bl-validate reports each open old story and not the closed one, bl item append passes on both, and bl force on the open one is refused`, async () => {
    const backlog = await changed(change);
    const { status, records } = await validate(backlog);
    assert.equal(status, 1);
    assert.deepEqual(named(records), [OPEN, IN_FEATURE]);
    for (const id of [OPEN, CLOSED]) await backlog.ok('item', 'append', id, 'Summary', 'More.');
    await refusedWithFaults(backlog, OPEN, ['force', OPEN, '/status', 'refined']);
  });
}

/**
 * A `prepare` that gives the story slot `component` up to 4 parents, makes the components C-2 and
 * C-3, and puts the open story in C-1, as the list that the slot then takes.
 * @param {(...argv: string[]) => Promise<any>} ok
 * @param {string} backlogDir
 */
async function inComponents(ok, backlogDir) {
  for (const n of [2, 3]) await ok('new', 'component', '--title', `Component ${n}`);
  editDefinition(backlogDir, (d) => (slot(d, 'component').max = 4));
  await ok('detach', OPEN, 'C-1');
  await ok('attach', OPEN, 'C-1');
}

/**
 * Assert that `bl <argv>` on the open story is refused with the `slot-count` fault that it would
 * add, then set its slot `component` to `parents` (an id or a list) by a direct edit of the
 * containment graph file `file`, and commit it with `bl sync --commit --path <file>`.
 * @param {Awaited<ReturnType<typeof changed>>} backlog
 * @param {string[]} argv
 * @param {string|string[]} parents
 * @param {string} [file]
 */
async function setComponents(backlog, argv, parents, file = 'graphs/containment.json') {
  const step = await backlog.bl(...argv);
  assert.notEqual(step.status, 0, `bl ${argv.join(' ')}`);
  assert.match(step.stderr, /slot-count at \/S-1\/component/);
  const path = join(backlog.backlogDir, file);
  const value = JSON.parse(readFileSync(path, 'utf8'));
  value[OPEN].component = parents;
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
  await backlog.ok('sync', '--commit', '-m', 'docs: parents', '--item', OPEN, '--path', file);
}

/**
 * Name the containment graph `parents` in `backlog.yaml`, so its file is `graphs/parents.json`, and
 * commit the change.
 * @param {string} backlogDir
 */
function renameContainment(backlogDir) {
  const path = join(backlogDir, 'backlog.yaml');
  writeFileSync(path, readFileSync(path, 'utf8').replace('- name: containment', '- name: parents'));
  git(backlogDir, 'mv', 'graphs/containment.json', 'graphs/parents.json');
  git(backlogDir, 'commit', '-qam', 'chore: rename the containment graph');
}

/** A story slot `component` that needs a parent, after `edit` changed it. */
const required = (/** @type {(s: Record<string, any>) => void} */ edit) => (/** @type {Record<string, any>} */ d) => {
  slot(d, 'component').min = 1;
  edit(slot(d, 'component'));
};

/**
 * The faults that bl force refuses on an open old item (`id`, by default the open story) until it is
 * fixed, each with the fix: the edit commands that remove the fault. Each is a row of the README
 * table "How to fix each kind of fault"; a row whose fix takes the same commands as a case here, and
 * differs only in the rule that gives the fault, is left to the unit tests of that rule. Most come
 * from a definition change; a duplicate section and a broken task list come from a hand edit, which
 * `prepare` commits.
 */
const FIXES = [
  {
    what: 'a new required section',
    change: DEFINITION_CHANGES[0].change,
    fix: async (/** @type {Awaited<ReturnType<typeof changed>>} */ backlog) => {
      await backlog.ok('item', 'set', OPEN, 'Risk', 'Low.');
    },
  },
  {
    what: 'a renamed section',
    change: DEFINITION_CHANGES[1].change,
    fix: async (/** @type {Awaited<ReturnType<typeof changed>>} */ backlog) => {
      const path = documentOf(backlog.backlogDir, OPEN);
      writeFileSync(path, readFileSync(path, 'utf8').replace('## Notes', '## Remarks'));
      await backlog.ok('sync', '--commit', '-m', 'docs: rename', '--item', OPEN);
    },
  },
  {
    what: 'a new required attribute',
    change: ATTRIBUTE_CHANGES[0].change,
    fix: async (/** @type {Awaited<ReturnType<typeof changed>>} */ backlog) => {
      const path = join(dirname(documentOf(backlog.backlogDir, OPEN)), 'attributes.json');
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), risk: 'low' }));
      await backlog.ok('sync', '--commit', '-m', 'docs: risk', '--item', OPEN);
    },
  },
  {
    what: 'a renamed slot',
    // GRAPH_CHANGES is defined further down the file, so it is read when the test runs.
    change: (/** @type {Record<string, any>} */ d) => GRAPH_CHANGES[0].change(d),
    fix: async (/** @type {Awaited<ReturnType<typeof changed>>} */ backlog) => {
      await backlog.ok('detach', OPEN, 'C-1');
      await backlog.ok('attach', OPEN, 'C-1');
    },
  },
  {
    what: 'a narrowed slot types',
    id: IN_FEATURE,
    change: (/** @type {Record<string, any>} */ d) => GRAPH_CHANGES[2].change(d),
    fix: async (/** @type {Awaited<ReturnType<typeof changed>>} */ backlog) => {
      await backlog.ok('detach', IN_FEATURE, 'F-1');
      const attach = await backlog.bl('attach', IN_FEATURE, 'F-1');
      assert.notEqual(attach.status, 0);
      assert.match(attach.stderr, /no parent slot that takes a feature/);
    },
  },
  {
    what: 'a raised slot min',
    change: (/** @type {Record<string, any>} */ d) => GRAPH_CHANGES[1].change(d),
    fix: async (/** @type {Awaited<ReturnType<typeof changed>>} */ backlog) => {
      await backlog.ok('attach', OPEN, 'F-1');
    },
  },
  {
    what: 'a lowered slot max',
    change: (/** @type {Record<string, any>} */ d) => (slot(d, 'component').max = 0),
    fix: async (/** @type {Awaited<ReturnType<typeof changed>>} */ backlog) => {
      await backlog.ok('detach', OPEN, 'C-1');
    },
  },
  {
    what: 'a slot min raised two parents past the count, in a containment graph named parents',
    change: (/** @type {Record<string, any>} */ d) => (slot(d, 'component').min = 3),
    prepare: async (/** @type {(...argv: string[]) => Promise<any>} */ ok, /** @type {string} */ backlogDir) => {
      renameContainment(backlogDir);
      await inComponents(ok, backlogDir);
    },
    fix: async (/** @type {Awaited<ReturnType<typeof changed>>} */ backlog) => {
      await setComponents(backlog, ['attach', OPEN, 'C-2'], ['C-1', 'C-2', 'C-3'], 'graphs/parents.json');
    },
  },
  {
    what: 'a raised max of a slot that needs a parent, so the slot takes a list where it holds an id',
    change: required((s) => (s.max = 4)),
    fix: async (/** @type {Awaited<ReturnType<typeof changed>>} */ backlog) => {
      await setComponents(backlog, ['detach', OPEN, 'C-1'], ['C-1']);
    },
  },
  {
    what: 'a new child limit of the component',
    change: () => {},
    prepare: async (/** @type {any} */ _ok, /** @type {string} */ backlogDir) => {
      editDefinition(backlogDir, (d) => (d.child_limits = [{ types: ['story'], max: 0 }]), COMPONENT);
    },
    fix: async (/** @type {Awaited<ReturnType<typeof changed>>} */ backlog) => {
      await backlog.ok('detach', OPEN, 'C-1');
    },
  },
  {
    what: 'a removed status that a dependency entry has as its key',
    change: (/** @type {Record<string, any>} */ d) => GRAPH_CHANGES[3].change(d),
    prepare: inGraphs,
    fix: async (/** @type {Awaited<ReturnType<typeof changed>>} */ backlog) => {
      await backlog.ok('depend', '--remove', OPEN, GATED, IN_FEATURE);
    },
  },
  {
    what: 'a duplicate section from a hand edit',
    change: () => {},
    prepare: async (/** @type {any} */ _ok, /** @type {string} */ backlogDir) => {
      const path = documentOf(backlogDir, OPEN);
      writeFileSync(path, `${readFileSync(path, 'utf8')}\n## Notes\n\nTwice.\n`);
      git(backlogDir, 'commit', '-qam', 'chore: a hand edit');
    },
    fix: async (/** @type {Awaited<ReturnType<typeof changed>>} */ backlog) => {
      const path = documentOf(backlog.backlogDir, OPEN);
      writeFileSync(path, readFileSync(path, 'utf8').replace(/\n## Notes\n\nTwice\.\n$/, ''));
      await backlog.ok('sync', '--commit', '-m', 'docs: one Notes', '--item', OPEN);
    },
  },
  {
    what: 'a task list that breaks its shape',
    id: 'T-1',
    section: 'Why',
    change: () => {},
    prepare: async (/** @type {(...argv: string[]) => Promise<any>} */ ok, /** @type {string} */ backlogDir) => {
      const body = join(mkTempDir('bl-task-body-'), 'task.md');
      writeFileSync(body, '## Why\n\nA test.\n\n## Task List\n\n- [ ] `true`\n');
      await ok('new', 'task', '--title', 'A task', '--owner', 'bl', '--parent', 'F-1', '--body-file', body);
      const path = join(backlogDir, 'tasks', readdirSync(join(backlogDir, 'tasks'))[0], 'index.md');
      writeFileSync(path, readFileSync(path, 'utf8').replace('- [ ] `true`', 'No list.'));
      git(backlogDir, 'commit', '-qam', 'chore: a hand edit');
    },
    fix: async (/** @type {Awaited<ReturnType<typeof changed>>} */ backlog) => {
      await backlog.ok('item', 'set', 'T-1', 'Task List', '- [ ] `true`');
    },
  },
];

for (const { what, id = OPEN, section = 'Summary', change, prepare, fix } of FIXES) {
  test(`after ${what}, bl force on an open old item is refused with each fault until the edit commands fix it`, async () => {
    const backlog = await changed(change, prepare);
    await backlog.ok('item', 'append', id, section, 'More.');
    await refusedWithFaults(backlog, id, ['force', id, '/status', 'refined']);
    await fix(backlog);
    assert.deepEqual(await validate(backlog, [id]), { status: 0, records: [], stderr: '' });
    await backlog.ok('force', id, '/status', 'refined');
  });
}

/** The path of the document of the old story `id` in the backlog. */
const documentOf = (/** @type {string} */ backlogDir, /** @type {string} */ id) => {
  const dir = readdirSync(join(backlogDir, 'stories')).find((name) => name.startsWith(`${id.replace('-', '')}-`));
  return join(backlogDir, 'stories', /** @type {string} */ (dir), 'index.md');
};

test('after a removed section, bl sync --commit refuses a direct edit that adds a second unknown section, names only that one, refuses a second copy of the old unknown section, and commits an edit that adds no fault and one that removes the old section', async () => {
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
  const edited = readFileSync(path, 'utf8');
  writeFileSync(path, edited.replace(/## Justification\n[\s\S]*?(?=## )/, ''));
  await backlog.ok(...commit);
  assert.equal(git(backlog.backlogDir, 'status', '--porcelain', '--', path), '');
  assert.deepEqual(await validate(backlog, [OPEN]), { status: 0, records: [], stderr: '' });
});

test('after a renamed section, bl force refuses to close an open old story that differs and to reopen a closed one; a direct edit and bl sync --commit fix the closed one, and it then reopens', async () => {
  const backlog = await changed(DEFINITION_CHANGES[1].change);
  await refusedWithFaults(backlog, OPEN, ['force', OPEN, '/status', 'done']);
  assert.deepEqual((await validate(backlog, [CLOSED])).records, []);
  const reopen = await backlog.bl('force', CLOSED, '/status', 'draft');
  assert.notEqual(reopen.status, 0);
  assert.match(reopen.stderr, /S-2 index\.md: unknown-section \(Notes\)/);
  const path = documentOf(backlog.backlogDir, CLOSED);
  writeFileSync(path, readFileSync(path, 'utf8').replace('## Notes', '## Remarks'));
  await backlog.ok('sync', '--commit', '-m', 'docs: rename', '--item', CLOSED);
  await backlog.ok('force', CLOSED, '/status', 'draft');
  assert.deepEqual(await validate(backlog, [CLOSED]), { status: 0, records: [], stderr: '' });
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

/** The changes to the story's parent slots and statuses, each of which gives a graph entry a fault. */
const GRAPH_CHANGES = [
  {
    what: 'a renamed slot',
    change: (/** @type {Record<string, any>} */ d) => (slot(d, 'component').name = 'part'),
  },
  {
    what: 'a raised slot min',
    change: (/** @type {Record<string, any>} */ d) => (slot(d, 'parent').min = 1),
  },
  {
    what: 'a narrowed slot types',
    change: (/** @type {Record<string, any>} */ d) => (slot(d, 'parent').types = ['batch']),
  },
  {
    what: 'a removed status that a dependency entry has as its key',
    change: (/** @type {Record<string, any>} */ d) => {
      d.statuses.open = d.statuses.open.filter((/** @type {string} */ s) => s !== GATED);
    },
  },
];

test('after a renamed slot, bl-validate reports the open story (slot) and not the closed one, bl item append on it passes, and bl force on it is refused', async () => {
  const backlog = await changed(GRAPH_CHANGES[0].change, inGraphs);
  const { status, records } = await validate(backlog);
  assert.equal(status, 1);
  assert.deepEqual([...new Set(records.map(({ where, rule }) => `${where} ${rule}`))], [`${OPEN} slot`]);
  await backlog.ok('item', 'append', OPEN, 'Summary', 'More.');
  await refusedWithFaults(backlog, OPEN, ['force', OPEN, '/status', 'refined']);
});

// ---- the check before work: a flow start and bl rank ----

test('after a new required section, bl refine and bl run on an open old story exit non-zero with its faults, start no session and make no commit; once bl item set fixes it, bl run goes on to the entry checks', async () => {
  const backlog = await changed(DEFINITION_CHANGES[0].change);
  for (const entry of ['refine', 'run']) {
    const r = await refusedWithFaults(backlog, OPEN, [entry, OPEN]);
    assert.ok(r.stderr.includes(flowRefused(OPEN)), r.stderr);
  }
  await backlog.ok('item', 'set', OPEN, 'Risk', 'Low.');
  const run = await backlog.bl('run', OPEN);
  assert.notEqual(run.status, 0);
  assert.ok(!run.stderr.includes(flowRefused(OPEN)), run.stderr);
  assert.match(run.stderr, /the status is draft; it starts only from refined/);
});

test('after a new required section, bl rank of an open loose story that differs exits non-zero with its faults; bl rank of a correct unit beside it exits 0', async () => {
  const backlog = await changed(DEFINITION_CHANGES[0].change, async (ok) => {
    await ok('rank', OPEN, '--top');
  });
  await refusedWithFaults(backlog, OPEN, ['rank', OPEN, '--bottom']);
  await backlog.ok('rank', 'F-1', '--before', OPEN);
  await backlog.ok('rank', 'F-1', '--after', OPEN);
});

test('after a new required attribute, bl new story without it is refused', async () => {
  const backlog = await changed(ATTRIBUTE_CHANGES[0].change);
  const r = await backlog.bl('new', 'story', '--points', '1', '--title', 'New');
  assert.notEqual(r.status, 0);
  await backlog.ok('new', 'story', '--points', '1', '--title', 'New', '--risk', 'low');
});

test('after a new required section, bl new task under an open story that differs passes, and the story still starts no flow', async () => {
  const body = join(mkTempDir('bl-task-body-'), 'task.md');
  writeFileSync(body, '## Why\n\nA test.\n\n## Task List\n\n- [ ] `true`\n');
  const backlog = await changed(DEFINITION_CHANGES[0].change);
  await backlog.ok('new', 'task', '--title', 'A task', '--owner', 'bl', '--parent', OPEN, '--body-file', body);
  await refusedWithFaults(backlog, OPEN, ['refine', OPEN]);
});

test('after a renamed slot and a new required section, bl detach and bl attach move the entry of an open story to the new slot name, though the story lacks the section; bl item set then gives it, and bl-validate reports none, though the closed story keeps the old name', async () => {
  const backlog = await changed((d) => {
    GRAPH_CHANGES[0].change(d);
    DEFINITION_CHANGES[0].change(d);
  }, inGraphs);
  assert.equal((await validate(backlog)).status, 1);
  await backlog.ok('detach', OPEN, 'C-1');
  await backlog.ok('attach', OPEN, 'C-1');
  const containment = JSON.parse(readFileSync(join(backlog.backlogDir, 'graphs/containment.json'), 'utf8'));
  assert.deepEqual(containment[OPEN], { part: 'C-1' });
  assert.deepEqual(containment[CLOSED], { component: 'C-1', parent: 'F-1' });
  await backlog.ok('item', 'set', OPEN, 'Risk', 'Low.');
  assert.deepEqual(await validate(backlog, [OPEN]), { status: 0, records: [], stderr: '' });
});
