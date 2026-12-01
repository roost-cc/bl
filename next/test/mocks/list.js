// The mock of the `list` op: two stories, one closed, listed with --all.
import { createItems, engineBacklog } from '../helpers/engine-backlog.js';

const ctx = engineBacklog();
await createItems(ctx, [
  { type: 'story', state: { status: 'draft', run: 'idle' } },
  { type: 'story', state: { status: 'done', run: 'idle' } },
]);

export default { argv: ['--all'], ctx };
