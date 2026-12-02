// The mock of the `history` op: one story that a later commit refines, with --commits.
import { createItems, engineBacklog } from '../helpers/engine-backlog.js';
import { storeWrite } from '../../store/write.js';

const ctx = engineBacklog();
const [id] = await createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'idle' } }]);
await storeWrite(ctx, { message: 'refine: write', trailers: ['Bl-Flow: story'] }, (w) =>
  w.state(id, { status: 'in_refinement', run: 'idle' }),
);

export default { argv: [id, '--commits'], ctx };
