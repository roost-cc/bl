// The shared start check of the boxes of one step (S-2134, finding R1-2): `boxFaults` walks the
// boxes of the step and gives one fault per problem of a box, and `typeStatusProblems` checks a
// box's item type and statuses. `run_children` and `set_status` use both.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boxFaults, typeStatusProblems } from './box-faults.js';

const AT = { file: 'config/flows/story.yaml', path: '/flows/story/steps/fix' };

test('boxFaults gives each problem of a box of the step once, at the box, and reads no box of another step', () => {
  // A subflow that two boxes run gives its box twice in the flat graph, with the same source.
  const flowSet = /** @type {any} */ ({
    flows: {
      story: {
        nodes: {
          'a/fix': { step: 'x', with: { n: 1 }, source: AT },
          'b/fix': { step: 'x', with: { n: 1 }, source: AT },
          other: { step: 'y', with: { n: 2 }, source: { file: AT.file, path: '/flows/story/steps/other' } },
        },
      },
    },
  });
  const seen = [];
  const storeCtx = /** @type {any} */ ({ backlogDir: '/b' });
  const faults = boxFaults(storeCtx, flowSet, 'x', (ctx, name, flow, args) => {
    seen.push([ctx.backlogDir, ctx.flowSet === flowSet, name, Object.keys(flow.nodes).length]);
    return [`bad ${args.n}`, 'worse'];
  });
  assert.deepEqual(faults, [
    { ...AT, rule: 'x', message: 'bad 1' },
    { ...AT, rule: 'x', message: 'worse' },
  ]);
  assert.deepEqual(seen, [
    ['/b', true, 'story', 3],
    ['/b', true, 'story', 3],
  ]);
});

test('typeStatusProblems names a type with no item definition, and each status that its type does not have', () => {
  const definitions = { story: { initial: 'draft', statuses: { open: ['draft', 'refined'], closed: ['done'] } } };
  const storeCtx = /** @type {any} */ ({ config: { file: (_kind, name) => definitions[name.replace('.yaml', '')] } });
  assert.deepEqual(typeStatusProblems(storeCtx, 'story', { from: 'draft', to: 'done' }), []);
  assert.deepEqual(typeStatusProblems(storeCtx, 'story', { from: 'gone', to: 'nowhere' }), [
    "from 'gone' is not a status of the type 'story'",
    "to 'nowhere' is not a status of the type 'story'",
  ]);
  assert.deepEqual(typeStatusProblems(storeCtx, 'ghost', { until: 'done' }), [
    "the type 'ghost' has no item definition, so no status 'done'",
  ]);
  assert.deepEqual(typeStatusProblems(storeCtx, 'ghost', { from: 'draft', to: 'refined' }), [
    "the type 'ghost' has no item definition, so no status 'draft' or 'refined'",
  ]);
});
