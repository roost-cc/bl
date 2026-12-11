import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { oldItemFile as file, runSteps, seededBacklog as backlog } from '../test/helpers/migration-ops.js';
import { documentText, ITEMS, unmappedFields } from './items.js';

/** Run the step on `root`, and give what it printed. */
const runStep = (t, root) => runSteps(t, root, [ITEMS]);

const read = (root, path) => readFileSync(join(root, path), 'utf8');
const json = (root, path) => JSON.parse(read(root, path));

const ITEMS_OF_TODAY = {
  'components/C00-infrastructure/index.md': file(
    ['component_id: C00', 'title: Infrastructure', 'repo: bl', 'home: true', 'paths: ["*"]'],
    '\n# C00 · Infrastructure\n\n## Boundary\n\nThe root.\n',
  ),
  'themes/residence/index.md': file(
    ['theme_id: residence', 'title: Residence', 'repos: []'],
    '\n## Overview\n\nHomes.\n',
  ),
  'themes/backlog/index.md': file(['theme_id: backlog', 'title: Backlog', 'repos: []'], '\n## Overview\n\nWork.\n'),
  'epics/E50-sign-up/index.md': file(['epic_id: E50', 'title: Sign up', 'theme: residence'], '\n## Outcome\n\nIn.\n'),
  'features/F9-done/index.md': file(
    [
      'feature_id: F-9',
      'title: Done feature',
      'theme: backlog',
      'epic: E50',
      'review_rounds_max: 2',
      'added: 2026-12-01',
      'transitions:',
      '  - { at: "2026-12-01T00:00:00Z", to: draft, by: new }',
      '  - { at: "2026-12-02T00:00:00Z", to: done, by: merge }',
    ],
    '\n## Goal\n\nShip.\n',
  ),
  'features/F10-open/index.md': file(
    [
      'feature_id: F-10',
      'title: Open feature',
      'theme: residence',
      'review_rounds_max: 3',
      'added: 2026-12-01',
      'transitions:',
      '  - { at: "2026-12-01T00:00:00Z", to: draft, by: new }',
      '  - { at: "2026-12-02T00:00:00Z", to: refined, by: refine }',
      '  - { at: "2026-12-03T00:00:00Z", to: in_refinement, by: refine }',
    ],
    '\n## Goal\n\nShip.\n',
  ),
  'features/F10-open/change.md': 'The change document.\n',
  'stories/S01-login/index.md': file(
    [
      'story_id: S-01',
      'title: Login',
      'component: C00',
      'feature: F-9',
      'type: refactor',
      'points: 2',
      'effort: ""',
      'status: done',
      'added: 2026-04-21',
      'completed: 2026-04-22',
      'commit: abc1234',
      'plugins: [app-tests]',
      'tokens_input: "5"',
      'tokens_output: "6"',
      'tokens_cache_creation: "7"',
      'tokens_cache_read: "8"',
      'tokens_updated: 2026-04-22',
    ],
    '\n## Summary\n\nSign in.\n',
  ),
  'tasks/T3-open-after-merge.md': file(
    [
      'task_id: T-3',
      'title: Open after merge',
      'unit: F-9',
      'owner: operator',
      'added: 2026-12-02',
      'transitions:',
      '  - { at: "2026-12-02T00:00:00Z", to: draft, by: new }',
    ],
    '\nRun it.\n',
  ),
};

test('the step moves each item to its new directory and writes its files and the containment graph', (t) => {
  const root = backlog(t, ITEMS_OF_TODAY);
  const printed = runStep(t, root);

  // New directories: padded ids lose their zeros, themes are numbered by sorted slug, a flat task moves in.
  for (const gone of [
    'components/C00-infrastructure',
    'stories/S01-login',
    'themes/residence',
    'tasks/T3-open-after-merge.md',
  ]) {
    assert.equal(existsSync(join(root, gone)), false, gone);
  }
  assert.equal(read(root, 'features/F10-open/change.md'), 'The change document.\n');

  // index.md: no frontmatter; a missing H1 from the title, an existing one kept.
  assert.equal(read(root, 'themes/TH2-residence/index.md'), '# Residence\n\n## Overview\n\nHomes.\n');
  assert.equal(
    read(root, 'components/C0-infrastructure/index.md'),
    '# C00 · Infrastructure\n\n## Boundary\n\nThe root.\n',
  );
  assert.equal(read(root, 'tasks/T3-open-after-merge/index.md'), '# Open after merge\n\nRun it.\n');

  // state.json: A3, idle, the counter on an open item only.
  assert.deepEqual(json(root, 'features/F10-open/state.json'), {
    status: 'refined',
    run: 'idle',
    counters: { peer_rounds: { threshold: 3 } },
  });
  assert.deepEqual(json(root, 'features/F9-done/state.json'), { status: 'done', run: 'idle' });
  assert.deepEqual(json(root, 'themes/TH1-backlog/state.json'), { status: 'open', run: 'idle' });

  // attributes.json, log.jsonl and usage.jsonl.
  assert.deepEqual(json(root, 'stories/S1-login/attributes.json'), { points: 2, category: 'chore', repos: ['bl'] });
  assert.deepEqual(json(root, 'tasks/T3-open-after-merge/attributes.json'), { owner: 'operator' });
  assert.deepEqual(json(root, 'epics/E50-sign-up/attributes.json'), {});
  assert.equal(
    read(root, 'stories/S1-login/log.jsonl'),
    '{"at":"2026-04-21T00:00:00Z","event":"created","by":"new"}\n' +
      '{"at":"2026-04-22T00:00:00Z","event":"flow_end","ended":"stop","status":"done","commits":[{"repo":"bl","sha":"abc1234"}]}\n',
  );
  assert.equal(read(root, 'epics/E50-sign-up/log.jsonl'), '');
  assert.equal(
    read(root, 'stories/S1-login/usage.jsonl'),
    '{"at":"2026-04-22T00:00:00Z","step":"before-migration","agent":"interactive","input":5,"output":6,"cache_creation":7,"cache_read":8}\n',
  );
  assert.equal(existsSync(join(root, 'features/F9-done/usage.jsonl')), false);

  // Containment by new id; the epic's theme is dropped; the open task under a done feature gets no
  // edge, and its created entry names the feature.
  assert.deepEqual(json(root, 'graphs/containment.json'), {
    'F-10': { theme: 'TH-2' },
    'F-9': { epic: 'E-50', theme: 'TH-1' },
    'S-1': { component: 'C-0', unit: 'F-9' },
  });
  assert.deepEqual(JSON.parse(read(root, 'tasks/T3-open-after-merge/log.jsonl')).items, { unit: 'F-9' });
  assert.deepEqual(printed, [
    'T-3 unit F-9: no containment edge, an open item under a closed parent (D-624); its created log entry names it',
  ]);
  // A trailing in_refinement: an entry to the status the item takes names it.
  assert.equal(
    read(root, 'features/F10-open/log.jsonl').split('\n').at(-2),
    '{"at":"2026-12-03T00:00:00Z","event":"flow_end","ended":"stop","status":"refined","commits":[],"note":"dropped in_refinement (2026-12-03T00:00:00Z)"}',
  );
});

test('a field that no migration rule names stops the step, naming it', (t) => {
  const root = backlog(t, {
    'epics/E50-sign-up/index.md': file(['epic_id: E50', 'title: Sign up', 'owner_team: core'], '\n## Outcome\n'),
  });
  assert.throws(() => runStep(t, root), /epics\/E50-sign-up\/index\.md: no migration rule names the field owner_team/);
});

test('itemsRejectUnmappedFieldsByType: a field of another type, or a tokens_* field no rule reads, has no rule', (t) => {
  const TYPES = ['story', 'feature', 'batch', 'epic', 'component', 'theme', 'task'];
  // Each field and the types that have a rule for it.
  const CASES = [
    ['tokens_mystery', []],
    ['tokens_input', ['story', 'feature', 'batch']],
    ['tokens_headless_cache_read', ['story', 'feature', 'batch']],
    ['tokens_by_step', ['story', 'feature', 'batch']],
    ['tokens_updated', ['story', 'feature', 'batch']],
    ['home', ['component']],
    ['repo', ['component']],
    ['paths', ['component']],
    ['owner', ['task']],
    ['unit', ['task']],
    ['done', ['task']],
    ['note', ['task']],
    ['brief', ['theme']],
    ['repos', ['theme']],
    ['points', ['story']],
    ['effort', ['story']],
    ['type', ['story']],
    ['component', ['story']],
    ['feature', ['story']],
    ['batch', ['story']],
    ['parent', ['story']],
    ['found_by', ['story']],
    ['superseded_by', ['story']],
    ['approved', ['feature']],
    ['epic', ['feature']],
    ['theme', ['feature', 'epic']],
    ['status', ['story', 'feature', 'task']],
    ['completed', ['story', 'feature', 'batch']],
    ['commit', ['story', 'feature', 'batch']],
    ['review_rounds_max', ['story', 'feature', 'batch']],
    ['transitions', ['story', 'feature', 'batch', 'task']],
    ['added', ['story', 'feature', 'batch', 'task']],
    ['title', TYPES],
    ['plugins', ['story', 'feature', 'batch', 'component']],
    ['plugins-test', ['story', 'feature', 'batch', 'component']],
    ['update_pr', ['story']],
    ['review', ['story']],
  ];
  for (const [field, types] of CASES) {
    for (const type of TYPES) {
      const item = {
        type,
        id: 'X',
        path: 'x',
        frontmatter: { [`${type}_id`]: 'X', [field]: '1' },
        body: '',
        status: null,
      };
      assert.deepEqual(unmappedFields(item), types.includes(type) ? [] : [field], `${field} of a ${type}`);
    }
  }
  // The step stops on such a field, before it changes anything.
  const root = backlog(t, {
    'stories/S1-x/index.md': file(['story_id: S-1', 'title: X', 'points: 1', 'brief: [docs/a.md]'], '\n# X\n'),
  });
  assert.throws(() => runStep(t, root), /stories\/S1-x\/index\.md: no migration rule names the field brief of a story/);
  assert.ok(existsSync(join(root, 'stories/S1-x/index.md')));
  // A refused field stops the step and names what to do first; it has no rule that reads it.
  const refusing = backlog(t, {
    'stories/S1-x/index.md': file(['story_id: S-1', 'title: X', 'points: 1', 'depends_on: [S-2]'], '\n# X\n'),
  });
  assert.throws(
    () => runStep(t, refusing),
    /stories\/S1-x\/index\.md: the migration refuses depends_on: move it into blockers\.json with today's scripts\/migrate-depends-on\.js, then rerun/,
  );
  assert.ok(existsSync(join(refusing, 'stories/S1-x/index.md')));
  const story = {
    type: 'story',
    id: 'S-1',
    path: 'x',
    frontmatter: { story_id: 'S-1', depends_on: [] },
    body: '',
    status: null,
  };
  assert.deepEqual(unmappedFields(story), ['depends_on']);
});

test('usageRejectsMalformedStepMaps: a number or a date that is not text stops the step and names the item', (t) => {
  // Each reader of a whole number or a date outside usage.json: state, attributes and log.
  for (const [line, error] of [
    ['review_rounds_max: [2]', /stories\/S1-x\/index\.md: review_rounds_max is \[.*\], not a whole number/],
    ['points: { n: 1 }', /stories\/S1-x\/index\.md: points is \{.*\}, not a whole number/],
    ['added: [2026-12-01]', /stories\/S1-x\/index\.md: added is \[.*\], not a date/],
  ]) {
    const field = line.split(':')[0];
    const lines = ['story_id: S-1', 'title: X', 'points: 1', 'added: 2026-12-01'].filter((l) => !l.startsWith(field));
    const root = backlog(t, { 'stories/S1-x/index.md': file([...lines, line], '\n# X\n') });
    assert.throws(() => runStep(t, root), error, line);
  }
});

test('documentText keeps an H1 and adds one from the title when there is none', () => {
  const doc = (body) =>
    documentText({ type: 'story', id: 'S-1', path: 'x', frontmatter: { title: 'T: x' }, body, status: null });
  assert.equal(doc('\n\n# S-1 · T\n\nText.\n'), '# S-1 · T\n\nText.\n');
  assert.equal(doc('\n## Summary\n\nText.\n'), '# T: x\n\n## Summary\n\nText.\n');
  // A level-1 heading inside a fenced code block is no title.
  assert.equal(doc('```\n# not a title\n```\n'), '# T: x\n\n```\n# not a title\n```\n');
});
