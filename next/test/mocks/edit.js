// The mock of the `edit` op: a story, and `true` as the editor, which leaves it as it is.
import { createItems, engineBacklog } from '../helpers/engine-backlog.js';

process.env.VISUAL = 'true';
const ctx = engineBacklog();
const [id] = await createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'idle' } }]);

export default { argv: [id], ctx };
