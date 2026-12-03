// The mock of the `backlog_plugin` op: `bl lint` with `bl.lint: true {{path}}` on the Markdown of one story.
import { createItems, engineBacklog } from '../helpers/engine-backlog.js';

const ctx = engineBacklog(
  {},
  "repos: {}\nplugin_registry: { stages: { bl.format: none, bl.lint: 'true {{path}}' } }\n",
);
const [id] = await createItems(ctx, [{ type: 'story', state: { status: 'draft', run: 'idle' } }]);

export default { argv: ['bl.lint', id], ctx };
