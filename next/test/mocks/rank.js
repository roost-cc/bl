// The mock of the `rank` op: three features ranked F-1, F-2, F-3, and F-3 moved before F-1.
import { createItems, engineBacklog, setGraph } from '../helpers/engine-backlog.js';

const ctx = engineBacklog({}, '  - { name: rank, engine: rank, nodes: [feature, story] }\nrepos: {}\n');
const idle = { status: 'draft', run: 'idle' };
const ids = await createItems(ctx, [
  { type: 'feature', state: idle },
  { type: 'feature', state: idle },
  { type: 'feature', state: idle },
]);
await setGraph(ctx, 'rank', ids);

export default { argv: [ids[2], '--before', ids[0]], ctx };
