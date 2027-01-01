// The routing and the texts of notifications, on the pattern utop's
// config/alerts.yaml and config/templates/en.yaml, and on a routing of the tests' own
// (`BELL_ROUTES`). The notify step runs with the runner in engine/code-steps.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'yaml';
import { record } from '../store/record.js';
import { fixture, load } from '../test/helpers/config-fixture.js';
import { contextCopies, createItems } from '../test/helpers/engine-backlog.js';
import { BELL_ROUTES, channel, delivered, notifyBacklog } from '../test/helpers/notify-backlog.js';
import { build, UTOP, UTOP_STEPS } from '../test/helpers/flow-fixture.js';
import { utopText } from '../test/helpers/utop-pattern.js';
import { alertFaults, checkNotifications, notify, routeChannels, send, sendAlert, templateText } from './notify.js';

const ALERTS = parse(utopText('config/alerts.yaml'));
const EN = parse(utopText('config/templates/en.yaml'));

test('routeChannels takes <kind>.<reason> before <kind>, and joins the lists of several reasons with no repeats', () => {
  const routes = parse(BELL_ROUTES);
  assert.deepEqual(routeChannels(routes, 'notify', ['escalation']), ['terminal', 'bell']);
  assert.deepEqual(routeChannels(routes, 'notify', ['other']), ['terminal']);
  assert.deepEqual(routeChannels(routes, 'gated', ['expected']), []);
  assert.deepEqual(routeChannels(routes, 'gated', ['needs_operator_action', 'should_always_be_true']), [
    'terminal',
    'bell',
  ]);
  // A reason with no key of its own adds the kind's list; with no reason, the kind's list.
  assert.deepEqual(routeChannels(routes, 'gated', ['expected', 'other']), ['terminal']);
  // An undefined reason, a gate entry with no class, adds the kind's list too.
  assert.deepEqual(routeChannels(routes, 'gated', ['expected', undefined]), ['terminal']);
  assert.deepEqual(routeChannels({ ...routes, 'gated.undefined': ['bell'] }, 'gated', [undefined]), ['terminal']);
  assert.deepEqual(routeChannels(routes, 'ended'), []);
});

/** A configuration with the language `language` and the language files `files`, name → texts. */
const config = (/** @type {string} */ language, /** @type {Record<string, any>} */ files = { 'en.yaml': EN }) =>
  /** @type {any} */ ({
    scope: (/** @type {string|null} */ repo) => (repo === null ? { language } : undefined),
    file: (/** @type {string} */ kind, /** @type {string} */ name) => (kind === 'templates' ? files[name] : undefined),
  });

test('templateText takes <kind>.<reason> before <kind> from the language file', () => {
  const en = config('en');
  assert.equal(templateText(en, 'ended', 'crash'), EN['ended.crash']);
  assert.equal(templateText(en, 'ended', 'normal'), EN.ended);
  assert.equal(templateText(en, 'escalation_waiting'), EN.escalation_waiting);
});

test('templateText throws an error that names a language with no file, and a missing template name', () => {
  assert.throws(() => templateText(config('de'), 'ended'), {
    message: "the language 'de' has no template file templates/de.yaml",
  });
  assert.throws(() => templateText(config('en'), 'no_such_text'), {
    message: "templates/en.yaml has no template named 'no_such_text'",
  });
  assert.throws(() => templateText(config('en'), 'missing', 'why'), {
    message: "templates/en.yaml has no template named 'missing.why' or 'missing'",
  });
});

/**
 * The faults of `alertFaults` on the uTop flow set, with the alerts layers `alerts` (shop first)
 * and the language files `files`, name → texts, as `file: path: rule: message` lines.
 * @param {Record<string, any>[]} alerts
 * @param {Record<string, Record<string, string>>} files
 */
function alertLines(alerts, files) {
  const alertLayers = alerts.map((patch, i) => ({
    file: i === 0 ? 'alerts.yaml' : '~/alerts.yaml',
    pointer: '',
    patch,
  }));
  const configured = /** @type {any} */ ({
    file: (/** @type {string} */ kind, /** @type {string} */ name) =>
      kind === 'alerts' ? Object.assign({}, ...alerts) : files[name],
    layers: (/** @type {string} */ kind, /** @type {string} */ name) =>
      kind === 'alerts' ? alertLayers : [{ file: `templates/${name}`, pointer: '', patch: files[name] }],
    names: () => Object.keys(files),
  });
  return alertFaults(configured, UTOP_SET).map((f) => `${f.file}: ${f.path}: ${f.rule}: ${f.message}`);
}

const UTOP_SET = build(UTOP, UTOP_STEPS);

test('alertFaults gives no fault for the uTop flow set, alerts and language file', () => {
  assert.deepEqual(alertLines([ALERTS], { 'en.yaml': EN }), []);
});

test("alertFaults gives a fault for a gated.<class> key that no gate entry gives, in the shop's or the operator's alerts", () => {
  const shop = { ...ALERTS, 'gated.expectd': [] };
  const operator = { 'gated.needs_operater_action': ['bell'], 'gated.expected': ['bell'] };
  assert.deepEqual(alertLines([shop, operator], { 'en.yaml': EN }), [
    "alerts.yaml: /gated.expectd: alert: no gate entry has the class 'expectd'",
    "~/alerts.yaml: /gated.needs_operater_action: alert: no gate entry has the class 'needs_operater_action'",
  ]);
});

test("alertFaults gives a fault for each alert kind's text and notify box's template that a language file lacks", () => {
  const without = (/** @type {string[]} */ ...names) =>
    Object.fromEntries(Object.entries(EN).filter(([name]) => !names.includes(name)));
  const files = { 'en.yaml': without('gated', 'escalation_waiting'), 'de.yaml': without('ended') };
  assert.deepEqual(alertLines([ALERTS], files).sort(), [
    "templates/de.yaml: /ended: template: templates/de.yaml has no template named 'ended'",
    "templates/en.yaml: /escalation_waiting: template: templates/en.yaml has no template named 'escalation_waiting'",
    "templates/en.yaml: /gated: template: templates/en.yaml has no template named 'gated'",
  ]);
});

/**
 * The step context of one task at the box `review/check`, in a backlog with
 * the channels `terminal` and `bell` (exit `codes`), `alerts` as
 * config/alerts.yaml (by default `BELL_ROUTES`), and `texts` as the English texts
 * (by default uTop's; null for none).
 * @param {string} [alerts]
 * @param {Record<string, number>} [codes]
 * @param {string|null} [texts]
 */
async function alertContext(alerts, codes, texts) {
  const { ctx, id } =
    alerts === undefined && codes === undefined && texts === undefined
      ? await defaultTask()
      : await taskBacklog(alerts, codes, texts);
  return { ...ctx, id, type: 'task', box: 'review/check', record: record(ctx, id) };
}

/**
 * The backlog of `alertContext`, with its task, and the task's id.
 * @param {string} [alerts]
 * @param {Record<string, number>} [codes]
 * @param {string|null} [texts]
 */
async function taskBacklog(alerts = BELL_ROUTES, codes = { terminal: 0, bell: 0 }, texts) {
  const channels = Object.fromEntries(Object.entries(codes).map(([name, code]) => [name, channel(name, code)]));
  const ctx = notifyBacklog({ channels, alerts, texts });
  const [id] = await createItems(ctx, [{ type: 'task', state: { status: 'draft', run: 'idle' } }]);
  return { ctx, id };
}

/** A copy of its own of the default `taskBacklog`, which the file builds once. */
const defaultTask = contextCopies(() => taskBacklog());

test('sendAlert routes a gated alert by every class, and its text gets the first condition, its class and box.name', async () => {
  const ctx = await alertContext();
  const extras = { box: 'review/check', condition: 'attributes.ok', class: 'needs_operator_action' };
  await sendAlert(ctx, 'gated', ['needs_operator_action', 'expected'], extras);
  const text = `${ctx.id} is held before check: attributes.ok [needs_operator_action]\n`;
  assert.equal(delivered(ctx, 'terminal'), text);
  assert.equal(delivered(ctx, 'bell'), text);
});

test('sendAlert cuts a condition longer than 120 characters at 120 with …, and an empty class adds nothing', async () => {
  const ctx = await alertContext();
  const long = `attributes.a == "${'x'.repeat(130)}"`;
  await sendAlert(ctx, 'gated', [], { condition: long, class: '' });
  assert.equal(delivered(ctx, 'terminal'), `${ctx.id} is held: ${long.slice(0, 120)}…\n`);
  assert.equal(delivered(ctx, 'bell'), null);
  const exact = await alertContext();
  await sendAlert(exact, 'gated', [], { condition: long.slice(0, 120), class: '' });
  assert.equal(delivered(exact, 'terminal'), `${exact.id} is held: ${long.slice(0, 120)}\n`);
});

test("sendAlert gives the text the first reason as reason, and an ended.crash text the box's path and error", async () => {
  const ctx = await alertContext('gated: []\nended: [terminal]\nended.crash: [bell]\nnotify: []\n');
  await sendAlert(ctx, 'ended', ['normal'], { box: 'review/check' });
  assert.equal(delivered(ctx, 'terminal'), `${ctx.id}: bl ended (normal)\n`);
  await sendAlert(ctx, 'ended', ['crash'], { box: 'review/check', error: 'review/check: boom' });
  assert.equal(delivered(ctx, 'bell'), `${ctx.id} crashed at review/check: review/check: boom\n`);
});

test('sendAlert with a route of [] runs no channel and reads no text', async (t) => {
  // BELL_ROUTES sends ended.normal to []; with no language file, a read of its text would throw.
  const ctx = await alertContext(undefined, undefined, null);
  const printed = /** @type {string[]} */ ([]);
  t.mock.method(process.stderr, 'write', (/** @type {string} */ text) => printed.push(text));
  await sendAlert(ctx, 'ended', ['normal'], { box: 'review/check' });
  assert.equal(delivered(ctx, 'terminal'), null);
  assert.deepEqual(printed, []);
});

test('sendAlert prints one line that names an alert no channel delivers, after the lines of send', async (t) => {
  // 127 is a crash code of a plugin, which send prints as a line of its own.
  const ctx = await alertContext(undefined, { terminal: 1, bell: 127 });
  const printed = /** @type {string[]} */ ([]);
  t.mock.method(process.stderr, 'write', (/** @type {string} */ text) => printed.push(text));
  await sendAlert(ctx, 'ended', ['crash'], { box: 'review/check', error: 'boom' });
  assert.notEqual(delivered(ctx, 'bell'), null);
  const lines = printed.join('').split('\n').filter(Boolean);
  assert.match(lines[0], /^notify\.bell: .*exited 127/);
  assert.deepEqual(lines.slice(1), [`${ctx.id}: the ended.crash alert reached no channel`]);
});

test('a top-level notify.desktop delivers an alert and a notify box routed to desktop', async () => {
  const routes = 'gated: []\nended: [desktop]\nnotify: []\nnotify.escalation: [desktop]\n';
  const ctx = { ...(await alertContext(routes, { desktop: 0 })), from: 'review/check' };
  await sendAlert(ctx, 'ended', ['normal'], { box: 'review/check' });
  assert.equal(delivered(ctx, 'desktop'), `${ctx.id}: bl ended (normal)\n`);
  const outcome = await notify.run(ctx, { template: 'escalation_waiting', topic: 'escalation' });
  assert.equal(outcome, 'success');
  assert.equal(delivered(ctx, 'desktop').split('\n').filter(Boolean).length, 2);
});

test("an operator's notify.<channel> in config.yaml adds a channel or replaces that one channel", async () => {
  const shop = ['repos: {}', 'plugin_registry:', '  stages:', `    notify.terminal: ${channel('shop-terminal')}`];
  const shopBell = `    notify.bell: ${channel('shop-bell')}`;
  const operator = ['plugin_registry:', '  stages:', `    notify.bell: ${channel('own-bell')}`];
  const routes = 'gated: [terminal, bell, desktop]\nended: []\nnotify: []\n';
  const dirs = fixture({
    'backlog/backlog.yaml': ['color_scheme: mocha', 'language: en', ...shop, shopBell, ''].join('\n'),
    'backlog/config/alerts.yaml': routes,
    'backlog/config/templates/en.yaml': utopText('config/templates/en.yaml'),
    '.config/bl/config.yaml': [...operator, `    notify.desktop: ${channel('own-desktop')}`, ''].join('\n'),
  });
  const config = load(dirs);
  assert.deepEqual(checkNotifications(config), []);
  const ctx = /** @type {any} */ ({ backlogDir: dirs.backlogDir, config, id: 'T-1' });
  assert.equal(await send(ctx, ['terminal', 'bell', 'desktop'], 'hi', {}), 3);
  assert.deepEqual(
    ['shop-terminal', 'shop-bell', 'own-bell', 'own-desktop'].map((name) => delivered(ctx, name)),
    ['hi\n', null, 'hi\n', 'hi\n'],
  );
});
