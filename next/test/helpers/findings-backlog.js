// A committed backlog for the tests of `bl findings` and `bl defer` (F-142 D3): feature F-1 with a
// Deferred section and the findings `FINDINGS` in its findings.json, story S-1 in F-1, loose story
// S-2, and the `findings` and `defer` lines of `commands.yaml`.
import { itemStatusLines } from './config-fixture.js';
import { createItems, engineBacklog, setGraph } from './engine-backlog.js';
import { storeWrite } from '../../store/write.js';

/** The `commands.yaml` of the backlog: the section of `bl defer` is Deferred (F-142 Decision A5). */
export const COMMANDS = [
  'findings: { op: findings, help: list the findings of a work unit }',
  'defer: { op: defer, args: [--section, Deferred], help: move a finding to the Deferred section }',
  '',
].join('\n');

/** F-1's findings, in file order: two open, one fixed. */
export const FINDINGS = Object.freeze([
  {
    id: 'R1-1',
    round: 1,
    category: 'Must fix',
    text: 'the date uses the server time zone',
    file: 'footer.js',
    state: 'open',
  },
  { id: 'R1-2', round: 1, category: 'Nit', text: 'name the constant', file: '', state: 'fixed' },
  { id: 'R2-1', round: 2, category: 'Should fix', text: 'test the empty list', file: '', state: 'open' },
]);

/**
 * The backlog and its context, with F-1, S-1 (in F-1) and S-2 (in no unit).
 * @returns {Promise<{ backlogDir: string, config: any, flowSet: any }>}
 */
export async function findingsBacklog() {
  const ctx = engineBacklog({}, 'repos: {}\n', undefined, {
    'config/items/feature.yaml': `dir: features\n${itemStatusLines('feature')}sections:\n  - { name: Deferred, initial: None. }\n`,
    'config/commands.yaml': COMMANDS,
  });
  const idle = { status: 'draft', run: 'idle' };
  await createItems(ctx, [
    { type: 'feature', state: idle },
    { type: 'story', state: idle },
    { type: 'story', state: idle },
  ]);
  await setGraph(ctx, 'containment', { 'S-1': { unit: 'F-1' } });
  await storeWrite(ctx, { message: 'chore: findings' }, (w) => w.findings('F-1', () => [...FINDINGS]));
  return ctx;
}
