/**
 * session.js — `bl session <prompt> [text…] [--agent <profile>]`: an
 * interactive agent session with a prompt of `config/prompts/`, no item and no
 * outcome schema (F-157 D3, Decision A3; commands.md, the `session` and
 * `agent` lines). `bl agent` is a `commands.yaml` line that gives it
 * `agent.md`.
 *
 * The words after the prompt, also those after `--agent`, are `text`
 * (`rest`), the session's first message. The rendered prompt is system prompt
 * text, so with no words the session waits for the operator (S-2138). Without
 * `--agent`, the session takes the first profile of `config/agents.yaml` with
 * capacity. The op gives no records; a session that ends with an error fails
 * it (`agentSession`).
 */

import { agentSession } from '../../engine/agent-commands.js';

/** @type {import('./index.js').Op} */
export const session = {
  args: {
    prompt: { help: 'a prompt file of config/prompts/' },
    text: { nargs: '*', help: 'the first message; without it, the session waits for you' },
    '--agent': { metavar: 'profile', help: 'the agent profile; the first with capacity by default' },
  },
  rest: 'text',
  // The op gives no records.
  schema: { not: {} },
  run: async ({ prompt, text, agent }, ctx) => {
    await agentSession(ctx, {
      prompt: /** @type {string} */ (prompt),
      text: /** @type {string[]} */ (text),
      agent: /** @type {string|null} */ (agent),
      tty: ctx.tty,
    });
    return [];
  },
};
