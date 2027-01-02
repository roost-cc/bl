// The record that conditions read, and the CEL environment of one item, on a backlog with
// the uTop flow set.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { hostname } from 'os';
import { join } from 'path';
import { checkValue } from '../config/check.js';
import RECORD_SCHEMA from '../config/schemas/record.schema.json' with { type: 'json' };
import { itemLockPath } from '../lib/lock.js';
import { ALLOWED_SIGNERS, sign as sshSign } from '../lib/ssh-signature.js';
import { DOCUMENT } from '../store/document.js';
import { itemDir, statusesOf } from '../store/items.js';
import { LOG, readJsonl } from '../store/jsonl.js';
import { recordReader } from '../store/record.js';
import { signedText } from '../store/signatures.js';
import { storeWrite } from '../store/write.js';
import {
  contextCopies,
  copies,
  createItems,
  engineBacklog,
  setGraph,
  withItemDefinition,
} from '../test/helpers/engine-backlog.js';
import { conflictedMerge, git, tempRepo } from '../test/helpers/git.js';
import { withEnv } from '../test/helpers/env.js';
import { holdLock } from '../test/helpers/hold-lock.js';
import { noReplayPath, replayEnv } from '../test/helpers/replay.js';
import { ALLOWED_SIGNERS_PATHS, blSign, editDocument, keyPair, signingBacklog } from '../test/helpers/signing.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import { snapshot } from '../steps/worktrees.js';
import { bindConditions, closedRefusal, engineRecord, statusHas } from './conditions.js';

const BOX = 'deliver/self_check/test_unit';

/**
 * The backlog: F-1 holds the stories S-1 (done), S-2 (superseded) and S-3 (in_progress, active on
 * this host) and the task T-1 (refined); S-1 holds the task T-2 (done).
 * @param {string} [config]  the backlog's config, as `engineBacklog` takes it
 */
async function buildBacklog(config) {
  const ctx = engineBacklog({}, config);
  await createItems(ctx, [
    { type: 'feature', state: { status: 'in_progress', run: 'idle' } },
    { type: 'story', state: { status: 'done', run: 'idle' } },
    { type: 'story', state: { status: 'superseded', run: 'idle' } },
    { type: 'story', state: { status: 'in_progress', run: `active: ${BOX}`, host: hostname() } },
    { type: 'task', state: { status: 'refined', run: 'idle' } },
    { type: 'task', state: { status: 'done', run: 'idle' } },
  ]);
  await setGraph(ctx, 'containment', {
    'S-1': { unit: 'F-1' },
    'S-2': { unit: 'F-1' },
    'S-3': { unit: 'F-1' },
    'T-1': { parent: 'F-1' },
  });
  // A write adds no edge to the closed S-1: the edge of the closed T-2 was there before S-1 closed.
  const containment = join(ctx.backlogDir, 'graphs/containment.json');
  const value = JSON.parse(readFileSync(containment, 'utf8'));
  writeFileSync(containment, `${JSON.stringify({ ...value, 'T-2': { parent: 'S-1' } }, null, 2)}\n`);
  git(ctx.backlogDir, 'commit', '-q', '-am', 'T-2 in S-1');
  return ctx;
}

/** A copy of its own of the backlog of `buildBacklog` with the default config, built once. */
const backlog = copies(() => buildBacklog());

test('engineRecord: closed for a story in done and superseded, not in in_progress; a crashed active reads interrupted', async () => {
  const ctx = await backlog();
  const read = recordReader(ctx);
  const records = ['S-1', 'S-2', 'S-3'].map((id) => engineRecord(ctx, read(id)));
  assert.deepEqual(
    records.map(({ status, run, closed }) => ({ status, run, closed })),
    [
      { status: 'done', run: 'idle', closed: true },
      { status: 'superseded', run: 'idle', closed: true },
      { status: 'in_progress', run: `interrupted: ${BOX}`, closed: false },
    ],
  );
  for (const r of records) assert.deepEqual(checkValue(RECORD_SCHEMA, r), [], r.item_id);

  const held = holdLock(itemLockPath(ctx.backlogDir, 'S-3'));
  try {
    assert.equal(engineRecord(ctx, read('S-3')).run, `active: ${BOX}`, 'a live invocation');
  } finally {
    held.release();
  }
});

test("statusHas: closed for the type's closed list; started by the uTop story definition's expression; false for a property the definition leaves out", async () => {
  const ctx = await backlog();
  const read = recordReader(ctx);
  const [done, superseded, active] = ['S-1', 'S-2', 'S-3'].map(read);
  const has = (/** @type {any} */ record, /** @type {string} */ property) => statusHas(ctx, record, property);
  assert.deepEqual(await Promise.all([done, superseded, active].map((r) => has(r, 'closed'))), [true, true, false]);
  assert.deepEqual(await Promise.all([done, superseded, active].map((r) => has(r, 'started'))), [false, false, true]);
  assert.equal(await has({ ...done, status: 'implemented' }, 'started'), true, 'a status in the expression');
  assert.equal(await has({ ...done, status: 'draft' }, 'started'), false);
  assert.equal(await has({ ...done, status: 'draft' }, 'in_scope'), true);
  assert.equal(await has(active, 'approved'), false, 'the story definition has no approved property');
  assert.equal(await has(active, 'constructor'), false, 'a name of Object.prototype');
});

test('engineRecord and statusHas read closed and the properties from the item definition of a type with no flow', async () => {
  const base = await backlog();
  const { task: _, ...flows } = base.flowSet.flows;
  const ctx = { ...base, flowSet: { ...base.flowSet, flows } };
  const read = recordReader(ctx);
  // T-1 is refined, T-2 done; uTop's task definition gives ready to refined only.
  const [refined, done] = ['T-1', 'T-2'].map(read);
  assert.deepEqual(
    [refined, done].map((r) => engineRecord(ctx, r).closed),
    [false, true],
  );
  const has = (/** @type {any} */ record, /** @type {string} */ property) => statusHas(ctx, record, property);
  assert.deepEqual(await Promise.all([refined, done].map((r) => has(r, 'closed'))), [false, true]);
  assert.deepEqual(await Promise.all([refined, done].map((r) => has(r, 'ready'))), [true, false]);
  assert.equal(await has(refined, 'started'), false, 'the task definition has no started property');
  // ready holds for refined alone, the status that the run entry starts from, of each task status.
  const { all } = statusesOf(ctx, 'task');
  assert.deepEqual(
    Object.fromEntries(
      await Promise.all(all.map(async (status) => [status, await has({ ...refined, status }, 'ready')])),
    ),
    Object.fromEntries(all.map((status) => [status, status === 'refined'])),
  );
});

test('closedRefusal gives the one message for a closed status of the type, and undefined for an open one', () => {
  const ctx = engineBacklog({});
  assert.equal(
    closedRefusal(ctx, 'S-1', 'story', 'superseded'),
    'S-1 is closed (status superseded); no flow runs on a closed item; bl force S-1 /status <open status> reopens it',
  );
  assert.equal(closedRefusal(ctx, 'S-1', 'story', 'in_progress'), undefined);
});

test('statusHas evaluates a property that reads closed, item(item_id) or a shop predicate as of the status it is given', async () => {
  const base = await buildBacklog(
    ['repos: {}', 'plugin_registry:', '  predicates:', `    status_is: 'test {{status}} = {{args.0}}'`, ''].join('\n'),
  );
  const properties = {
    open: '!closed',
    item_status: 'item(item_id).status == status',
    item_closed: 'item(item_id).closed == closed',
    item_run: 'item(item_id).run == "idle"',
    predicate_status: 'predicates.status_is(status)',
  };
  const ctx = withItemDefinition(base, 'story', (story) => ({ ...story, properties }));
  const read = recordReader(ctx);
  // S-1 is done in the store; each input class asks as of draft and as of done.
  const inputs = { recordReader: read('S-1'), engineRecord: engineRecord(ctx, read('S-1')) };
  for (const [name, record] of Object.entries(inputs)) {
    for (const [status, open] of [
      ['draft', true],
      ['done', false],
    ]) {
      const asOf = /** @type {any} */ ({ ...record, status });
      assert.equal(await statusHas(ctx, asOf, 'open'), open, `${name} ${status}: open`);
      for (const property of ['item_status', 'item_closed', 'item_run', 'predicate_status']) {
        assert.equal(await statusHas(ctx, asOf, property), true, `${name} ${status}: ${property}`);
      }
    }
  }
});

test('the records of item(id) and children(type) carry closed and the run state as bl reads it', async () => {
  const ctx = await backlog();
  const feature = engineRecord(ctx, recordReader(ctx)('F-1'));
  const conditions = bindConditions(ctx, 'F-1');
  assert.equal(await conditions.evaluate('item("S-3").run', feature), `interrupted: ${BOX}`);
  assert.equal(await conditions.evaluate('item("S-2").closed', feature), true);
  assert.equal(await conditions.evaluate('item("S-3").closed', feature), false);
  assert.deepEqual(await conditions.evaluate('children("story").map(c, c.item_id)', feature), ['S-1', 'S-2', 'S-3']);
  assert.deepEqual(await conditions.evaluate('children("story").map(c, c.closed)', feature), [true, true, false]);
  assert.deepEqual(await conditions.evaluate('children("story").map(c, c.run)', feature), [
    'idle',
    'idle',
    `interrupted: ${BOX}`,
  ]);
  assert.deepEqual(await conditions.evaluate('children("task").map(c, c.item_id)', feature), ['T-1']);
  assert.equal(await conditions.evaluate('children("task").all(c, c.closed)', feature), false);
  const story = engineRecord(ctx, recordReader(ctx)('S-1'));
  assert.equal(await bindConditions(ctx, 'S-1').evaluate('children("task").all(c, c.closed)', story), true);
  assert.deepEqual(await bindConditions(ctx, 'S-2').evaluate('children("task")', story), []);
});

test('item(id) of the item whose flow runs gives its current record, from its own and from another item', async () => {
  const ctx = await backlog();
  const read = recordReader(ctx);
  // S-3's invocation has reached done; its committed status is in_progress.
  const current = engineRecord(ctx, { ...read('S-3'), status: 'done' });
  const feature = engineRecord(ctx, read('F-1'));
  for (const [what, id, record] of [
    ['its own conditions', 'S-3', current],
    ['a dependency entry of another item', 'F-1', feature],
  ]) {
    const conditions = bindConditions(ctx, id, { current });
    assert.equal(await conditions.evaluate('item("S-3").status', record), 'done', what);
    assert.equal(await conditions.evaluate('item("S-3").closed', record), true, what);
    assert.equal(await conditions.evaluate('item("S-1").status', record), 'done', `${what}: another item`);
    assert.equal(await conditions.evaluate('item("S-2").status', record), 'superseded', `${what}: another item`);
  }
  const statuses = 'children("story").map(c, c.status)';
  assert.deepEqual(await bindConditions(ctx, 'F-1', { current }).evaluate(statuses, feature), [
    'done',
    'superseded',
    'done',
  ]);
  assert.equal(
    await bindConditions(ctx, 'F-1', { current }).evaluate('children("story").all(c, c.closed)', feature),
    true,
  );
  assert.equal(await bindConditions(ctx, 'F-1').evaluate('item("S-3").status', feature), 'in_progress', 'no current');
  assert.deepEqual(await bindConditions(ctx, 'F-1').evaluate(statuses, feature), ['done', 'superseded', 'in_progress']);
});

test('has_terminal() is true when the process can open the terminal, and false when it cannot', async () => {
  const ctx = await backlog();
  const story = engineRecord(ctx, recordReader(ctx)('S-1'));
  const tty = join(mkTempDir('bl-tty-'), 'tty');
  writeFileSync(tty, '');
  assert.equal(await bindConditions(ctx, 'S-1', { tty }).evaluate('has_terminal()', story), true);
  assert.equal(await bindConditions(ctx, 'S-1', { tty: `${tty}-gone` }).evaluate('has_terminal()', story), false);
});

test('has_terminal() is false with tty null, the terminal of a bl-child process', async () => {
  const ctx = await backlog();
  const story = engineRecord(ctx, recordReader(ctx)('S-1'));
  assert.equal(await bindConditions(ctx, 'S-1', { tty: null }).evaluate('has_terminal()', story), false);
});

test('worktree_clean() and worktree_unchanged() read the repo contexts and the snapshot', async () => {
  const ctx = await backlog();
  const story = engineRecord(ctx, recordReader(ctx)('S-1'));
  const repos = [tempRepo('a'), tempRepo('b')];
  const before = snapshot(repos);
  const conditions = bindConditions(ctx, 'S-1', { repos, snapshot: before });
  const both = '[worktree_clean(), worktree_unchanged()]';
  assert.deepEqual(await conditions.evaluate(both, story), [true, true], 'no change');
  writeFileSync(join(repos[1].worktree_path, 'new'), '');
  assert.deepEqual(await conditions.evaluate(both, story), [false, false], 'an uncommitted file');
  git(repos[1].worktree_path, 'add', 'new');
  git(repos[1].worktree_path, 'commit', '-q', '-m', 'new');
  assert.deepEqual(await conditions.evaluate(both, story), [true, false], 'a commit');
  assert.deepEqual(await bindConditions(ctx, 'S-1', { snapshot: [] }).evaluate(both, story), [true, true], 'no repos');
  await assert.rejects(async () => bindConditions(ctx, 'S-1', { repos }).evaluate('worktree_unchanged()', story), {
    message: 'worktree_unchanged(): worktree_unchanged() is a post-condition',
  });
});

test("conflict_free() reads joined from the item's state.json and checks the repo contexts", async () => {
  const ctx = await backlog();
  const { repo, cwd, joined } = conflictedMerge('a');
  const [id] = await createItems(ctx, [{ type: 'story', state: { status: 'in_progress', run: 'idle', joined } }]);
  const story = engineRecord(ctx, recordReader(ctx)(id));
  const conflictFree = () => bindConditions(ctx, id, { repos: [repo] }).evaluate('conflict_free()', story);
  assert.equal(await conflictFree(), false, 'a conflicted merge in progress');
  // The conflict in `a` hides no later repo's missing entry.
  const later = tempRepo('web');
  await assert.rejects(
    async () => bindConditions(ctx, id, { repos: [repo, later] }).evaluate('conflict_free()', story),
    { message: 'conflict_free(): web: no joined base tip; conflict_free() runs after join' },
  );
  writeFileSync(join(cwd, 'a'), 'resolved\n');
  git(cwd, 'commit', '-q', '-am', 'resolved');
  assert.equal(await conflictFree(), true, 'resolved and committed');
  // S-1's state.json has no joined.
  await assert.rejects(async () => bindConditions(ctx, 'S-1', { repos: [repo] }).evaluate('conflict_free()', story), {
    message: 'conflict_free(): a: no joined base tip; conflict_free() runs after join',
  });
});

test("has_capacity() is true when an entry of the box's agents has capacity, through its adapter", async () => {
  const ctx = await backlog();
  const story = engineRecord(ctx, recordReader(ctx)('S-1'));
  const available = join(mkTempDir('bl-capacity-'), 'script.yaml');
  writeFileSync(available, 'entries: []\n');
  const none = join(mkTempDir('bl-capacity-'), 'script.yaml');
  writeFileSync(none, 'capacity: { available: false }\nentries: []\n');
  const has = (/** @type {string} */ script, env = {}) =>
    withEnv({ ...replayEnv(script), ...env }, () =>
      bindConditions(ctx, 'S-1', { agents: ['replay'] }).evaluate('has_capacity()', story),
    );
  assert.equal(await has(available), true);
  assert.equal(await has(none), false);
  // Without replay on the PATH, replay has no capacity.
  assert.equal(await has(available, noReplayPath()), false);
});

test("item_valid() is false after a hand edit makes an open item differ from its definition; the same edit of a closed item, or another item's, leaves it true", async () => {
  const ctx = await backlog();
  // The records are read before the edit: the record reader refuses the broken file.
  const records = Object.fromEntries(['S-1', 'S-3'].map((id) => [id, engineRecord(ctx, recordReader(ctx)(id))]));
  const valid = (/** @type {'S-1'|'S-3'} */ id) => bindConditions(ctx, id).evaluate('item_valid()', records[id]);
  const bogus = (/** @type {string} */ id) =>
    writeFileSync(join(ctx.backlogDir, itemDir(ctx, id).path, 'attributes.json'), '{ "bogus": true }\n');
  // S-1 is closed, S-3 open.
  bogus('S-1');
  assert.equal(await valid('S-1'), true, 'a closed item');
  assert.equal(await valid('S-3'), true, 'another item');
  bogus('S-3');
  assert.equal(await valid('S-3'), false, 'a key its type does not declare');
});

test('item_valid() is true for an item whose log names an item that was deleted since', async () => {
  const ctx = await backlog();
  const state = { status: 'draft', run: 'idle' };
  const [found] = await createItems(ctx, [{ type: 'story', state }]);
  const id = await storeWrite(ctx, { message: 'chore: found' }, (w) =>
    w.create('story', 'found', { state, by: 'operator', items: { found_by: found } }),
  );
  const story = engineRecord(ctx, recordReader(ctx)(id));
  const valid = () => bindConditions(ctx, id).evaluate('item_valid()', story);
  assert.equal(await valid(), true);
  rmSync(join(ctx.backlogDir, itemDir(ctx, found).path), { recursive: true });
  assert.equal(await valid(), true, 'the log names a deleted item');
});

test("item_valid() is false, and does not throw, after a hand edit breaks a graph file or adds a cycle through the item under another item's key", async () => {
  for (const [what, name, text] of [
    ['a graph file that is not JSON', 'dependency', '<<<<<<< HEAD\n{}\n'],
    ['a graph file that fails its schema', 'dependency', '[]'],
    ["a schema fault under another item's key", 'dependency', JSON.stringify({ 'S-1': 5 })],
    [
      'a dependency cycle',
      'dependency',
      JSON.stringify({
        'S-1': { done: [{ 'S-2': 'true' }] },
        'S-2': { done: [{ 'S-3': 'true' }] },
        'S-3': { done: [{ 'S-1': 'true' }] },
      }),
    ],
  ]) {
    const ctx = await backlog();
    const story = engineRecord(ctx, recordReader(ctx)('S-3'));
    const valid = () => bindConditions(ctx, 'S-3').evaluate('item_valid()', story);
    assert.equal(await valid(), true, what);
    writeFileSync(join(ctx.backlogDir, `graphs/${name}.json`), text);
    assert.equal(await valid(), false, what);
  }
});

test('graph_valid() is true on a valid backlog and false after a hand edit adds a cycle or breaks a kind rule', async () => {
  for (const [what, name, value] of [
    [
      'a dependency cycle',
      'dependency',
      { 'S-1': { done: [{ 'S-3': 'closed' }] }, 'S-3': { done: [{ 'S-1': 'closed' }] } },
    ],
    ['a story under a story', 'containment', { 'S-1': { unit: 'F-1' }, 'S-3': { unit: 'S-1' } }],
  ]) {
    const ctx = await backlog();
    const story = engineRecord(ctx, recordReader(ctx)('S-1'));
    const valid = () => bindConditions(ctx, 'S-1').evaluate('graph_valid()', story);
    assert.equal(await valid(), true, what);
    writeFileSync(join(ctx.backlogDir, `graphs/${name}.json`), JSON.stringify(value));
    assert.equal(await valid(), false, what);
  }
});

test('graph_valid() is true when only the entry of a closed item breaks a definition rule, and false when the entry of an open item does', async () => {
  const ctx = await backlog();
  const story = engineRecord(ctx, recordReader(ctx)('S-1'));
  const valid = () => bindConditions(ctx, 'S-1').evaluate('graph_valid()', story);
  const containment = join(ctx.backlogDir, 'graphs/containment.json');
  const value = JSON.parse(readFileSync(containment, 'utf8'));
  // A slot that the story type does not give: S-2 is superseded, S-3 in progress.
  writeFileSync(containment, JSON.stringify({ ...value, 'S-2': { unit: 'F-1', gone: 'F-1' } }));
  assert.equal(await valid(), true);
  writeFileSync(containment, JSON.stringify({ ...value, 'S-3': { unit: 'F-1', gone: 'F-1' } }));
  assert.equal(await valid(), false);
});

test('an absent key, a function outside its context, and an unknown item throw an error that names the expression', async () => {
  const ctx = await backlog();
  const story = engineRecord(ctx, recordReader(ctx)('S-1'));
  const conditions = bindConditions(ctx, 'S-1');
  for (const [expr, message] of [
    ['attributes.owner == "bl"', 'No such key: owner'],
    ['!attributes.owner.startsWith("x")', 'No such key: owner'],
    ['has_capacity()', 'has_capacity() needs an agent box'],
    ['item("S-9").closed', 'there is no item S-9 in the backlog'],
  ]) {
    await assert.rejects(async () => conditions.evaluate(expr, story), { message: `${expr}: ${message}` }, expr);
  }
  assert.equal(await conditions.evaluate('signed("Design", "operator")', story), false, 'signed() is bound');
});

test('checkboxes["Deferred"].all(c, c.checked) is true for a story whose document has no Deferred section', async () => {
  const ctx = await backlog();
  const deferred = 'checkboxes["Deferred"].all(c, c.checked)';
  const check = () => bindConditions(ctx, 'S-3').evaluate(deferred, engineRecord(ctx, recordReader(ctx)('S-3')));
  // The story type defines the section, and bl made the document with it.
  assert.equal(await check(), true, 'a Deferred section with no bullet');
  editDocument(ctx, 'S-3', (text) => text.replace(/^## Deferred\n(?:(?!## ).*\n)*/m, ''));
  assert.equal(recordReader(ctx)('S-3').body.includes('## Deferred'), false);
  assert.equal(await check(), true, 'no Deferred section');
  editDocument(ctx, 'S-3', (text) => `${text}\n## Deferred\n\n- [x] one\n- [ ] two\n`);
  assert.equal(await check(), false, 'an open bullet');
});

test('a defined section named constructor, absent from the document, hides no checkboxes from a condition', async () => {
  const base = await backlog();
  const ctx = withItemDefinition(base, 'story', (story) => ({
    ...story,
    sections: [...story.sections, { name: 'constructor' }],
  }));
  const read = () => recordReader(ctx)('S-3');
  assert.deepEqual(read().checkboxes.constructor, []);
  const exprs = [
    'checkboxes["Deferred"].all(c, c.checked)',
    'record.checkboxes["Deferred"].all(c, c.checked)',
    'item("S-3").checkboxes["Deferred"].all(c, c.checked)',
    'checkboxes["constructor"].size() == 0',
  ];
  const values = () => Promise.all(exprs.map((e) => bindConditions(ctx, 'S-3').evaluate(e, engineRecord(ctx, read()))));
  assert.deepEqual(await values(), [true, true, true, true], 'an empty Deferred section');
  editDocument(ctx, 'S-3', (text) => text.replace(/^## Deferred\n(?:(?!## ).*\n)*/m, ''));
  assert.deepEqual(await values(), [true, true, true, true], 'no Deferred section');
  editDocument(ctx, 'S-3', (text) => `${text}\n## Deferred\n\n- [ ] open\n`);
  assert.deepEqual(await values(), [false, false, false, true], 'an open bullet');
});

// ---- signed() ----

const keys = mkTempDir('bl-signed-keys-');
const signer = keyPair(keys, 'signer');
const stranger = keyPair(keys, 'stranger');
const PLAN = 'Implementation Plan';
const SIGNED = `signed("${PLAN}", "senior-eng")`;

/** A signing backlog and its one story, which the file builds once; each call gives a copy. */
const signed = contextCopies(async () => {
  const ctx = signingBacklog({
    allowed: [`senior-eng ${signer.pub}`, `junior ${stranger.pub}`],
    signingKey: signer.key,
  });
  const [id] = await createItems(ctx, [{ type: 'story', state: { status: 'in_progress', run: 'idle' } }]);
  return { ctx, id };
});

/** `signed` with the story's plan signed by the signer (`blSign`), which the file builds once. */
const signedPlan = contextCopies(async () => {
  const { ctx, id } = await signed();
  await blSign(ctx, id, PLAN);
  return { ctx, id };
});

/**
 * A copy of a signing backlog whose `config/allowed_signers` gives the signer's key to senior-eng
 * and the stranger's key to junior, with one story, from `build` (`signed` or `signedPlan`), and
 * `check(expr)`, which evaluates `expr` over the story's record.
 */
async function signedStory(build = signed) {
  const { ctx, id } = await build();
  const check = (/** @type {string} */ expr) =>
    bindConditions(ctx, id).evaluate(expr, engineRecord(ctx, recordReader(ctx)(id)));
  return { ctx, id, check };
}

test('signed() is true after bl-next sign by the principal, and false with no signature, for another principal, with a forged principal, and after a word changes; a rewrap keeps it true', async () => {
  const { ctx, id, check } = await signedStory();
  assert.equal(await check(SIGNED), false, 'no signature');
  await blSign(ctx, id, PLAN);
  assert.equal(await check(SIGNED), true, 'signed by senior-eng');
  assert.equal(await check(`signed("${PLAN}", "junior")`), false, 'junior did not sign');
  assert.equal(await check('signed("Summary", "senior-eng")'), false, 'another section');

  // An entry that names junior but holds the signer's signature: ssh-keygen -Y verify says no.
  const [entry] = readJsonl(ctx, itemDir(ctx, id), LOG).filter(({ event }) => event === 'signature');
  await storeWrite(ctx, { message: 'chore: forge' }, (w) => w.log(id, { ...entry, principal: 'junior' }));
  assert.equal(await check(`signed("${PLAN}", "junior")`), false, 'a signature by another key');

  editDocument(ctx, id, (text) => text.replace('1. Write it.', '1.  Write\n    it.\n'));
  assert.equal(await check(SIGNED), true, 'only line breaks and spaces changed');
  editDocument(ctx, id, (text) => text.replace('Write', 'Read'));
  assert.equal(await check(SIGNED), false, 'a word changed');
});

test("signed() of a signature that is not current runs no ssh-keygen: with no ssh-keygen on the PATH it is false, and a current one throws ssh-keygen's error", async () => {
  const { ctx, id, check } = await signedStory(signedPlan);
  const noSshKeygen = { PATH: mkTempDir('bl-no-ssh-keygen-') };
  await assert.rejects(
    withEnv(noSshKeygen, () => check(SIGNED)),
    /ssh-keygen/,
    'a current signature runs ssh-keygen',
  );
  editDocument(ctx, id, (text) => text.replace('Write', 'Read'));
  assert.deepEqual(
    recordReader(ctx)(id).signatures.map(({ current }) => current),
    [false],
  );
  assert.equal(await withEnv(noSshKeygen, () => check(SIGNED)), false);
});

/**
 * The changes that end while `ssh-keygen -Y verify` runs: `change` gives a file of the story
 * (`DOCUMENT` or `LOG`) and its new text, from the document, the log, the pair's signature entry
 * and its signed text; `signed` is signed()'s result.
 * @typedef {{ document: string, log: string, entry: Record<string, unknown>, plan: string, dir: string }} Now
 * @type {{ name: string, change: (now: Now) => { file: string, text: string } | null, signed: boolean }[]}
 */
const DURING_VERIFY = [
  { name: 'no change', change: () => null, signed: true },
  {
    name: 'a section edit',
    change: ({ document }) => ({ file: DOCUMENT, text: document.replace('Write it', 'Read it') }),
    signed: false,
  },
  {
    name: 'a newer signature of the pair with a stale digest',
    change: ({ log, entry }) => appended(log, { ...entry, sha256: '0'.repeat(64) }),
    signed: false,
  },
  {
    name: 'a newer signature of the pair by another key',
    change: ({ log, entry, plan, dir }) => appended(log, { ...entry, sig: sshSign(dir, stranger.key, plan) }),
    signed: false,
  },
  {
    name: 'a newer signature of the pair with the same signature',
    change: ({ log, entry }) => appended(log, entry),
    signed: true,
  },
  {
    name: 'a newer signature of another pair',
    change: ({ log, entry }) => appended(log, { ...entry, principal: 'junior', sha256: '0'.repeat(64) }),
    signed: true,
  },
];

/** The log `log` with `entry` appended as a newer entry. */
function appended(log, entry) {
  return { file: LOG, text: `${log}${JSON.stringify({ ...entry, at: '2999-01-01T00:00:00Z' })}\n` };
}

for (const { name, change, signed } of DURING_VERIFY) {
  test(`signed_rechecks_newest_entry_after_verify, signed_rechecks_section_after_verify: with ${name} while ssh-keygen -Y verify runs, signed() is ${signed}`, async () => {
    const { ctx, id, check } = await signedStory(signedPlan);
    const real = (process.env.PATH ?? '')
      .split(':')
      .map((dir) => join(dir, 'ssh-keygen'))
      .find((file) => existsSync(file));
    assert.ok(real, 'ssh-keygen is on the PATH');
    const target = (/** @type {string} */ file) => join(ctx.backlogDir, itemDir(ctx, id).path, file);
    const [entry] = readJsonl(ctx, itemDir(ctx, id), LOG).filter(({ event }) => event === 'signature');
    const document = readFileSync(target(DOCUMENT), 'utf8');
    const plan = /** @type {string} */ (signedText(document, PLAN));
    const changed = change({ document, log: readFileSync(target(LOG), 'utf8'), entry, plan, dir: ctx.backlogDir });
    // An ssh-keygen that writes the change, then runs the real one.
    const bin = mkTempDir('bl-changing-ssh-keygen-');
    const staged = join(bin, 'staged');
    const copy = changed ? `[ "$2" = verify ] && cp '${staged}' '${target(changed.file)}'\n` : '';
    if (changed) writeFileSync(staged, changed.text);
    writeFileSync(join(bin, 'ssh-keygen'), `#!/bin/sh\n${copy}exec '${real}' "$@"\n`, { mode: 0o755 });
    assert.equal(await withEnv({ PATH: `${bin}:${process.env.PATH}` }, () => check(SIGNED)), signed);
    if (changed) assert.equal(readFileSync(target(changed.file), 'utf8'), changed.text, 'the change ran during verify');
  });
}

// One path kind for each result of the two call sites; the ssh-signature tests cover each kind.
for (const { name, make, file } of [true, false].map((file) => ALLOWED_SIGNERS_PATHS.find((p) => p.file === file))) {
  test(`allowed_signers_requires_file_for_sign_and_signed: with config/allowed_signers as ${name}, ${file ? 'bl-next sign commits and signed() is true' : 'bl-next sign refuses and signed() throws'}`, async () => {
    const { ctx, id, check } = await signedStory(signedPlan);
    make(ctx.backlogDir);
    if (file) {
      assert.equal(await check(SIGNED), true);
      await blSign(ctx, id, PLAN);
      return;
    }
    const base = git(ctx.backlogDir, 'rev-parse', 'HEAD');
    await assert.rejects(blSign(ctx, id, PLAN), {
      message: "no config/allowed_signers in the backlog: bl sign finds the signer's principal there",
    });
    assert.equal(git(ctx.backlogDir, 'rev-parse', 'HEAD'), base);
    await assert.rejects(check(SIGNED), { message: `${SIGNED}: signed(): no config/allowed_signers in the backlog` });
  });
}

test('signed() reads config/allowed_signers at each check: after a commit removes the signer, it is false', async () => {
  const { ctx, id, check } = await signedStory(signedPlan);
  assert.equal(await check(SIGNED), true);
  writeFileSync(join(ctx.backlogDir, ALLOWED_SIGNERS), `junior ${stranger.pub}\n`);
  git(ctx.backlogDir, 'commit', '-q', '-m', 'remove senior-eng', '--', ALLOWED_SIGNERS);
  assert.equal(await check(SIGNED), false);
});

// ---- shop predicates ----

const PREDICATES = [
  'repos: {}',
  'plugin_registry:',
  '  predicates:',
  `    readme_mentions: 'grep -q {{args.0}} README.md'`,
  // Each argument goes to .bl/args, which git ignores, as one line <value>.
  `    record: "mkdir -p .bl && printf '<%s>\\\\n' {{args.0}} >> .bl/args"`,
  `    fails: 'exit 1'`,
  `    passes_at_1: { command: 'exit 1', exit_codes: { 1: success } }`,
  '',
].join('\n');

/** The backlog of `predicateBacklog`, which the file builds once; each call gives a copy. */
const predicates = copies(async () => {
  const ctx = engineBacklog({}, PREDICATES);
  writeFileSync(join(ctx.backlogDir, 'README.md'), 'a widget\n');
  await createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'idle' } }]);
  return ctx;
});

/**
 * A copy of a backlog with the shop predicates, a README.md in its root that holds `widget`, and S-1
 * titled `story 1`.
 */
async function predicateBacklog() {
  const ctx = await predicates();
  return { ctx, story: engineRecord(ctx, recordReader(ctx)('S-1')) };
}

test('a shop predicate runs its command in the backlog root: true at exit 0, false at exit 1, and by its exit_codes', async () => {
  const { ctx, story } = await predicateBacklog();
  const conditions = bindConditions(ctx, 'S-1');
  assert.equal(await conditions.evaluate('predicates.readme_mentions("widget")', story), true);
  assert.equal(await conditions.evaluate('predicates.readme_mentions("gadget")', story), false);
  assert.equal(await conditions.evaluate('predicates.fails()', story), false);
  assert.equal(await conditions.evaluate('predicates.passes_at_1()', story), true);
});

test("each predicate argument reaches the command as one argument: an expression's value, an int and a timestamp as JSON text", async () => {
  const { ctx, story } = await predicateBacklog();
  const conditions = bindConditions(ctx, 'S-1');
  for (const expr of ['item_id', 'title', '180', 'timestamp("2026-01-01T00:00:00Z")', '"$(echo no)"']) {
    assert.equal(await conditions.evaluate(`predicates.record(${expr})`, story), true, expr);
  }
  assert.equal(
    readFileSync(join(ctx.backlogDir, '.bl/args'), 'utf8'),
    '<S-1>\n<story 1>\n<180>\n<2026-01-01T00:00:00.000Z>\n<$(echo no)>\n',
  );
});
