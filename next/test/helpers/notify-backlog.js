// A committed engine backlog whose notifications reach test channels (F-140 D9, D10): the
// top-level notify.<channel> stages, config/alerts.yaml and config/templates/en.yaml, by default those of the
// pattern utop, and channels that append their {{message}} to a file under .bl/, which git ignores.
import { readFileSync } from 'fs';
import { join } from 'path';
import { engineBacklog } from './engine-backlog.js';
import { utopText } from './utop-pattern.js';

/**
 * An alert routing of the tests' own, as YAML: each gate class, `ended.crash` and the notify topic
 * `escalation` reach the channel `bell` beside `terminal`, and `gated.expected` and a normal end
 * reach no channel. The pattern `utop` routes no reason to two channels, so the tests of routing
 * by reason use this one.
 */
export const BELL_ROUTES = [
  'gated: [terminal]',
  'gated.expected: []',
  'gated.needs_operator_action: [terminal, bell]',
  'gated.should_always_be_true: [terminal, bell]',
  'ended: []',
  'ended.crash: [terminal, bell]',
  'notify: [terminal]',
  'notify.escalation: [terminal, bell]',
  '',
].join('\n');

/** A channel command, as YAML, that appends its `{{message}}` to `.bl/<name>` and then exits `code`. */
export const channel = (/** @type {string} */ name, code = 0) =>
  `"mkdir -p .bl && printf '%s\\\\n' {{message}} >> .bl/${name} && exit ${code}"`;

/**
 * `engineBacklog` with `channels` as the top-level `notify.<channel>` stages, `alerts` as
 * `config/alerts.yaml` and `texts` as `config/templates/en.yaml`; a `texts`
 * of null writes no language file. `files` are more files, as `engineBacklog`
 * takes them (for example an item definition).
 * @param {object} options
 * @param {Record<string, string>} [options.flows]  flow file name → YAML text
 * @param {Record<string, string>} options.channels  channel name → command YAML (`channel`)
 * @param {string} [options.alerts]
 * @param {string|null} [options.texts]
 * @param {Parameters<typeof engineBacklog>[2]} [options.catalogue]
 * @param {Record<string, string>} [options.files]  path under the backlog → text
 */
export function notifyBacklog({
  flows = {},
  channels,
  alerts = utopText('config/alerts.yaml'),
  texts = utopText('config/templates/en.yaml'),
  catalogue,
  files = {},
}) {
  const notify = Object.entries(channels).map(([name, command]) => `    notify.${name}: ${command}`);
  const registry = ['repos: {}', 'plugin_registry:', '  stages:', ...notify, ''].join('\n');
  const all = {
    ...files,
    'config/alerts.yaml': alerts,
    ...(texts === null ? {} : { 'config/templates/en.yaml': texts }),
  };
  return engineBacklog(flows, registry, catalogue, all);
}

/** What the channel `name` wrote, or null when it did not run. */
export const delivered = (/** @type {{ backlogDir: string }} */ ctx, /** @type {string} */ name) => {
  try {
    return readFileSync(join(ctx.backlogDir, '.bl', name), 'utf8');
  } catch {
    return null;
  }
};
