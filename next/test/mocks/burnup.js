// The mock of the `burnup` op: two stories, one of which a later commit refines, each counted as 1.
import { createItems } from '../helpers/engine-backlog.js';
import { defaultBacklog } from './default-backlog.js';
import { storeWrite } from '../../store/write.js';

const ctx = defaultBacklog();
const [id] = await createItems(ctx, [
  { type: 'story', state: { status: 'draft', run: 'idle' } },
  { type: 'story', state: { status: 'draft', run: 'idle' } },
]);
await storeWrite(ctx, { message: 'refine: write', trailers: ['Bl-Flow: story'] }, (w) =>
  w.state(id, { status: 'in_review', run: 'idle' }),
);

export default { argv: ['--type', 'story', '--measure', '1'], ctx };
