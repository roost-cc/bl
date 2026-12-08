// The mock of the `shell` op: a command line that prints nothing and exits 3, in a backlog's root.
import { engineBacklog } from '../helpers/engine-backlog.js';

const ctx = { ...engineBacklog(), command: 'top' };

export default { argv: ['exit 3', 'a', '--json'], ctx };
