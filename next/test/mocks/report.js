// The mock of the `report` op: a backlog whose partial `report` is one line.
import { engineBacklog } from '../helpers/engine-backlog.js';

const ctx = engineBacklog({}, 'repos: {}\n', undefined, { 'config/partials/report.mustache': '# Report\n' });

export default { argv: [], ctx };
