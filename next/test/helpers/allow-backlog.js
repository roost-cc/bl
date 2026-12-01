// A backlog for tests of `bl allow` (F-157 D4): profiles of the claude and codex adapters, a
// `config/permissions.yaml` that allows `git:*` and denies `rm:*`, and a denial log with `lines`.
import { mkdirSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { DENIALS_FILE } from '../../steps/permissions.js';
import { engineBacklog } from './engine-backlog.js';

/**
 * One line of the denial log, as `runSession` writes it, of the profile `profile`.
 * @param {string} profile
 * @param {string} tool
 * @param {Record<string, unknown>} input
 */
export const denialLine = (profile, tool, input) =>
  JSON.stringify({ at: '2026-11-30T00:00:00Z', item: 'S-1', box: 'implement', profile, session: 'id-1', tool, input });

/**
 * The backlog, with `lines` written to its denial log; with `lines` `null`, it has no log.
 * @param {string[]|null} lines
 * @returns {{ backlogDir: string, config: any, flowSet: any, log: string }}
 */
export function allowBacklog(lines) {
  const ctx = engineBacklog({}, undefined, undefined, {
    'config/agents.yaml': 'sonnet: { adapter: claude }\ngpt: { adapter: codex, model: gpt-5 }\n',
    'config/permissions.yaml': "allow: { 'git:*': true }\ndeny: { 'rm:*': true }\n",
    'config/commands.yaml': 'allow: { op: allow, help: add the patterns of the denial log }\n',
  });
  const log = join(ctx.backlogDir, DENIALS_FILE);
  if (lines !== null) {
    mkdirSync(dirname(log), { recursive: true });
    writeFileSync(log, lines.map((line) => `${line}\n`).join(''));
  }
  return { ...ctx, log };
}
