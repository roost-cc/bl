// The mock of the `depend` op: a draft story that waits for another before in_progress.
import { createItems } from '../helpers/engine-backlog.js';
import { defaultBacklog } from './default-backlog.js';

const ctx = defaultBacklog();
const idle = (/** @type {string} */ status) => ({ status, run: 'idle' });
const [other, story] = await createItems(ctx, [
  { type: 'story', state: idle('draft') },
  { type: 'story', state: idle('draft') },
]);

export default { argv: [story, 'in_progress', other, 'status == "implemented"'], ctx };
