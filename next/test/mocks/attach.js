// The mock of the `attach` op: a draft story attached to a feature.
import { createItems } from '../helpers/engine-backlog.js';
import { defaultBacklog } from './default-backlog.js';

const ctx = defaultBacklog();
const idle = (/** @type {string} */ status) => ({ status, run: 'idle' });
const [feature, story] = await createItems(ctx, [
  { type: 'feature', state: idle('draft') },
  { type: 'story', state: idle('draft') },
]);

export default { argv: [story, feature], ctx };
