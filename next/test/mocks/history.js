// The mock of the `history` op: one story that a later commit refines, with --commits, and the
// command history of that commit, with --commands.
import { withRecorder } from '../../lib/command-history.js';
import { createItems, engineBacklog } from '../helpers/engine-backlog.js';
import { storeWrite } from '../../store/write.js';

const ctx = engineBacklog();
const [id] = await createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'idle' } }]);
await withRecorder({ backlogDir: ctx.backlogDir, keepDays: 14, bl: ['bl', 'refine', id] }, () =>
  storeWrite(ctx, { message: 'refine: write', trailers: ['Bl-Flow: story'] }, (w) =>
    w.state(id, { status: 'in_refinement', run: 'idle' }),
  ),
);

export default { argv: [id, '--commits', '--commands'], ctx };
