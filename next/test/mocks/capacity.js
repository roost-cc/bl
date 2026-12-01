// The mock of the `capacity` op: two replay profiles, one with `replay` on its PATH and a model, and
// one without it, so one record has capacity and one has none.
import { engineBacklog } from '../helpers/engine-backlog.js';
import { noReplayPath, replayEnv, scriptOf } from '../helpers/replay.js';

const env = replayEnv(scriptOf([]));
const ctx = engineBacklog({}, undefined, undefined, {
  'config/agents.yaml': [
    `open: { adapter: replay, model: m1, env: ${JSON.stringify(env)} }`,
    `absent: { adapter: replay, env: ${JSON.stringify(noReplayPath())} }`,
    '',
  ].join('\n'),
});

export default { argv: [], ctx };
