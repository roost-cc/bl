// The mock of the `new` op: a story made in a feature, found by that feature.
import { createItems, engineBacklog } from '../helpers/engine-backlog.js';

const ctx = engineBacklog();
const [feature] = await createItems(ctx, [{ type: 'feature', state: { status: 'draft', run: 'idle' } }]);

export default { argv: ['story', '--title', 'A story', '--parent', feature, '--found-by', feature], ctx };
