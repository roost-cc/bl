// The mock of the `item` op: one `get` of a story's section that holds two checkboxes.
import { itemStatusLines } from '../helpers/config-fixture.js';
import { createItems, engineBacklog } from '../helpers/engine-backlog.js';
import { storeWrite } from '../../store/write.js';

const ctx = engineBacklog({}, 'repos: {}\n', undefined, {
  'config/items/story.yaml': `dir: stories\n${itemStatusLines('story')}sections:\n  - { name: Acceptance Criteria, required: true }\n`,
});
const [id] = await createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'idle' } }]);
await storeWrite(ctx, { message: 'chore: criteria' }, (w) =>
  w.set(id, 'Acceptance Criteria', '- [ ] one\n- [x] two\n'),
);

export default { argv: ['get', id, 'Acceptance Criteria'], ctx };
