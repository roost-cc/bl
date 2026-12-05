// The mock of the `defer` op: F-1's open finding R1-1 moved to its Deferred section.
import { findingsBacklog } from '../helpers/findings-backlog.js';

const ctx = await findingsBacklog();

export default { argv: ['F-1', 'R1-1', '--section', 'Deferred'], ctx };
