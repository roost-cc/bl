// The mock of the `gc` op: a superseded story with one `.bl/tmp/` entry, run with `--dry-run`.
import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { STAGING_DIR, itemStagingName } from '../../lib/staging.js';
import { createItems } from '../helpers/engine-backlog.js';
import { defaultBacklog } from './default-backlog.js';

const ctx = defaultBacklog();
const [id] = await createItems(ctx, [{ type: 'story', state: { status: 'superseded', run: 'idle' } }]);
const entry = join(ctx.backlogDir, STAGING_DIR, `${itemStagingName('agent', id)}-mock01`);
mkdirSync(entry, { recursive: true });
writeFileSync(join(entry, 'prompt.md'), 'a prompt\n');

export default { argv: ['--dry-run'], ctx };
