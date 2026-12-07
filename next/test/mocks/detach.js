// The mock of the `detach` op: a draft story detached from the feature that holds it.
import { createItems, engineBacklog, setGraph } from '../helpers/engine-backlog.js';

const ctx = engineBacklog();
const idle = (/** @type {string} */ status) => ({ status, run: 'idle' });
const [feature, story] = await createItems(ctx, [
  { type: 'feature', state: idle('draft') },
  { type: 'story', state: idle('draft') },
]);
await setGraph(ctx, 'containment', { [story]: { unit: feature } });

export default { argv: [story, feature], ctx };
