/**
 * session-backlog.js — a backlog for the tests of `bl session` (F-157 D3): a fake `claude` on the
 * `PATH` of the profile `talk`, the prompt `agent.md`, and a file that stands for the terminal.
 */

import { writeFileSync } from 'fs';
import { delimiter, join } from 'path';
import { engineBacklog } from './engine-backlog.js';
import { fakeAgent } from './fake-agent.js';
import { mkTempDir } from './tempdir.js';

/** The fixture's `agent.md`: a `session` key in the view would show its paths. */
export const AGENT_PROMPT = 'You help with the backlog{{#session}} in {{session.result_path}}{{/session}}.\n';

/**
 * A backlog whose `config/agents.yaml` holds the lines `before`, then, unless `talk` is false,
 * `talk`, a `claude` profile with a fake `claude` that exits `exit`; and a readable file `tty` that
 * stands for the terminal (`hasTerminal`, `AgentRun.tty`). The profile's `CLAUDE_CONFIG_DIR` is
 * empty, so its capacity read finds no credentials and gives `capacity unknown`, with capacity.
 * `commands` is the text of `config/commands.yaml`.
 * @param {{ before?: string[], exit?: number, talk?: boolean, commands?: string }} [options]
 */
export function sessionBacklog({ before = [], exit = 0, talk = true, commands } = {}) {
  const fake = fakeAgent('claude', { exit });
  const env = {
    PATH: `${fake.dir}${delimiter}${process.env.PATH}`,
    CLAUDE_CONFIG_DIR: mkTempDir('bl-session-claude-'),
  };
  const profiles = talk ? [...before, `talk: { adapter: claude, env: ${JSON.stringify(env)} }`] : before;
  const ctx = engineBacklog({}, undefined, undefined, {
    'config/agents.yaml': [...profiles, ''].join('\n'),
    'config/prompts/agent.md': AGENT_PROMPT,
    ...(commands === undefined ? {} : { 'config/commands.yaml': commands }),
  });
  const tty = join(mkTempDir('bl-session-tty-'), 'tty');
  writeFileSync(tty, '');
  return { ctx: { ...ctx, bl: async (/** @type {string} */ line) => `[${line}]` }, fake, tty };
}
