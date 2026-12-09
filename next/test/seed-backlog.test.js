/**
 * The seed backlog (F-193, Design, "The seed backlog test"): the real `next/bin/bl-init roost`
 * copies the pattern into a temp directory, which becomes a git repo with one commit, and the
 * real `next/bin/bl-validate` and `next/bin/bl-next` run there with a fake `claude` and `codex` on
 * the `PATH`. Each story of F-193 adds its checks to this file.
 *
 * This file sits outside the pattern, so `bl-init` never copies it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { buildFlowSet, shopSteps, STEPS } from '../engine/flow-set.js';
import { EFFORT_LEVELS } from '../steps/agent.js';
import { pluginCommand } from '../steps/plugin.js';
import { load } from './helpers/config-fixture.js';
import { fakeAgentPath } from './helpers/fake-agent.js';
import { git, initRepo } from './helpers/git.js';
import { spawnToFiles } from './helpers/spawn-files.js';
import { mkTempDir } from './helpers/tempdir.js';
import { blNextEnv } from './helpers/utop-backlog.js';

/** A program of `next/bin/`. */
const bin = (/** @type {string} */ name) => fileURLToPath(new URL(`../bin/${name}`, import.meta.url));

/**
 * A fresh seed backlog: `bl-init roost` into `<home>/backlog`, then `git init` and one commit.
 * `run(prog, argv)` runs a program of `next/bin/` in the backlog, with `blNextEnv` and a fake
 * `claude` and `codex` first on the `PATH`.
 */
async function seedBacklog() {
  const home = mkTempDir('bl-seed-backlog-');
  const backlogDir = join(home, 'backlog');
  mkdirSync(backlogDir);
  initRepo(backlogDir);
  const env = blNextEnv(home, { PATH: fakeAgentPath('claude', 'codex'), GIT_CEILING_DIRECTORIES: home });
  const run = (/** @type {string} */ prog, /** @type {string[]} */ argv = []) =>
    spawnToFiles(process.execPath, [bin(prog), ...argv], { cwd: backlogDir, env }).closed;
  const init = await run('bl-init', ['roost', backlogDir]);
  assert.equal(init.status, 0, init.stderr);
  git(backlogDir, 'add', '.');
  git(backlogDir, 'commit', '-q', '-m', 'bl-init roost');
  /** The text of a file of the backlog, parsed as YAML. */
  const yaml = (/** @type {string} */ path) => parseYaml(readFileSync(join(backlogDir, path), 'utf8'));
  return {
    home,
    backlogDir,
    run,
    yaml,
    copied: init.stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).path),
  };
}

test('bl-validate finds nothing on a fresh seed backlog, over its flow set with the real steps', async () => {
  const { run, copied, backlogDir } = await seedBacklog();
  // One record per file that the pattern's seed.yaml lists, in sorted order, each copy holds the
  // pattern's text, and seed.yaml itself is not copied (F-194, Decision A1).
  const pattern = fileURLToPath(new URL('../seed/roost/', import.meta.url));
  const { files } = parseYaml(readFileSync(join(pattern, 'seed.yaml'), 'utf8'));
  assert.deepEqual(copied, [...files].sort());
  assert.equal(existsSync(join(backlogDir, 'seed.yaml')), false);
  for (const path of files)
    assert.equal(readFileSync(join(backlogDir, path), 'utf8'), readFileSync(join(pattern, path), 'utf8'), path);
  const { status, stdout, stderr } = await run('bl-validate');
  assert.equal(stdout, '');
  assert.equal(stderr, '');
  assert.equal(status, 0);
});

test("the seed's flow set names no replay agent, and its profiles and permissions are D-498's and Decision A2's", async () => {
  const { home, backlogDir, yaml } = await seedBacklog();
  const config = load({ home, backlogDir, operatorDir: join(home, '.config', 'bl') });
  const flowSet = buildFlowSet(config, { ...STEPS, ...shopSteps(config) }, backlogDir);
  const named = new Set();
  for (const flow of Object.values(flowSet.flows))
    for (const node of Object.values(flow.nodes)) for (const name of node.with?.agents ?? []) named.add(name);
  assert.deepEqual([...named].sort(), ['claude', 'codex']);

  // F-154 Decision A2: refine and every review and verify pass run at effort high; implement and
  // fix at the item's effort.
  const steps = yaml('config/flows/defined-steps.yaml').defined_steps;
  const effort = (/** @type {string} */ name) => steps[name].with.effort;
  for (const side of ['self', 'peer'])
    for (const pass of ['correctness', 'failure_paths', 'verify']) assert.equal(effort(`${side}_${pass}`), 'high');
  for (const name of ['refine', 'resolution_correctness', 'resolution_verify']) assert.equal(effort(name), 'high');
  for (const name of ['implement', 'fix']) assert.equal(effort(name), undefined, name);

  const agents = yaml('config/agents.yaml');
  assert.deepEqual(agents, { claude: { adapter: 'claude' }, codex: { adapter: 'codex' }, local: { adapter: 'local' } });
  const { allow, deny } = yaml('config/permissions.yaml');
  assert.deepEqual(Object.keys(deny).sort(), ['bl close:*', 'bl force:*', 'gh pr merge:*', 'git push:*']);
  for (const pattern of ['fs:read', 'fs:edit', 'git:*', 'bl:*']) assert.equal(allow[pattern], true, pattern);
});

test("the seed's backlog.yaml, item definitions and files for people hold what F-193's Design gives them", async () => {
  const { backlogDir, yaml } = await seedBacklog();
  const backlog = yaml('backlog.yaml');
  assert.equal(backlog.time_zone, 'UTC');
  const { stages } = backlog.plugin_registry;
  assert.deepEqual([stages['bl.format'], stages['bl.lint']], ['none', 'none']);
  assert.deepEqual(Object.keys(stages['bl.notify']).sort(), ['desktop', 'terminal']);
  assert.match(stages['bl.change']['change.find'], / --state open /);
  // bl refuses a command that fills a value where the shell may not pass it as data
  // (`pluginCommand`), so each channel and change command must pass that check.
  for (const stage of ['bl.notify', 'bl.change'])
    for (const [name, template] of Object.entries(stages[stage]))
      assert.doesNotThrow(() => pluginCommand(template, { item_id: 'S-1', message: 'm' }), `${stage} ${name}`);

  const item = (/** @type {string} */ type) => yaml(`config/items/${type}.yaml`);
  const slots = (/** @type {string} */ type) => (item(type).parents ?? []).map((/** @type {any} */ p) => p.name);
  const story = item('story');
  const attribute = (/** @type {string} */ name) => story.attributes.find((/** @type {any} */ a) => a.name === name);
  assert.deepEqual(slots('story'), ['component', 'unit']);
  assert.equal(attribute('repos').schema.maxItems, 1);
  assert.deepEqual(attribute('effort').schema.enum, EFFORT_LEVELS);
  assert.deepEqual(slots('feature'), ['epic', 'theme']);
  for (const type of ['epic', 'theme', 'component']) {
    assert.deepEqual(item(type).statuses, { open: ['open'], closed: ['closed'] }, type);
    assert.deepEqual(slots(type), [], `${type} has no parent slot, so the epic has no theme slot`);
  }

  // Each language file gives the same names: the alert kinds and the fixture's notify templates.
  const fixture = Object.keys(parseYaml(readFileSync(new URL('fixtures/templates/en.yaml', import.meta.url), 'utf8')));
  for (const language of ['en', 'de'])
    assert.deepEqual(Object.keys(yaml(`config/templates/${language}.yaml`)).sort(), fixture.sort(), language);

  assert.deepEqual(Object.keys(yaml('config/alerts.yaml')).sort(), [
    'ended',
    'ended.crash',
    'gated',
    'gated.expected',
    'notify',
  ]);
  assert.match(readFileSync(join(backlogDir, 'TENETS.md'), 'utf8'), /repo's tenets take precedence over the shop's/);
  assert.equal(git(backlogDir, 'check-ignore', '.bl/x'), '.bl/x');
});

/** The commands of `commands.md`, "Command-line tools" (D-421 to D-460), and the report's lines. */
const COMMANDS = Object.freeze([
  ...['refine', 'approve', 'run', 'implement', 'review', 'fix', 'merge', 'close', 'supersede', 'start', 'deliver'],
  ...['list', 'state', 'view', 'which', 'change', 'tree', 'inbox', 'findings', 'next', 'flow', 'flow-chart'],
  ...['burnup', 'history', 'timing', 'report', 'new', 'edit', 'item', 'attach', 'detach', 'depend', 'rank'],
  ...['defer', 'force', 'sync', 'format', 'lint', 'resume', 'outcome', 'sign', 'watch', 'stop', 'capacity'],
  ...['session', 'agent', 'retro', 'allow', 'gc', 'top'],
  // The report page's lines (F-193, Design, "The report page").
  ...['burnup-chart', 'cfd', 'throughput', 'cycle-time', 'age', 'progress', 'cost'],
]);

/**
 * The style names a CEL `style` expression can give: each string literal after `?` or `:`, or
 * the whole expression when it is one literal. "" names no style.
 */
function styleNames(/** @type {string|undefined} */ expr) {
  if (expr === undefined) return [];
  const literals = [...expr.matchAll(/(?:^|[?:])\s*"([^"]*)"/g)].map((m) => m[1]);
  return literals.filter((name) => name !== '');
}

test("the seed's commands.yaml has every command of commands.md, and every view names styles of both schemes", async () => {
  const { run, yaml } = await seedBacklog();
  const commands = yaml('config/commands.yaml');
  assert.deepEqual(Object.keys(commands).sort(), [...COMMANDS].sort());
  for (const [name, line] of Object.entries(commands)) assert.ok(line.help, `${name} has a help`);
  assert.deepEqual(commands.format, { op: 'backlog_plugin', args: ['bl.format'], help: commands.format.help });
  assert.deepEqual(commands.lint, { op: 'backlog_plugin', args: ['bl.lint'], help: commands.lint.help });

  const help = await run('bl-next', ['--help']);
  assert.equal(help.status, 0, help.stderr);
  const listed = [...help.stdout.matchAll(/^ {4}(\S+)/gm)].map((m) => m[1]);
  assert.deepEqual(listed.sort(), [...COMMANDS].sort());
  assert.ok(!listed.includes('validate'));

  const views = yaml('config/views.yaml');
  for (const name of ['list', 'capacity', 'watch', 'sign', 'timing', 'flow', 'flow-chart', 'report'])
    assert.ok(views[name], `a view for ${name}`);
  assert.ok(views.list.columns.some((/** @type {any} */ c) => c.header === 'Theme'));
  assert.equal(views.report.template, '{{path}}\n');
  assert.match(views['flow-chart'].records_template, /flowchart TD/);
  const named = new Set();
  for (const view of Object.values(views))
    for (const expr of [view.style, ...(view.columns ?? []).map((/** @type {any} */ c) => c.style)])
      for (const name of styleNames(expr)) named.add(name);
  assert.ok(named.has('closed') && named.has('command'), [...named].join(', '));
  for (const scheme of ['catppuccin-mocha', 'catppuccin-latte']) {
    const styles = yaml(`config/color-schemes/${scheme}.yaml`);
    for (const name of named) assert.ok(styles[name], `${scheme} has ${name}`);
  }
});

test('on a seed backlog, bl-next creates and shows items, and an epic page lists its features with their themes', async () => {
  const { run } = await seedBacklog();
  /** Runs `bl-next`, asserts exit 0, and gives stdout. */
  const bl = async (/** @type {string[]} */ ...argv) => {
    const { status, stdout, stderr } = await run('bl-next', argv);
    assert.equal(status, 0, `bl-next ${argv.join(' ')}: ${stderr}`);
    return stdout;
  };
  assert.equal(await bl('new', 'story', '--title', 't', '--points', '1'), 'S-1\n');
  assert.equal(await bl('state', 'S-1'), 'S-1: draft, idle\n');
  const page = await bl('view', 'S-1');
  assert.match(page, /^# t\n/);
  assert.match(page, /\n## Metadata\n\n\| Field \| Value \|\n/);
  assert.match(page, /\n\| ID \| S-1 \|\n/);
  assert.match(page, /\n\| Status \| draft \|\n/);
  assert.match(page, /\n\| points \| 1 \|\n/);
  for (const slot of ['Unit', 'Component', 'Epic', 'Theme'])
    assert.match(page, new RegExp(`\\n\\| ${slot} \\|  \\|\\n`));
  assert.match(page, /\n## Children\n\n\| ID \| Rank \| Status \| Run \| Theme \| Title \|\n\| :-- [^\n]*\|\n*$/);

  for (const title of ['One', 'Two']) await bl('new', 'theme', '--title', title);
  await bl('new', 'epic', '--title', 'Epic');
  await bl('new', 'feature', '--title', 'F one', '--parent', 'E-1', '--parent', 'TH-1');
  await bl('new', 'feature', '--title', 'F two', '--parent', 'E-1', '--parent', 'TH-2');
  const epic = await bl('view', 'E-1');
  assert.match(epic, /\n\| F-1 \| [^\n]* \| TH-1 \| F one \|\n/);
  assert.match(epic, /\n\| F-2 \| [^\n]* \| TH-2 \| F two \|\n/);
  assert.match(epic, /\n\| Theme \|  \|\n/);
  assert.match(await bl('view', 'F-1'), /\n\| Epic \| E-1 \|\n\| Theme \| TH-1 \|\n/);

  assert.match(await bl('list'), /^ID +Rank +Status +Run +Theme +Title\n/);
  assert.match(await bl('flow-chart', 'story'), /^flowchart TD\n/);
});

/** The report page's sections (F-193, Design, "The report page"), in the page's order. */
const REPORT_SECTIONS = Object.freeze([
  '## Summary',
  '## Backlog',
  '## Flow',
  '## Throughput',
  '## Lead and cycle time',
  '### Work item age',
  '## Cost',
]);

/** Each ```vega-lite block of a Markdown text, parsed as JSON. */
const vegaLiteBlocks = (/** @type {string} */ text) =>
  [...text.matchAll(/^```vega-lite\n([^]*?)\n```$/gm)].map((m) => JSON.parse(m[1]));

test('on a seed backlog, bl-next report writes each section, with a Vega-Lite chart per chart line', async () => {
  const { run, yaml, backlogDir } = await seedBacklog();
  const bl = async (/** @type {string[]} */ ...argv) => {
    const { status, stdout, stderr } = await run('bl-next', argv);
    assert.equal(status, 0, `bl-next ${argv.join(' ')}: ${stderr}`);
    return stdout;
  };
  for (const points of ['1', '2', '3', '5']) await bl('new', 'story', '--title', `s${points}`, '--points', points);
  await bl('new', 'feature', '--title', 'f');
  await bl('force', 'S-2', '/status', 'in_progress');
  await bl('force', 'S-3', '/status', 'in_progress');
  await bl('force', 'S-3', '/status', 'done');
  await bl('force', 'S-4', '/status', 'superseded');

  const path = join(backlogDir, 'reports', 'index.md');
  assert.equal(await bl('report'), `${path}\n`);
  const page = readFileSync(path, 'utf8');
  const headings = page.split('\n').filter((line) => line.startsWith('##'));
  assert.deepEqual(headings, REPORT_SECTIONS);

  // One chart per chart line, each whole JSON with the line's records as its data.
  const charts = vegaLiteBlocks(page);
  assert.deepEqual(
    charts.map((chart) => chart.title),
    ['Burn-up', 'Cumulative flow', 'Throughput', 'Lead and cycle time', 'Work item age'],
  );
  const byTitle = Object.fromEntries(charts.map((chart) => [chart.title, chart.data.values]));
  assert.deepEqual(byTitle['Burn-up'], byTitle['Cumulative flow']);
  assert.deepEqual(byTitle['Burn-up'].at(-1).by_status, { draft: 1, in_progress: 2, done: 3, superseded: 5 });
  assert.deepEqual(
    byTitle.Throughput.map((/** @type {any} */ r) => r.item_id),
    ['S-3'],
  );
  assert.deepEqual(byTitle['Lead and cycle time'], byTitle.Throughput);
  assert.ok(byTitle.Throughput[0].started && byTitle.Throughput[0].closed);
  assert.deepEqual(
    byTitle['Work item age'].map((/** @type {any} */ r) => r.item_id),
    ['S-1', 'S-2'],
  );

  // The tables: the points per status as of now, and each feature's tokens.
  assert.match(
    page,
    /\n\| Date \| draft \| refined \| in_progress \|[^\n]*\n\| :-- \| --: [^\n]*\n\| \d{4}-\d{2}-\d{2} \| 1 \| 0 \| 2 \|/,
  );
  assert.match(
    page,
    /\n\| ID \| Status \| Input \| Output \| Cache creation \| Cache read \| Title \|\n[^\n]*\n\| F-1 \| draft \| 0 \| 0 \| 0 \| 0 \| f \|\n/,
  );

  // burnup-chart, cfd and progress name each story status of the item definition, and no other.
  const story = yaml('config/items/story.yaml');
  const statuses = [...story.statuses.open, ...story.statuses.closed].sort();
  const views = yaml('config/views.yaml');
  for (const name of ['burnup-chart', 'cfd']) {
    const [spec] = vegaLiteBlocks(views[name].records_template.replace('{{{records_json}}}', '[]'));
    const folded = spec.transform[0].fold.map((/** @type {string} */ f) => f.replace(/^by_status\./, ''));
    assert.deepEqual(folded.sort(), statuses, name);
  }
  const columns = views.progress.columns.slice(1).map((/** @type {any} */ c) => c.header);
  assert.deepEqual([...columns].sort(), statuses);
});
