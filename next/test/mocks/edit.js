// The mock of the `edit` op: a story, and `true` as the editor, which leaves it as it is.
import { createItems } from '../helpers/engine-backlog.js';
import { defaultBacklog } from './default-backlog.js';

process.env.VISUAL = 'true';
const ctx = defaultBacklog();
const [id] = await createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'idle' } }]);

export default { argv: [id], ctx };
