// The mock of the `backlog_plugin` op: `bl lint` with `backlog.lint: true {{path}}` on the Markdown of one story.
import { createItems, engineBacklog } from '../helpers/engine-backlog.js';

const ctx = engineBacklog(
  {},
  "repos: {}\nplugin_registry: { stages: { backlog.format: none, backlog.lint: 'true {{path}}' } }\n",
);
const [id] = await createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'idle' } }]);

export default { argv: ['backlog.lint', id], ctx };
