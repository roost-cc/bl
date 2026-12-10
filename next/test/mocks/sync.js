// The mock of the `sync` op: `bl sync --commit -m edit --item <id>` in a clone with an `origin`
// remote, on a story whose `index.md` was edited.
import { appendFileSync } from 'fs';
import { join } from 'path';
import { itemDir } from '../../store/items.js';
import { createItems, engineBacklog } from '../helpers/engine-backlog.js';
import { withOrigin } from '../helpers/git.js';

const ctx = engineBacklog({}, 'repos: {}\nplugin_registry: { stages: { backlog.format: none, backlog.lint: none } }\n');
const [id] = await createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'idle' } }]);
withOrigin(ctx.backlogDir);
appendFileSync(join(ctx.backlogDir, itemDir(ctx, id).path, 'index.md'), '\nAn edit.\n');

export default { argv: ['--commit', '-m', 'edit', '--item', id], ctx };
