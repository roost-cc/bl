// The mock of the `force` op: an idle story whose status is set to `implemented`, with a note.
import { createItems } from '../helpers/engine-backlog.js';
import { defaultBacklog } from './default-backlog.js';

const ctx = defaultBacklog();
const [id] = await createItems(ctx, [{ type: 'story', state: { status: 'in_progress', run: 'idle' } }]);

export default { argv: [id, '/status', 'implemented', 'the operator checked it'], ctx };
