import { test } from 'node:test';
import assert from 'node:assert/strict';
import { jsonlText, logOf } from './log.js';

const IDS = { 'S-66': 'S-66', 'S-01': 'S-1', 'F-60': 'F-60', 'F-9': 'F-9' };
const find = (/** @type {string} */ text) => IDS[text] ?? null;

/** One of today's items with this frontmatter. */
const item = (frontmatter, type = 'story') => ({
  type,
  id: 'S-5',
  path: 'stories/S5-a/index.md',
  frontmatter,
  body: '',
  status: null,
});

const t = (at, to, by, extra = {}) => ({ at: `2026-12-${at}T10:00:00Z`, to, by, ...extra });
const opts = { initial: 'draft', find, repo: 'bl' };

test('the first transition is created; each later one a flow_end whose note keeps by, via, outcome and note', () => {
  const { entries, dropped } = logOf(
    item({
      transitions: [
        t('01', 'draft', 'new', { note: 'migrated' }),
        t('02', 'refined', 'refine', { via: 'refine', outcome: 'Ready.', note: 'n' }),
        t('03', 'fixing', 'review'),
      ],
    }),
    opts,
  );
  assert.deepEqual(entries, [
    { at: '2026-12-01T10:00:00Z', event: 'created', by: 'new' },
    {
      at: '2026-12-02T10:00:00Z',
      event: 'flow_end',
      ended: 'stop',
      status: 'refined',
      commits: [],
      note: 'by: refine; via: refine; outcome: Ready.; note: n',
    },
    {
      at: '2026-12-03T10:00:00Z',
      event: 'flow_end',
      ended: 'stop',
      status: 'changes_requested',
      commits: [],
      note: 'by: review',
    },
  ]);
  assert.deepEqual(dropped, []);
});

test('in_refinement and escalated get no entry; the next entry names them, a trailing one is a dropped line', () => {
  const { entries, dropped } = logOf(
    item({
      transitions: [
        t('01', 'draft', 'new'),
        t('02', 'in_refinement', 'refine'),
        t('03', 'escalated', 'run'),
        t('04', 'refined', 'refine'),
        t('05', 'in_refinement', 'refine'),
      ],
    }),
    opts,
  );
  assert.deepEqual(
    entries.map((e) => [e.status, e.note]),
    [
      [undefined, undefined],
      ['refined', 'dropped in_refinement (2026-12-02T10:00:00Z), escalated (2026-12-03T10:00:00Z); by: refine'],
    ],
  );
  assert.deepEqual(dropped, [
    'S-5 status in_refinement (2026-12-05T10:00:00Z): dropped, no later log entry notes it (Decision A8)',
  ]);
});

test('an item with only status: has created at added and a flow_end at completed, else at added', () => {
  const done = logOf(item({ status: 'done', added: '2026-04-21', completed: '2026-04-22', commit: 'acd8362' }), opts);
  assert.deepEqual(done.entries, [
    { at: '2026-04-21T00:00:00Z', event: 'created', by: 'new' },
    {
      at: '2026-04-22T00:00:00Z',
      event: 'flow_end',
      ended: 'stop',
      status: 'done',
      commits: [{ repo: 'bl', sha: 'acd8362' }],
    },
  ]);
  const superseded = logOf(item({ status: 'superseded', added: '2026-04-21' }), opts);
  assert.equal(superseded.entries[1].at, '2026-04-21T00:00:00Z');
  assert.deepEqual(logOf(item({ status: 'draft', added: '2026-04-21' }), opts).entries.length, 1);
  // An epic, a component or a theme has no date: an empty log.
  assert.deepEqual(logOf(item({}, 'epic'), opts).entries, []);
});

test('found_by, a parent story and a detached parent go in created; superseded_by in the entry to superseded', () => {
  const { entries } = logOf(
    item({
      transitions: [t('01', 'draft', 'new'), t('02', 'superseded', 'supersede')],
      found_by: 'F-60',
      parent: 'S-01',
      superseded_by: 'S-66',
    }),
    { ...opts, detached: { unit: 'F-9' } },
  );
  assert.deepEqual(entries[0].items, { found_by: 'F-60', parent: 'S-1', unit: 'F-9' });
  assert.deepEqual(entries[1].items, { superseded_by: 'S-66' });
  assert.throws(
    () => logOf(item({ transitions: [t('01', 'draft', 'new')], found_by: 'S-404' }), opts),
    /found_by 'S-404' names no item/,
  );
});

test('a superseded_by that names no one item, and one with no entry to superseded, go in a note', () => {
  const list = logOf(
    item({ transitions: [t('01', 'draft', 'new'), t('02', 'superseded', 'x')], superseded_by: 'S-9, S-11' }),
    opts,
  );
  assert.equal(list.entries[1].items, undefined);
  assert.equal(list.entries[1].note, 'by: x; superseded_by: S-9, S-11');
  const done = logOf(
    item({ transitions: [t('01', 'draft', 'new'), t('02', 'done', 'x')], superseded_by: 'S-66' }),
    opts,
  );
  assert.equal(done.entries[1].note, 'by: x; superseded_by: S-66');
});

test('commit: a map as it is, one SHA with the single repo, else in the note of the entry to done', () => {
  const ends = (frontmatter, repo = 'bl') =>
    logOf(
      item({
        transitions: [t('01', 'draft', 'new'), t('02', 'done', 'merge'), t('03', 'superseded', 'x')],
        ...frontmatter,
      }),
      {
        ...opts,
        repo,
      },
    ).entries.slice(1);
  assert.deepEqual(ends({ commit: { bl: 'abc1234', 'running-man': 'def5678' } })[0].commits, [
    { repo: 'bl', sha: 'abc1234' },
    { repo: 'running-man', sha: 'def5678' },
  ]);
  assert.deepEqual(ends({ commit: 'abc1234' })[0].commits, [{ repo: 'bl', sha: 'abc1234' }]);
  const noRepo = ends({ commit: 'abc1234' }, null);
  assert.deepEqual(noRepo[0], { ...noRepo[0], commits: [], note: 'by: merge; commit: abc1234' });
  assert.equal(ends({ commit: 'done by hand as F-62:op4' })[0].note, 'by: merge; commit: done by hand as F-62:op4');
  const map = ends({ commit: { bl: 'abc1234', app: 'by hand' } });
  assert.equal(map[0].note, 'by: merge; commit: bl abc1234, app by hand');
});

test('approved and completed go in the last note when no entry has their status; a task note on its done entry', () => {
  const feature = logOf(
    item({
      transitions: [t('01', 'draft', 'new'), t('02', 'done', 'x')],
      approved: '2026-12-01',
      completed: '2026-12-02',
    }),
    opts,
  );
  assert.equal(feature.entries[1].note, 'by: x; approved: 2026-12-01');
  const task = logOf(
    item(
      { transitions: [t('01', 'draft', 'new'), t('02', 'done', 'x')], done: '2026-12-02', note: 'S3 login updated' },
      'task',
    ),
    opts,
  );
  assert.equal(task.entries[1].note, 'by: x; note: S3 login updated');
  // A draft with an approved date: no flow_end to note it on.
  const draft = logOf(item({ transitions: [t('01', 'draft', 'new')], approved: '2026-12-01' }), opts);
  assert.deepEqual(draft.dropped, ['S-5 approved: 2026-12-01: dropped, the log has no flow_end to note it on']);
});

test('an entry that fails the log-entry schema is an error that names the item', () => {
  assert.throws(
    () => logOf(item({ transitions: [{ at: 'yesterday', to: 'draft', by: 'new' }] }), opts),
    /stories\/S5-a\/index\.md: log entry at yesterday/,
  );
});

test('jsonlText gives one line per entry', () => {
  assert.equal(jsonlText([{ a: 1 }, { b: 2 }]), '{"a":1}\n{"b":2}\n');
  assert.equal(jsonlText([]), '');
});
