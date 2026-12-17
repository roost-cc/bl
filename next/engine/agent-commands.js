/**
 * agent-commands.js — the engine side of the agent ops `capacity` and
 * `session` (F-157 D1). An op in `commands/` reaches `steps/` only through
 * an `engine/` module, as `resume` reaches `steps/agent.js` through
 * `engine/wait-session.js`.
 */

import { plainSession, promptFault, renderPrompt } from '../steps/agent.js';
import { firstWithCapacity, profileCapacities, profileFaults, profileOf, profilesOf } from '../steps/capacity.js';
import { hasTerminal } from './conditions.js';

/** @typedef {import('../config/load.js').Configuration} Configuration */

/**
 * The records of `bl capacity`: one per profile of `config/agents.yaml`, in
 * the file's order (F-157 D2).
 * @param {{ config: Configuration }} ctx
 * @returns {Promise<import('../steps/capacity.js').ProfileCapacity[]>}
 */
export const capacities = async (ctx) => await profileCapacities(ctx);

/**
 * What comes before the words of `bl session` in the first message. Without it,
 * an agent CLI takes a lone word that names one of its subcommands, for example
 * `update`, as that subcommand; `claude` does so even after `--` (S-2138).
 */
const FIRST_WORDS = 'The starting prompt is: ';

/**
 * Run an interactive agent session with the prompt file `prompt` of
 * `config/prompts/`, and no item and no outcome schema (`bl session`, F-157
 * D3). The checks come first, so a session that cannot run starts nothing:
 *
 *   1. `agent` is refused with its `profileFaults`.
 *   2. Without a terminal (`hasTerminal`), it throws.
 *   3. A prompt file that `config/prompts/` does not have is an error.
 *   4. The profile is `agent`, else the first profile of `config/agents.yaml`
 *      with capacity (`firstWithCapacity`, Decision A3); with none, it throws
 *      each profile's reason.
 *   5. The prompt is rendered over an empty record with no `session` key
 *      (`renderPrompt`) and goes in as system prompt text. `text`, joined by
 *      spaces, goes in after `FIRST_WORDS` as the first message; with no words,
 *      or only empty words and spaces, there is none, and the session waits
 *      for the operator (S-2138). `plainSession` runs it in the backlog root.
 *
 * The capacity reads come after the checks that need no network.
 * @param {{ config: Configuration, backlogDir: string, bl?: (line: string) => Promise<string> }} ctx
 * @param {{ prompt: string, text: string[], agent: string|null, tty?: string }} args  `tty` is the
 *   terminal the session needs (`hasTerminal`) and runs on, a test seam
 * @throws {Error} one line: the profile's faults, no terminal, no prompt file, no profile with
 *   capacity, or `<profile>: <error>` when the session ends with an error
 */
export async function agentSession(ctx, { prompt, text, agent, tty }) {
  const { config } = ctx;
  if (agent != null) {
    const faults = profileFaults(config, agent);
    if (faults.length > 0) throw new Error(faults.join('; '));
  }
  if (!hasTerminal(tty)) throw new Error('bl session needs a terminal');
  const fault = promptFault(config, prompt);
  if (fault !== null) throw new Error(fault);
  let profile = agent;
  if (profile == null) {
    const { name, passed } = await firstWithCapacity(ctx, Object.keys(profilesOf(config)));
    if (name === null) {
      const reasons = passed.map(({ name: other, reason }) => `${other}: ${reason}`).join('; ');
      throw new Error(`no profile of config/agents.yaml has capacity${reasons === '' ? '' : `: ${reasons}`}`);
    }
    profile = name;
  }
  /** @type {import('../steps/index.js').StepContext} A step context with no item (F-157 D3). */
  const step = /** @type {any} */ ({
    id: null,
    type: null,
    box: null,
    record: {},
    repos: [],
    snapshot: [],
    config,
    backlogDir: ctx.backlogDir,
    bl: ctx.bl,
    // A session with no item keeps no session id.
    session: async () => {},
  });
  const entry = /** @type {import('../adapters/index.js').Profile} */ (profileOf(config, profile));
  const system = await renderPrompt(step, { prompt }, {}, { paths: null, profile: entry });
  const words = text.join(' ');
  const ended = await plainSession(step, {
    profile,
    system,
    // Words that are only spaces or empty are no words: the session waits.
    prompt: words.trim() === '' ? null : `${FIRST_WORDS}${words}`,
    tty,
  });
  if (ended.error !== null) throw new Error(`${profile}: ${ended.error}`);
}
