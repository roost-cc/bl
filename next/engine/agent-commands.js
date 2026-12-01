/**
 * agent-commands.js — the engine side of the agent ops `capacity` and
 * `session` (F-157 D1). An op in `commands/` reaches `steps/` only through
 * an `engine/` module, as `resume` reaches `steps/agent.js` through
 * `engine/wait-session.js`.
 */

import { profileCapacities } from '../steps/capacity.js';

/**
 * The records of `bl capacity`: one per profile of `config/agents.yaml`, in
 * the file's order (F-157 D2).
 * @param {{ config: import('../config/load.js').Configuration }} ctx
 * @returns {Promise<import('../steps/capacity.js').ProfileCapacity[]>}
 */
export const capacities = async (ctx) => await profileCapacities(ctx);
