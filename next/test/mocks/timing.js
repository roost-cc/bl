// The mock of the `timing` op: two stories, one of which is forced to done.
import { createItems } from '../helpers/engine-backlog.js';
import { defaultBacklog } from './default-backlog.js';
import { storeWrite } from '../../store/write.js';

const ctx = defaultBacklog();
const [id] = await createItems(ctx, [
  { type: 'story', state: { status: 'draft', run: 'idle' } },
  { type: 'story', state: { status: 'draft', run: 'idle' } },
]);
await storeWrite(ctx, { message: 'chore: done' }, (w) => {
  w.state(id, { status: 'done', run: 'idle' });
  w.log(id, {
    at: new Date().toISOString(),
    event: 'force',
    path: '/status',
    to: 'done',
    status: 'done',
    by: 'operator',
    note: 'n',
  });
});

export default { argv: ['--type', 'story'], ctx };
