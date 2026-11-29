// The mock of the `sign` op: a story whose Implementation Plan a test key signs, the key on one
// line of `config/allowed_signers`.
import { createItems } from '../helpers/engine-backlog.js';
import { keyPair, signingBacklog } from '../helpers/signing.js';
import { mkTempDir } from '../helpers/tempdir.js';

const { key, pub } = keyPair(mkTempDir('bl-sign-mock-'), 'signer');
const ctx = signingBacklog({ allowed: [`senior-eng ${pub}`], signingKey: key });
const [id] = await createItems(ctx, [{ type: 'story', state: { status: 'in_progress', run: 'idle' } }]);

export default { argv: [id, 'Implementation Plan'], ctx };
