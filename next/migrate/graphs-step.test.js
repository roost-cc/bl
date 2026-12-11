import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { checkGraphText, gitattributes, graph } from '../store/graphs.js';
import { fileOps, oldItemFile as file, runSteps, seededBacklog } from '../test/helpers/migration-ops.js';
import { BLOCKERS, GRAPHS, PRIORITY } from './graphs-step.js';
import { storeContext } from './items.js';

/** One of today's items with the status `status`. */
const item = (type, id, status) =>
  file(
    [`${type}_id: ${id}`, `title: ${id}`, 'transitions:', `  - { at: "2026-12-01T00:00:00Z", to: ${status}, by: new }`],
    '\n',
  );

const HOLDS = [
  { blocker: 'S01', gate: 'order', unit: 'S-2', until: 'implemented' },
  { blocker: 'F-9', gate: 'in_refinement', unit: 'F-8', until: 'done' },
  { blocker: 'S-2', gate: 'in_progress', unit: '*', until: 'done', active_when: { unit: 'F-8', status: 'done' } },
  { blocker: 'F-8:bl', gate: 'merge', unit: 'F-8:app', until: 'merged' },
  { blocker: 'S01', gate: 'done', unit: 'F-9', until: 'done' },
];

test('the step writes the dependency and rank graphs, names their merge drivers and deletes the old files', (t) => {
  const root = seededBacklog(t, {
    'stories/S01-a/index.md': item('story', 'S-01', 'refined'),
    'stories/S2-b/index.md': item('story', 'S-2', 'draft'),
    'features/F8-c/index.md': item('feature', 'F-8', 'draft'),
    'features/F9-d/index.md': item('feature', 'F-9', 'done'),
    [BLOCKERS]: JSON.stringify({ schema: 'bl-blockers/v2', edges: HOLDS }),
    [PRIORITY]: '- F-9\n- F-8\n- S01\n',
    '.gitattributes': '*.png binary\n/blockers.json merge=bl-blockers\n',
  });
  const printed = runSteps(t, root, [GRAPHS]);
  const ctx = storeContext(root);
  const read = (path) => readFileSync(join(root, path), 'utf8');

  const dependency = read('graphs/dependency.json');
  assert.deepEqual(checkGraphText(graph(ctx, 'dependency'), dependency), []);
  assert.deepEqual(JSON.parse(dependency), {
    'F-8': { refined: [{ 'F-9': 'status in ["done", "superseded"]' }] },
    'S-2': {
      in_progress: [
        {
          'S-1':
            'status in ["implemented", "ready_for_review", "in_review", "changes_requested", "ready_for_merge", "merged", "done", "superseded"]',
        },
      ],
    },
  });
  assert.deepEqual(JSON.parse(read('graphs/rank.json')), ['F-8', 'S-1']);
  assert.deepEqual(printed, [
    `${BLOCKERS}: 2 holds became dependency entries`,
    `${BLOCKERS}: 1 holds on closed items dropped (Decision A6)`,
    `${BLOCKERS}: 1 merge holds dropped (Decision A6)`,
    `${BLOCKERS}: 1 '*' holds dropped (D-608)`,
    `${PRIORITY}: 1 closed items left out of the rank chain`,
  ]);

  // .gitattributes keeps its other lines, names each graph's driver, and no longer bl-blockers.
  const attributes = read('.gitattributes');
  assert.equal(
    attributes,
    '*.png binary\n' +
      '/graphs/containment.json merge=bl-graph-containment\n' +
      '/graphs/dependency.json merge=bl-graph-dependency\n' +
      '/graphs/rank.json merge=bl-graph-rank\n',
  );
  assert.equal(gitattributes(ctx).text, attributes);
  assert.equal(existsSync(join(root, BLOCKERS)), false);
  assert.equal(existsSync(join(root, PRIORITY)), false);
});

test('with neither old file and every driver named, the step changes nothing', (t) => {
  const root = seededBacklog(t, {});
  const attributes = gitattributes(storeContext(root)).text;
  writeFileSync(join(root, '.gitattributes'), attributes);
  const { ops, paths } = fileOps(root);
  GRAPHS.run({ root, backlog: root, dryRun: false, items: [], ops });
  assert.deepEqual([...paths], []);
});
