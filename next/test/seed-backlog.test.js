/**
 * The seed backlog: the real `next/bin/bl-init roost`
 * copies the pattern into a temp directory, which becomes a git repo with one commit, and the
 * real `next/bin/bl-validate` and `next/bin/bl-next` run there with a fake `claude` and `codex` on
 * the `PATH`.
 *
 * This file sits outside the pattern, so `bl-init` never copies it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { mergeFile } from '../commands/reseed.js';
import { backlogPath } from '../commands/seed-files.js';
import { EFFORT_LEVELS } from '../steps/agent.js';
import { pluginCommand } from '../steps/plugin.js';
import { commitFile, git } from './helpers/git.js';
import { beforeRetired, seedBacklog, seedCopy } from './helpers/seed-backlog.js';

test('bl-validate finds nothing on a fresh seed backlog, over its flow set with the real steps', async () => {
  const { run, copied, backlogDir } = await seedBacklog('roost');
  // One record per file that the pattern's seed.yaml lists, in sorted order, each copy holds the
  // pattern's text, and seed.yaml itself is not copied.
  const pattern = fileURLToPath(new URL('../seed/roost/', import.meta.url));
  const { files } = parseYaml(readFileSync(join(pattern, 'seed.yaml'), 'utf8'));
  assert.deepEqual(copied, files.map(backlogPath).sort());
  assert.equal(existsSync(join(backlogDir, 'seed.yaml')), false);
  for (const path of files)
    assert.equal(
      readFileSync(join(backlogDir, backlogPath(path)), 'utf8'),
      readFileSync(join(pattern, path), 'utf8'),
      path,
    );
  const { status, stdout, stderr } = await run('bl-validate');
  assert.equal(stdout, '');
  assert.equal(stderr, '');
  assert.equal(status, 0);
});

test('bl-validate finds nothing on a fresh utop backlog, whose prompts hold no conflict marker line', async () => {
  const { run } = await seedBacklog('utop');
  const { status, stdout, stderr } = await run('bl-validate');
  assert.equal(stdout, '');
  assert.equal(stderr, '');
  assert.equal(status, 0);
});

test("a reseed merges a key that a seed adds as the first line of its last group into a shop's file with its own lines after the group, and a key added as the group's last line conflicts", () => {
  const head = 'plugin_registry:\n  stages:\n    repo.change:\n';
  const group = '      change.open: open\n      change.close: close\n';
  const own = '    shop.own: echo the shop\n';
  const old = `${head}${group}`;
  const first = `${head}      change.limit: 9\n${group}`;
  const merged = mergeFile('backlog.yaml', Buffer.from(old), Buffer.from(`${old}${own}`), Buffer.from(first));
  assert.equal(merged.result, 'merged');
  assert.equal(merged.bytes.toString(), `${first}${own}`);
  const last = `${old}      change.limit: 9\n`;
  assert.equal(
    mergeFile('backlog.yaml', Buffer.from(old), Buffer.from(`${old}${own}`), Buffer.from(last)).result,
    'conflict',
  );
});

test("the seed's plugin commands pass bl's check, its effort attribute takes bl's levels, its languages give the same names, and it ignores .bl/", async () => {
  const { backlogDir, yaml } = await seedCopy('roost');
  const { stages } = yaml('backlog.yaml').plugin_registry;
  // bl refuses a command that fills a value where the shell may not pass it as data
  // (`pluginCommand`), so each channel and change command must pass that check.
  // The group's commands are its strings: `change.body_limit` is a number.
  const channels = Object.keys(stages).filter((name) => name.startsWith('notify.'));
  const group = Object.entries(stages['repo.change']).filter(([, value]) => typeof value === 'string');
  const commands = [...channels.map((name) => [name, stages[name]]), ...group];
  assert.ok(commands.length > 0);
  for (const [name, template] of commands)
    assert.doesNotThrow(() => pluginCommand(template, { item_id: 'S-1', message: 'm' }), name);

  const story = yaml('config/items/story.yaml');
  const effort = story.attributes.find((/** @type {any} */ a) => a.name === 'effort');
  assert.deepEqual(effort.schema.enum, EFFORT_LEVELS);

  // Each language file of the seed gives the same names.
  const languages = readdirSync(join(backlogDir, 'config', 'templates'));
  assert.ok(languages.length > 0);
  const [first, ...others] = languages.map((name) => Object.keys(yaml(`config/templates/${name}`)).sort());
  for (const [n, names] of others.entries()) assert.deepEqual(names, first, languages[n + 1]);

  assert.equal(git(backlogDir, 'check-ignore', '.bl/x'), '.bl/x');
});

/**
 * The style names a CEL `style` expression can give: each string literal after `?` or `:`, or
 * the whole expression when it is one literal. "" names no style.
 */
function styleNames(/** @type {string|undefined} */ expr) {
  if (expr === undefined) return [];
  const literals = [...expr.matchAll(/(?:^|[?:])\s*"([^"]*)"/g)].map((m) => m[1]);
  return literals.filter((name) => name !== '');
}

test("bl-next --help on a seed backlog lists each line of the seed's commands.yaml, and every view names styles of each scheme", async () => {
  const { run, yaml, backlogDir } = await seedBacklog('roost');
  const commands = yaml('config/commands.yaml');
  const help = await run('bl-next', ['--help']);
  assert.equal(help.status, 0, help.stderr);
  const listed = [...help.stdout.matchAll(/^ {4}(\S+)/gm)].map((m) => m[1]);
  assert.deepEqual(listed.sort(), Object.keys(commands).sort());

  const views = yaml('config/views.yaml');
  const named = new Set();
  for (const view of Object.values(views))
    for (const expr of [view.style, ...(view.columns ?? []).map((/** @type {any} */ c) => c.style)])
      for (const name of styleNames(expr)) named.add(name);
  assert.ok(named.size > 0);
  const schemes = readdirSync(join(backlogDir, 'config', 'color-schemes'));
  assert.ok(schemes.length > 0);
  for (const scheme of schemes) {
    const styles = yaml(`config/color-schemes/${scheme}`);
    for (const name of named) assert.ok(styles[name], `${scheme} has ${name}`);
  }
});

/**
 * A function that runs `bl-next <argv>` in the seed backlog of `run`, asserts exit 0, and gives
 * stdout.
 * @param {Awaited<ReturnType<typeof seedBacklog>>['run']} run
 */
const blNext =
  (run) =>
  async (/** @type {string[]} */ ...argv) => {
    const { status, stdout, stderr } = await run('bl-next', argv);
    assert.equal(status, 0, `bl-next ${argv.join(' ')}: ${stderr}`);
    return stdout;
  };

/**
 * The records of `bl-next <argv> --json`, one JSON object per line of stdout.
 * @param {(...argv: string[]) => Promise<string>} bl  a function of `blNext`
 * @param {string[]} argv
 * @returns {Promise<Record<string, any>[]>}
 */
const jsonRecords = async (bl, ...argv) =>
  (await bl(...argv, '--json'))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));

/**
 * Creates one task with `bl`, in the given order, for each pair of parents and an owner of
 * `tasks`. The parents are one id or a list of ids. Each task's body is a step after the merge,
 * written to `<home>/task.md`.
 * @param {(...argv: string[]) => Promise<string>} bl
 * @param {string} home
 * @param {Array<[string | string[], string]>} tasks
 */
async function newTasks(bl, home, tasks) {
  const body = join(home, 'task.md');
  writeFileSync(body, '## Why\n\nA step after the merge.\n\n## Task List\n\n- [ ] `true`\n');
  for (const [parents, owner] of tasks) {
    const parentArgs = [parents].flat().flatMap((id) => ['--parent', id]);
    await bl('new', 'task', '--title', 't', ...parentArgs, '--owner', owner, '--body-file', body);
  }
}

test("on a seed backlog, bl-next creates and shows items, and an epic page lists its features with the epic's theme", async () => {
  const { run, home } = await seedCopy('roost');
  const bl = blNext(run);
  /** The record of the item `id`, as `bl-next list --id <id> --json` gives it. */
  const record = async (/** @type {string} */ id) => JSON.parse(await bl('list', '--id', id, '--json'));
  assert.equal(await bl('new', 'story', '--title', 't', '--points', '1'), 'S-1\n');
  assert.equal(await bl('state', 'S-1'), 'S-1: draft, idle\n');
  assert.ok((await bl('view', 'S-1')).includes('S-1'));
  const story = await record('S-1');
  assert.deepEqual([story.item_id, story.status, story.attributes.points], ['S-1', 'draft', 1]);
  assert.deepEqual([story.parents, story.ancestors], [{}, {}]);

  await bl('new', 'theme', '--title', 'One');
  await bl('new', 'epic', '--title', 'Epic', '--parent', 'TH-1');
  await bl('new', 'feature', '--title', 'F one', '--parent', 'E-1');
  await bl('new', 'feature', '--title', 'F two', '--parent', 'E-1');
  const epic = await bl('view', 'E-1');
  for (const id of ['E-1', 'TH-1', 'F-1', 'F-2']) assert.ok(epic.includes(id), id);
  assert.deepEqual((await record('E-1')).ancestors, { theme: 'TH-1' });
  for (const id of ['F-1', 'F-2']) assert.deepEqual((await record(id)).ancestors, { epic: 'E-1', theme: 'TH-1' }, id);
  // A task of a story in F-1: its component is its story's, and its epic and theme come from the chain.
  await bl('new', 'component', '--title', 'C');
  await bl('new', 'story', '--title', 's2', '--points', '1', '--parent', 'C-1', '--parent', 'F-1');
  await newTasks(bl, home, [['S-2', 'bl']]);
  const task = await record('T-1');
  assert.deepEqual(task.parents, { parent: 'S-2' });
  assert.deepEqual(task.ancestors, { story: 'S-2', feature: 'F-1', component: 'C-1', epic: 'E-1', theme: 'TH-1' });

  assert.ok((await bl('list')).includes('T-1'));
  assert.ok((await bl('flow-chart', 'story')).length > 0);
});

test('on a seed backlog, --under a component lists the work units that hold its stories, and --under a work unit lists only what is below it', async () => {
  const { run, home, backlogDir } = await seedBacklog('roost');
  const bl = blNext(run);
  const records = (/** @type {string[]} */ ...argv) => jsonRecords(bl, ...argv);
  /** The ids that `bl-next list --under <id>` gives, in its order. */
  const under = async (/** @type {string} */ id) => (await records('list', '--under', id)).map((r) => r.item_id);

  await bl('new', 'component', '--title', 'c');
  await bl('new', 'feature', '--title', 'f');
  // The batch is a retired type of the seed: the test makes B-1 as a backlog holds one from before.
  await beforeRetired(backlogDir, 'batch', () => bl('new', 'batch', '--title', 'b'));
  // S-1 is in the batch and S-2 in the feature, both of the component. S-3 is of no component, and S-4 is loose.
  await bl('new', 'story', '--title', 's1', '--points', '1', '--parent', 'C-1', '--parent', 'B-1');
  await bl('new', 'story', '--title', 's2', '--points', '2', '--parent', 'C-1', '--parent', 'F-1');
  await bl('new', 'story', '--title', 's3', '--points', '4', '--parent', 'F-1');
  await bl('new', 'story', '--title', 's4', '--points', '8', '--parent', 'C-1');
  // T-1 is a task of S-2, T-2 of the batch and T-3 of the feature.
  await newTasks(bl, home, [
    ['S-2', 'bl'],
    ['B-1', 'bl'],
    ['F-1', 'bl'],
  ]);

  // The component: what is below it, and the batch and the feature that hold a story of it.
  assert.deepEqual(await under('C-1'), ['B-1', 'F-1', 'S-1', 'S-2', 'S-4', 'T-1']);
  // A work unit: what is below it, as before. The component of its stories does not join.
  assert.deepEqual(await under('F-1'), ['S-2', 'S-3', 'T-1', 'T-3']);
  assert.deepEqual(await under('B-1'), ['S-1', 'T-2']);
  assert.deepEqual(await under('S-2'), ['T-1']);
  assert.deepEqual(await under('T-1'), []);
  // progress sums stories only, so the work units that join change no sum.
  const [{ by_status: ofComponent }] = await records('progress', '--under', 'C-1');
  assert.equal(ofComponent.draft, 11);
  const [{ by_status: ofFeature }] = await records('progress', '--under', 'F-1');
  assert.equal(ofFeature.draft, 6);
  // The --under help names the work units that join.
  assert.match((await bl('list', '--help')).replace(/\s+/g, ' '), / --under\b.*\bwork type\b/);
});

test('on a seed backlog, bl-next tree <id> prints what blocks a work unit through the seed view, and an epic gives the trees of its open work units', async () => {
  const { run } = await seedCopy('roost');
  const bl = blNext(run);
  await bl('new', 'epic', '--title', 'e');
  for (const title of ['f1', 'f2']) await bl('new', 'feature', '--title', title, '--parent', 'E-1');
  await bl('new', 'story', '--title', 's1', '--points', '1', '--parent', 'F-1');
  await bl('new', 'story', '--title', 's2', '--points', '1');
  await bl('new', 'story', '--title', 's3', '--points', '1', '--parent', 'E-1');
  await bl('depend', 'S-1', 'in_progress', 'S-2', 'status == "done"');
  await bl('force', 'F-2', '/status', 'done');

  // The row of the loose S-2 under a row of F-1, its reason with both stories, then F-1's second row.
  const [, top, under, second] = (await bl('tree', 'F-1')).split('\n');
  assert.match(top, /^F-1 /);
  assert.match(under, /^ {2}S-2 .*\bS-1\b.*\bS-2\b/);
  assert.match(second, /^F-1 /);
  /** The ids of the rows of X, at depth 0, of `bl-next tree <argv> --json`. */
  const starts = async (/** @type {string[]} */ ...argv) =>
    (await jsonRecords(bl, 'tree', ...argv)).filter((record) => record.depth === 0).map((record) => record.item_id);
  assert.deepEqual(await starts('E-1'), ['F-1', 'F-1', 'S-3', 'S-3']);
  assert.deepEqual(await starts('E-1', '--all'), ['F-1', 'F-1', 'F-2', 'F-2', 'S-3', 'S-3']);
  assert.deepEqual(await starts('E-1', '--sort', 'id_number * -1'), ['S-3', 'S-3', 'F-1', 'F-1']);
  // `--id` keeps the story-level forest.
  const forest = (await bl('tree', '--id', 'S-1')).split('\n');
  assert.match(forest[1], /^S-1 /);
  assert.match(forest[2], /^ {2}S-2 /);
});

test('on a seed backlog, each item of the hierarchy holds one parent, and its epic and theme come from the chain', async () => {
  const { run, home, backlogDir } = await seedCopy('roost');
  const bl = blNext(run);
  /** The ids that `bl-next list --under <id>` gives, in its order. */
  const under = async (/** @type {string} */ id) =>
    (await jsonRecords(bl, 'list', '--under', id)).map((record) => record.item_id);
  /** The slot that `bl-next <attach|detach> <child> <parent>` names. */
  const slotOf = async (/** @type {string[]} */ ...argv) => JSON.parse(await bl(...argv, '--json')).slot;

  await bl('new', 'theme', '--title', 'th');
  await bl('new', 'epic', '--title', 'e');
  await bl('new', 'component', '--title', 'c');
  await bl('new', 'story', '--title', 's1', '--points', '1', '--parent', 'C-1');

  // A loose story joins an epic, stays of its component, and stays its own work unit.
  assert.equal(await slotOf('attach', 'S-1', 'E-1'), 'parent');
  assert.deepEqual(await under('E-1'), ['S-1']);
  const loose = JSON.parse(await bl('list', '--id', 'S-1', '--json'));
  assert.equal(loose.unit, 'S-1');
  assert.deepEqual(loose.ancestors, { component: 'C-1', epic: 'E-1' });
  // An epic is no child of a story, and a story in an epic takes no second parent.
  const reversed = await run('bl-next', ['attach', 'E-1', 'S-1']);
  assert.notEqual(reversed.status, 0);
  for (const fact of ['epic', 'story']) assert.ok(reversed.stderr.includes(fact), reversed.stderr);
  const second = await run('bl-next', ['attach', 'S-1', 'TH-1']);
  assert.notEqual(second.status, 0);
  for (const fact of ['S-1', 'parent', 'E-1', 'bl detach']) assert.ok(second.stderr.includes(fact), second.stderr);

  // Out of the epic, the story joins the theme.
  assert.equal(await slotOf('detach', 'S-1', 'E-1'), 'parent');
  assert.equal(await slotOf('attach', 'S-1', 'TH-1'), 'parent');

  // The epic joins the theme, and a feature and a batch join the epic.
  assert.equal(await slotOf('attach', 'E-1', 'TH-1'), 'parent');
  await bl('new', 'feature', '--title', 'f', '--parent', 'E-1');
  // The batch is a retired type of the seed: the test makes B-1 as a backlog holds one from before.
  await beforeRetired(backlogDir, 'batch', () => bl('new', 'batch', '--title', 'b'));
  assert.equal(await slotOf('attach', 'B-1', 'E-1'), 'parent');
  assert.deepEqual(await under('E-1'), ['B-1', 'F-1']);

  // A story in each work unit, a task of the feature's story, and a task with a component and an epic.
  await bl('new', 'story', '--title', 's2', '--points', '1', '--parent', 'C-1', '--parent', 'F-1');
  await bl('new', 'story', '--title', 's3', '--points', '1', '--parent', 'B-1');
  await newTasks(bl, home, [
    ['S-2', 'bl'],
    [['C-1', 'E-1'], 'bl'],
  ]);
  // --under the theme lists every item of the chain below it.
  assert.deepEqual((await under('TH-1')).sort(), ['B-1', 'E-1', 'F-1', 'S-1', 'S-2', 'S-3', 'T-1', 'T-2']);

  const validate = await run('bl-validate');
  assert.deepEqual([validate.stdout, validate.stderr, validate.status], ['', '', 0]);
});

/** Each ```vega-lite block of a Markdown text, parsed as JSON. */
const vegaLiteBlocks = (/** @type {string} */ text) =>
  [...text.matchAll(/^```vega-lite\n([^]*?)\n```$/gm)].map((m) => JSON.parse(m[1]));

test('on a seed backlog, bl-next report writes each section, with a Vega-Lite chart per chart line', async () => {
  const { run, yaml, backlogDir } = await seedBacklog('roost');
  const bl = blNext(run);
  for (const points of ['1', '2', '3', '5']) await bl('new', 'story', '--title', `s${points}`, '--points', points);
  await bl('new', 'feature', '--title', 'f');
  await bl('force', 'S-2', '/status', 'in_progress');
  await bl('force', 'S-3', '/status', 'in_progress');
  await bl('force', 'S-3', '/status', 'done');
  await bl('force', 'S-4', '/status', 'superseded');

  const path = join(backlogDir, 'reports', 'index.md');
  assert.equal(await bl('report'), `${path}\n`);
  const page = readFileSync(path, 'utf8');
  const views = yaml('config/views.yaml');
  /** The chart of a view: its Vega-Lite spec with no records. */
  const specOf = (/** @type {string} */ name) =>
    vegaLiteBlocks(views[name].records_template.replace('{{{records_json}}}', '[]'))[0];

  // One chart per chart line, each whole JSON with the line's records as its data. A chart is
  // found by the title that its view gives it.
  const charts = vegaLiteBlocks(page);
  /** The records of the chart that the view `name` draws on the page. */
  const data = (/** @type {string} */ name) => {
    const chart = charts.find((c) => c.title === specOf(name).title);
    assert.ok(chart, `a chart of ${name}`);
    return chart.data.values;
  };
  assert.deepEqual(data('burnup-chart'), data('cfd'));
  assert.deepEqual(data('burnup-chart').at(-1).by_status, { draft: 1, in_progress: 2, done: 3, superseded: 5 });
  assert.deepEqual(
    data('throughput').map((/** @type {any} */ r) => r.item_id),
    ['S-3'],
  );
  assert.deepEqual(data('cycle-time'), data('throughput'));
  assert.ok(data('throughput')[0].started && data('throughput')[0].closed);
  assert.deepEqual(
    data('age').map((/** @type {any} */ r) => r.item_id),
    ['S-1', 'S-2'],
  );

  // The tables: the points per status as of now, and each feature's tokens. A table is found by
  // the headers that its view gives it, and each cell is read by its column.
  /** The rows of the table of the view `name`, each as its column's field → the cell's text. */
  const rows = (/** @type {string} */ name) => {
    const columns = views[name].columns;
    const lines = page.split('\n');
    const start = lines.indexOf(`| ${columns.map((/** @type {any} */ c) => c.header).join(' | ')} |`);
    assert.ok(start >= 0, `a table of ${name}`);
    const end = lines.findIndex((line, n) => n > start && !line.startsWith('|'));
    return lines.slice(start + 2, end).map((line) => {
      const cells = line.slice(2, -2).split(' | ');
      return Object.fromEntries(columns.map((/** @type {any} */ c, n) => [c.field, cells[n]]));
    });
  };
  /** The field of the view `name`'s column with the header `header`. */
  const fieldOf = (/** @type {string} */ name, /** @type {string} */ header) =>
    views[name].columns.find((/** @type {any} */ c) => c.header === header).field;
  const now = rows('progress').at(-1);
  assert.deepEqual(
    ['draft', 'refined', 'in_progress'].map((status) => now[fieldOf('progress', status)]),
    ['1', '0', '2'],
  );
  assert.deepEqual(
    rows('cost').map((r) => [r.item_id, r.status, r.title]),
    [['F-1', 'draft', 'f']],
  );

  // burnup-chart, cfd and progress name each story status of the item definition, and no other.
  const story = yaml('config/items/story.yaml');
  const statuses = [...story.statuses.open, ...story.statuses.closed].sort();
  for (const name of ['burnup-chart', 'cfd']) {
    const spec = specOf(name);
    const folded = spec.transform[0].fold.map((/** @type {string} */ f) => f.replace(/^by_status\./, ''));
    assert.deepEqual(folded.sort(), statuses, name);
  }
  const columns = views.progress.columns.slice(1).map((/** @type {any} */ c) => c.header);
  assert.deepEqual([...columns].sort(), statuses);
});

test('on a seed backlog, bl-next inbox lists gated items and the bl-owned tasks of a merged unit that no process runs, each with its next command', async () => {
  const { run, backlogDir, home } = await seedBacklog('roost');
  const bl = blNext(run);
  for (const title of ['s1', 's2', 's3']) await bl('new', 'story', '--title', title, '--points', '1');
  // Each task's unit and owner, T-1 to T-6.
  await newTasks(bl, home, [
    ['S-1', 'bl'],
    ['S-1', 'bl'],
    ['S-2', 'bl'],
    ['S-1', 'operator'],
    ['S-1', 'bl'],
    ['S-1', 'bl'],
  ]);

  /** Merge `fields` into the item's committed `state.json`, in a commit of its own. */
  const setState = (/** @type {string} */ id, /** @type {Record<string, unknown>} */ fields) => {
    const dir = id.startsWith('S-') ? 'stories' : 'tasks';
    const [name] = readdirSync(join(backlogDir, dir)).filter((n) => n.startsWith(`${id.replace('-', '')}-`));
    const path = join(dir, name, 'state.json');
    const state = JSON.parse(readFileSync(join(backlogDir, path), 'utf8'));
    commitFile(backlogDir, path, `${JSON.stringify({ ...state, ...fields }, null, 2)}\n`, `state of ${id}`);
  };
  const gated = { status: 'merged', run: 'gated: done', held: { box: 'deferred_closed', outcome: 'success' } };
  setState('S-1', gated);
  setState('S-2', { status: 'in_progress' });
  setState('S-3', gated);
  setState('T-2', { status: 'done' });
  setState('T-5', { run: 'active: run_task', host: hostname() });
  // A process on another host runs T-6, so its read run state stays `active: run_task`.
  setState('T-6', { run: 'active: run_task', host: 'another-host' });

  const rows = (await bl('inbox'))
    .trim()
    .split('\n')
    .slice(1)
    .map((line) => line.trim());
  /** The ID and the Next column of each row: the row's one `bl <command> <id>`. */
  const next = Object.fromEntries(rows.map((row) => [row.split(' ')[0], row.match(/\bbl \w+ [A-Z]+-\d+/)?.[0]]));
  assert.deepEqual(Object.keys(next).sort(), ['S-1', 'S-3', 'T-1', 'T-4', 'T-5']);
  for (const [id, command] of Object.entries(next)) assert.ok(command?.endsWith(` ${id}`), `${id}: ${command}`);
  // The gate of S-1 fails on its open tasks.
  assert.match(await bl('state', 'S-1'), /\(T-1, T-4, T-5, T-6\)/);
});
