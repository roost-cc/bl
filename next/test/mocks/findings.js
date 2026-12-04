// The mock of the `findings` op: the findings of story S-1's work unit F-1.
import { findingsBacklog } from '../helpers/findings-backlog.js';

const ctx = await findingsBacklog();

export default { argv: ['S-1'], ctx };
