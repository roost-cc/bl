// The mock of the `attach` op: a draft story attached to a feature.
import { createItems, engineBacklog } from '../helpers/engine-backlog.js';

const ctx = engineBacklog();
const idle = (/** @type {string} */ status) => ({ status, run: 'idle' });
const [feature, story] = await createItems(ctx, [
  { type: 'feature', state: idle('draft') },
  { type: 'story', state: idle('draft') },
]);

export default { argv: [story, feature], ctx };
