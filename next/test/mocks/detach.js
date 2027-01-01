// The mock of the `detach` op: a draft story detached from the feature that holds it.
import { createItems, setGraph } from '../helpers/engine-backlog.js';
import { defaultBacklog } from './default-backlog.js';

const ctx = defaultBacklog();
const idle = (/** @type {string} */ status) => ({ status, run: 'idle' });
const [feature, story] = await createItems(ctx, [
  { type: 'feature', state: idle('draft') },
  { type: 'story', state: idle('draft') },
]);
await setGraph(ctx, 'containment', { [story]: { unit: feature } });

export default { argv: [story, feature], ctx };
