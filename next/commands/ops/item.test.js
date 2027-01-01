/**
 * The item op: the five section writes, each one commit, with the text from stdin when
 * it is not given; the reads `describe`, `sections`, `get` and `search`; and `bl-next item` run as a
 * process through the view `item: { template: "{{text}}" }`, and the help of one action.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { Readable } from 'stream';
import { fileURLToPath } from 'url';
import { itemDir } from '../../store/items.js';
import { itemStatusLines } from '../../test/helpers/config-fixture.js';
import { copies, createItems, engineBacklog } from '../../test/helpers/engine-backlog.js';
import { fakeAgentPath } from '../../test/helpers/fake-agent.js';
import { git } from '../../test/helpers/git.js';
import { spawnToFiles } from '../../test/helpers/spawn-files.js';
import { blNextEnv, utopBacklog } from '../../test/helpers/utop-backlog.js';
import { recorder } from '../../test/helpers/streams.js';
import { dispatch, runInProcess } from '../dispatch.js';
import { recordsOf, writeOutput } from '../output.js';
import { OPS } from './index.js';

const OPEN = { status: 'draft', run: 'idle' };
const DONE = { status: 'done', run: 'idle' };

const STORY = `dir: stories
${itemStatusLines('story')}sections:
  - { name: Summary, purpose: What the story does., required: true }
  - { name: Acceptance Criteria, required: true }
  - { name: Notes, initial: None. }
`;

const COMMANDS = 'item: { op: item, help: read and write the sections of an item }\n';

/**
 * A copy of its own of a backlog whose stories have the sections of `STORY`, with S-1 and S-2 open
 * and S-3 done, which the file builds once.
 */
const backlog = copies(async () => {
  const ctx = engineBacklog({}, 'repos: {}\n', undefined, {
    'config/items/story.yaml': STORY,
    'config/commands.yaml': COMMANDS,
  });
  await createItems(ctx, [
    { type: 'story', state: OPEN },
    { type: 'story', state: OPEN },
    { type: 'story', state: DONE },
  ]);
  return ctx;
});

/**
 * Run `bl-next item <argv>` through `dispatch`, with `stdin` as its standard input, and give its
 * records.
 * @param {any} ctx
 * @param {string[]} argv
 * @param {string} [stdin]
 */
const item = async (ctx, argv, stdin) => {
  const input = stdin === undefined ? {} : { stdin: Readable.from([stdin]) };
  const run = /** @type {import('../dispatch.js').Run} */ (
    await dispatch(['item', ...argv], { ...ctx, ...input, ops: OPS })
  );
  return Array.fromAsync(recordsOf(run.result));
};

/** The text of `get <id> <section>`. */
const get = async (ctx, id, section, ...more) => (await item(ctx, ['get', id, section, ...more]))[0].text;

/** The subject of the backlog's last commit, and the number of commits. */
const head = (ctx) => ({
  subject: git(ctx.backlogDir, 'log', '-1', '--format=%s'),
  count: Number(git(ctx.backlogDir, 'rev-list', '--count', 'HEAD')),
});

/** Run `bl-next item <argv>` and check that it wrote one commit with the subject `subject`. */
async function writes(ctx, argv, subject, stdin) {
  const before = head(ctx).count;
  assert.deepEqual(await item(ctx, argv, stdin), [], argv.join(' '));
  assert.deepEqual(head(ctx), { subject, count: before + 1 }, argv.join(' '));
}

const CRITERIA = '- [ ] one\n- [x] two\n  - [ ] nested\n';

test('bl-next item set and append write the section in one commit each, with the text from stdin when not given', async () => {
  const ctx = await backlog();
  await writes(ctx, ['set', 'S-1', 'Summary', 'The first line.'], 'S-1: item set Summary');
  assert.equal(await get(ctx, 'S-1', 'Summary'), 'The first line.');
  await writes(ctx, ['append', 's-1', 'Summary'], 'S-1: item append Summary', 'The second line.\n');
  assert.equal(await get(ctx, 'S-1', 'Summary'), 'The first line.\nThe second line.');
  await writes(ctx, ['set', 'S-1', 'Notes'], 'S-1: item set Notes', 'From\nstdin\n');
  assert.equal(await get(ctx, 'S-1', 'Notes'), 'From\nstdin');
});

test('bl-next item reset, check and uncheck write in one commit each', async () => {
  const ctx = await backlog();
  await writes(ctx, ['set', 'S-1', 'Acceptance Criteria', CRITERIA], 'S-1: item set Acceptance Criteria');
  await writes(ctx, ['check', 'S-1', 'Acceptance Criteria', '3'], 'S-1: item check Acceptance Criteria');
  assert.equal(await get(ctx, 'S-1', 'Acceptance Criteria', '--raw'), '\n\n- [ ] one\n- [x] two\n  - [x] nested\n\n');
  await writes(ctx, ['uncheck', 'S-1', 'Acceptance Criteria', '2'], 'S-1: item uncheck Acceptance Criteria');
  assert.equal(await get(ctx, 'S-1', 'Acceptance Criteria', '2'), '- [ ] two');
  await writes(ctx, ['set', 'S-1', 'Notes', 'Later.'], 'S-1: item set Notes');
  await writes(ctx, ['reset', 'S-1', 'Notes'], 'S-1: item reset Notes');
  assert.equal(await get(ctx, 'S-1', 'Notes'), 'None.');
});

test('bl-next item: an unknown section lists the sections, a number past the last checkbox gives the count', async () => {
  const ctx = await backlog();
  await item(ctx, ['set', 'S-1', 'Acceptance Criteria', CRITERIA]);
  const before = head(ctx);
  const unknown = {
    message:
      'unknown section "Plan": the type\'s sections are Summary, Acceptance Criteria, Notes, Deferred, Escalation',
  };
  await assert.rejects(item(ctx, ['set', 'S-1', 'Plan', 'x']), unknown);
  await assert.rejects(item(ctx, ['get', 'S-1', 'Plan']), unknown);
  const past = { message: 'no checkbox 4 in section "Acceptance Criteria": it has 3 checkbox(es)' };
  await assert.rejects(item(ctx, ['check', 'S-1', 'Acceptance Criteria', '4']), past);
  await assert.rejects(item(ctx, ['get', 'S-1', 'Acceptance Criteria', '4']), past);
  await assert.rejects(item(ctx, ['set', 'S-9', 'Summary', 'x']), { message: 'there is no item S-9 in the backlog' });
  assert.deepEqual(head(ctx), before);
});

test('bl-next item get gives a section that the document has and the type does not define; a write to it is an unknown section', async () => {
  const ctx = await backlog();
  const path = join(ctx.backlogDir, itemDir(ctx, 'S-2').path, 'index.md');
  writeFileSync(path, `${readFileSync(path, 'utf8')}\n## Plan\n\n- [ ] first\n- [x] second\n`);
  assert.deepEqual(await item(ctx, ['get', 'S-2', 'Plan']), [
    { item_id: 'S-2', section: 'Plan', text: '[1] - [ ] first\n[2] - [x] second' },
  ]);
  assert.equal(await get(ctx, 'S-2', 'Plan', '2'), '- [x] second');
  const before = head(ctx);
  const unknown = {
    message:
      'unknown section "Plan": the type\'s sections are Summary, Acceptance Criteria, Notes, Deferred, Escalation',
  };
  for (const argv of [
    ['set', 'S-2', 'Plan', 'x'],
    ['append', 'S-2', 'Plan', 'x'],
    ['reset', 'S-2', 'Plan'],
    ['check', 'S-2', 'Plan', '1'],
    ['uncheck', 'S-2', 'Plan', '2'],
  ]) {
    await assert.rejects(item(ctx, argv), unknown, argv.join(' '));
  }
  await assert.rejects(item(ctx, ['get', 'S-2', 'Design']), {
    message:
      'unknown section "Design": the type\'s sections are Summary, Acceptance Criteria, Notes, Deferred, Escalation',
  });
  assert.deepEqual(head(ctx), before);
});

test('bl-next item describe gives one record per section definition; an unknown type lists the types', async () => {
  const ctx = await backlog();
  assert.deepEqual(await item(ctx, ['describe', 'story']), [
    { type: 'story', name: 'Summary', purpose: 'What the story does.', required: true, text: 'Summary' },
    { type: 'story', name: 'Acceptance Criteria', required: true, text: 'Acceptance Criteria' },
    { type: 'story', name: 'Notes', initial: 'None.', text: 'Notes' },
    // The sections that the uTop story flow names (`withUtopSections`).
    { type: 'story', name: 'Deferred', text: 'Deferred' },
    { type: 'story', name: 'Escalation', text: 'Escalation' },
  ]);
  assert.deepEqual(await item(ctx, ['describe', 'task']), [
    { type: 'task', name: 'Task List', initial: '- [ ] `true`', text: 'Task List' },
  ]);
  await assert.rejects(item(ctx, ['describe', 'epic']), {
    message: "'epic' is not an item type; the item types are feature, story, task",
  });
});

test('bl-next item sections gives one record per section of the document, in order', async () => {
  const ctx = await backlog();
  const path = join(ctx.backlogDir, itemDir(ctx, 'S-2').path, 'index.md');
  writeFileSync(path, '# story 2\n\n## Notes\n\nFirst.\n\n## Summary\n\nSecond.\n');
  assert.deepEqual(await item(ctx, ['sections', 'S-2']), [
    { item_id: 'S-2', name: 'Notes', text: 'Notes' },
    { item_id: 'S-2', name: 'Summary', text: 'Summary' },
  ]);
});

test('bl-next item get numbers the checkboxes; with N only that line; --raw as the parser bounds it; a missing section is empty', async () => {
  const ctx = await backlog();
  await item(ctx, ['set', 'S-1', 'Acceptance Criteria', `Intro.\n\n${CRITERIA}`]);
  assert.deepEqual(await item(ctx, ['get', 'S-1', 'Acceptance Criteria']), [
    {
      item_id: 'S-1',
      section: 'Acceptance Criteria',
      text: 'Intro.\n\n[1] - [ ] one\n[2] - [x] two\n[3]   - [ ] nested',
    },
  ]);
  assert.equal(await get(ctx, 'S-1', 'Acceptance Criteria', '1'), '- [ ] one');
  assert.equal(await get(ctx, 'S-1', 'Acceptance Criteria', '3'), '  - [ ] nested');
  assert.equal(await get(ctx, 'S-1', 'Acceptance Criteria', '--raw'), `\n\nIntro.\n\n${CRITERIA}\n`);
  const path = join(ctx.backlogDir, itemDir(ctx, 'S-2').path, 'index.md');
  writeFileSync(path, readFileSync(path, 'utf8').replace(/## Notes[^]*$/, ''));
  assert.equal(await get(ctx, 'S-2', 'Notes'), '');
  await assert.rejects(get(ctx, 'S-2', 'Notes', '1'), {
    message: 'no checkbox 1 in section "Notes": it has 0 checkbox(es)',
  });
});

test('bl-next item search gives one record per matching line, closed items included; --type, --section and --status narrow it', async () => {
  const ctx = await backlog();
  await item(ctx, ['set', 'S-1', 'Summary', 'Fix the login.\nThen the logout.']);
  await item(ctx, ['set', 'S-3', 'Notes', 'The login works.']);
  assert.deepEqual(await item(ctx, ['search', 'log(in|out)']), [
    { item_id: 'S-1', section: 'Summary', line: 'Fix the login.', text: 'S-1  Summary  Fix the login.' },
    { item_id: 'S-1', section: 'Summary', line: 'Then the logout.', text: 'S-1  Summary  Then the logout.' },
    { item_id: 'S-3', section: 'Notes', line: 'The login works.', text: 'S-3  Notes  The login works.' },
  ]);
  const ids = async (argv) => (await item(ctx, ['search', 'login', ...argv])).map((r) => r.item_id);
  assert.deepEqual(await ids(['--section', 'Notes']), ['S-3']);
  assert.deepEqual(await ids(['--status', 'draft']), ['S-1']);
  assert.deepEqual(await ids(['--type', 'task']), []);
  await assert.rejects(ids(['--type', 'epic']), { message: /^'epic' is not an item type/ });
  await assert.rejects(item(ctx, ['search', '(']), { message: /^search: Invalid regular expression/ });
});

test('item_get_raw_checks_checkbox_number: get <N> gives one text or one error, with --raw or without', async () => {
  const ctx = await backlog();
  await item(ctx, ['set', 'S-1', 'Acceptance Criteria', `Intro.\n\n${CRITERIA}`]);
  const path = join(ctx.backlogDir, itemDir(ctx, 'S-2').path, 'index.md');
  writeFileSync(path, readFileSync(path, 'utf8').replace(/## Notes[^]*$/, ''));
  const outcome = async (argv) => {
    try {
      return { text: await get(ctx, ...argv) };
    } catch (error) {
      return { error: /** @type {Error} */ (error).message };
    }
  };
  for (const [label, id, section, n, expected] of [
    ['a valid N', 'S-1', 'Acceptance Criteria', '2', { text: '- [x] two' }],
    ['the last N', 'S-1', 'Acceptance Criteria', '3', { text: '  - [ ] nested' }],
    [
      'an N past the last',
      'S-1',
      'Acceptance Criteria',
      '99',
      { error: 'no checkbox 99 in section "Acceptance Criteria": it has 3 checkbox(es)' },
    ],
    [
      'an N in a missing section',
      'S-2',
      'Notes',
      '1',
      { error: 'no checkbox 1 in section "Notes": it has 0 checkbox(es)' },
    ],
  ]) {
    assert.deepEqual(await outcome([id, section, n]), expected, label);
    assert.deepEqual(await outcome([id, section, n, '--raw']), expected, `${label}, --raw`);
  }
  // check and uncheck refuse the same N.
  await assert.rejects(item(ctx, ['check', 'S-1', 'Acceptance Criteria', '99']), {
    message: 'no checkbox 99 in section "Acceptance Criteria": it has 3 checkbox(es)',
  });
  await assert.rejects(item(ctx, ['uncheck', 'S-2', 'Notes', '1']), { message: /^no checkbox 1 in section "Notes"/ });
});

/**
 * A copy of its own of a backlog whose stories have the sections of `STORY`, with the view
 * `{{text}}` for `item` and the open story S-1, which the file builds once.
 */
const textView = copies(async () => {
  const ctx = engineBacklog({}, 'repos: {}\n', undefined, {
    'config/items/story.yaml': STORY,
    'config/commands.yaml': COMMANDS,
    'config/views.yaml': 'item: { template: "{{text}}" }\n',
  });
  await createItems(ctx, [{ type: 'story', state: OPEN }]);
  return ctx;
});

test('item_get_raw_preserves_content_range_on_stdout: each read prints its record text, its newlines at the end too', async () => {
  const ctx = await textView();
  const context = { ...ctx, ops: OPS };
  const path = join(ctx.backlogDir, itemDir(ctx, 'S-1').path, 'index.md');
  for (const [label, document, raw] of [
    ['two newlines at the end', '# s\n\n## Notes\n\nA < B & C\n\n## Summary\n\nx\n', '\n\nA < B & C\n\n'],
    ['one newline, the last section', '# s\n\n## Notes\n\nA\n', '\n\nA\n'],
    ['no newline, the last section', '# s\n\n## Notes\n\nA', '\n\nA'],
    ['no content', '# s\n\n## Notes\n## Summary\n\nx\n', '\n'],
  ]) {
    writeFileSync(path, document);
    assert.equal(await get(ctx, 'S-1', 'Notes', '--raw'), raw, label);
    for (const argv of [
      ['get', 'S-1', 'Notes', '--raw'],
      ['get', 'S-1', 'Notes'],
      ['sections', 'S-1'],
    ]) {
      const run = /** @type {import('../dispatch.js').Run} */ (await dispatch(['item', ...argv], context));
      const texts = (await Array.fromAsync(recordsOf(run.result))).map((record) => record.text);
      // Each text as it is, with a newline added when it has none at its end.
      const expected = texts.map((text) => (text.endsWith('\n') ? text : `${text}\n`)).join('');
      const { stream, chunks } = recorder();
      await writeOutput({ command: 'item', ...run, config: ctx.config, stdout: stream });
      assert.equal(chunks.join(''), expected, `${label}: ${argv.join(' ')}`);
      assert.equal(
        await runInProcess(`item ${argv.join(' ')}`, context),
        expected,
        `${label}: {{#bl}} ${argv.join(' ')}`,
      );
    }
  }
});

test('item_get_raw_preserves_newlines_with_crlf_template: the line endings at the end of a template give one, never after a newline', async () => {
  const document = '# s\n\n## Notes\n\nA\n\n## Summary\n\nx\n';
  for (const [label, template, ending] of [
    ['no line ending', '{{text}}', '\n'],
    ['an LF', '{{text}}\\n', '\n'],
    ['two LFs', '{{text}}\\n\\n', '\n'],
    ['a CRLF', '{{text}}\\r\\n', '\r\n'],
    ['two CRLFs', '{{text}}\\r\\n\\r\\n', '\r\n'],
  ]) {
    const ctx = engineBacklog({}, 'repos: {}\n', undefined, {
      'config/items/story.yaml': STORY,
      'config/commands.yaml': COMMANDS,
      'config/views.yaml': `item: { template: "${template}" }\n`,
    });
    await createItems(ctx, [{ type: 'story', state: OPEN }]);
    writeFileSync(join(ctx.backlogDir, itemDir(ctx, 'S-1').path, 'index.md'), document);
    const context = { ...ctx, ops: OPS };
    for (const [argv, expected] of [
      // The value ends with its newlines: nothing is added after them.
      [['get', 'S-1', 'Notes', '--raw'], '\n\nA\n\n'],
      // The value ends with no newline: the template's line ending ends it.
      [['get', 'S-1', 'Notes'], `A${ending}`],
      [['sections', 'S-1'], `Notes${ending}Summary${ending}`],
    ]) {
      const run = /** @type {import('../dispatch.js').Run} */ (await dispatch(['item', ...argv], context));
      const { stream, chunks } = recorder();
      await writeOutput({ command: 'item', ...run, config: ctx.config, stdout: stream });
      assert.equal(chunks.join(''), expected, `${label}: ${argv.join(' ')}`);
      assert.equal(
        await runInProcess(`item ${argv.join(' ')}`, context),
        expected,
        `${label}: {{#bl}} ${argv.join(' ')}`,
      );
    }
  }
});

test('item_get_number_preserves_trailing_spaces: get <N> gives the line as the file holds it, on stdout too', async () => {
  const ctx = await textView();
  const context = { ...ctx, ops: OPS };
  const path = join(ctx.backlogDir, itemDir(ctx, 'S-1').path, 'index.md');
  // A Markdown hard break (two spaces), a tab, a CRLF line ending, and a last line with no newline.
  const content = '- [ ] one  \n- [ ] tab\t\n- [ ] crlf  \r\n- [x] last ';
  writeFileSync(path, `# s\n\n## Notes\n\n${content}`);
  assert.equal(await get(ctx, 'S-1', 'Notes', '--raw'), `\n\n${content}`, 'the whole section, --raw');
  for (const [n, line] of [
    ['1', '- [ ] one  '],
    ['2', '- [ ] tab\t'],
    ['3', '- [ ] crlf  '],
    ['4', '- [x] last '],
  ]) {
    for (const argv of [
      ['get', 'S-1', 'Notes', n],
      ['get', 'S-1', 'Notes', n, '--raw'],
    ]) {
      assert.equal(await get(ctx, ...argv.slice(1)), line, argv.join(' '));
      const run = /** @type {import('../dispatch.js').Run} */ (await dispatch(['item', ...argv], context));
      const { stream, chunks } = recorder();
      await writeOutput({ command: 'item', ...run, config: ctx.config, stdout: stream });
      assert.equal(chunks.join(''), `${line}\n`, `stdout: ${argv.join(' ')}`);
    }
  }
});

// ---------------------------------------------------------------------------
// bl-next as a process: the view and the help of an action
// ---------------------------------------------------------------------------

/** bl-next with the fake steps of the uTop flow set, which its flow set needs. */
const WITH_UTOP_STEPS = fileURLToPath(new URL('../../test/helpers/bl-next-utop-steps.js', import.meta.url));

test('bl-next item prints only the text of each read through the view, nothing for a write, and the help of an action', async () => {
  const ctx = utopBacklog({
    commands: COMMANDS,
    files: { 'config/items/story.yaml': STORY, 'config/views.yaml': 'item: { template: "{{text}}" }\n' },
  });
  await createItems(ctx, [{ type: 'story', state: OPEN }]);
  const blNext = async (/** @type {string[]} */ argv) => {
    const home = dirname(ctx.backlogDir);
    const env = blNextEnv(home, { BL_BACKLOG_DIR: ctx.backlogDir, PATH: fakeAgentPath('claude', 'codex') });
    const { status, stdout, stderr } = await spawnToFiles(process.execPath, [WITH_UTOP_STEPS, 'item', ...argv], {
      cwd: home,
      env,
    }).closed;
    assert.equal(stderr, '', argv.join(' '));
    assert.equal(status, 0, argv.join(' '));
    return stdout;
  };
  assert.equal(await blNext(['set', 'S-1', 'Acceptance Criteria', '- [ ] one\n- [ ] two']), '');
  assert.equal(await blNext(['get', 'S-1', 'Acceptance Criteria']), '[1] - [ ] one\n[2] - [ ] two\n');
  assert.equal(await blNext(['get', 'S-1', 'Acceptance Criteria', '2']), '- [ ] two\n');
  assert.equal(await blNext(['sections', 'S-1']), 'Summary\nAcceptance Criteria\nNotes\nDeferred\nEscalation\n');
  assert.equal(await blNext(['describe', 'story']), 'Summary\nAcceptance Criteria\nNotes\nDeferred\nEscalation\n');
  assert.equal(await blNext(['search', 'two']), 'S-1  Acceptance Criteria  - [ ] two\n');
  const help = await blNext(['get', '--help']);
  assert.match(help, /^usage: bl-next item get \[-h\] \[--raw\] \[--json\] id section \[N\]\n/);
  assert.match(help, /a section with numbered checkboxes, or only its Nth checkbox/);
});
