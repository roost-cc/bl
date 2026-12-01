// The mock of the `next` op: S-2 and S-3 wait for S-1, ranked S-2 then S-3. With --after S-1, S-2
// is skipped (S-1 is not done) and S-3, whose entry is true, is the answer.
import { createItems, engineBacklog, setGraph } from '../helpers/engine-backlog.js';

const ctx = engineBacklog({}, '  - { name: rank, engine: rank, nodes: [feature, story] }\nrepos: {}\n');
const OPEN = { status: 'draft', run: 'idle' };
await createItems(ctx, [
  { type: 'story', state: OPEN },
  { type: 'story', state: OPEN },
  { type: 'story', state: OPEN },
]);
await setGraph(ctx, 'dependency', {
  'S-2': { done: [{ 'S-1': 'status == "done"' }] },
  'S-3': { done: [{ 'S-1': 'true' }] },
});
await setGraph(ctx, 'rank', ['S-2', 'S-3']);

export default { argv: ['--after', 'S-1'], ctx };
