// The mock of the `history` op: one story that a later commit refines, with --commits, and the
// command history of that commit, with --commands.
import { withRecorder } from '../../lib/command-history.js';
import { createItems } from '../helpers/engine-backlog.js';
import { defaultBacklog } from './default-backlog.js';
import { historyLineFaults } from '../../store/history.js';
import { storeWrite } from '../../store/write.js';

const ctx = defaultBacklog();
const [id] = await createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'idle' } }]);
const recorder = { backlogDir: ctx.backlogDir, keepDays: 14, bl: ['bl', 'refine', id], check: historyLineFaults };
await withRecorder(recorder, () =>
  storeWrite(ctx, { message: 'refine: write', trailers: ['Bl-Flow: story'] }, (w) =>
    w.state(id, { status: 'in_review', run: 'idle' }),
  ),
);

export default { argv: [id, '--commits', '--commands'], ctx };
