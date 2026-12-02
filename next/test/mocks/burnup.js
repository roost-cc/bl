// The mock of the `burnup` op: two stories, one of which a later commit refines, each counted as 1.
import { createItems, engineBacklog } from '../helpers/engine-backlog.js';
import { storeWrite } from '../../store/write.js';

const ctx = engineBacklog();
const [id] = await createItems(ctx, [
  { type: 'story', state: { status: 'draft', run: 'idle' } },
  { type: 'story', state: { status: 'draft', run: 'idle' } },
]);
await storeWrite(ctx, { message: 'refine: write', trailers: ['Bl-Flow: story'] }, (w) =>
  w.state(id, { status: 'in_refinement', run: 'idle' }),
);

export default { argv: ['--type', 'story', '--measure', '1'], ctx };
