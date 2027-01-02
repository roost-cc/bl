// The mock of the `new` op: a story made in a feature, found by that feature.
import { createItems } from '../helpers/engine-backlog.js';
import { defaultBacklog } from './default-backlog.js';

const ctx = defaultBacklog();
const [feature] = await createItems(ctx, [{ type: 'feature', state: { status: 'draft', run: 'idle' } }]);

export default { argv: ['story', '--title', 'A story', '--parent', feature, '--found-by', feature], ctx };
