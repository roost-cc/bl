// The mock of the `list` op: two stories, one closed, listed with --all.
import { createItems } from '../helpers/engine-backlog.js';
import { defaultBacklog } from './default-backlog.js';

const ctx = defaultBacklog();
await createItems(ctx, [
  { type: 'story', state: { status: 'draft', run: 'idle' } },
  { type: 'story', state: { status: 'done', run: 'idle' } },
]);

export default { argv: ['--all'], ctx };
