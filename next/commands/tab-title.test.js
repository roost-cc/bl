/**
 * tab-title.js: one code path for the terminal tab's title (F-138 D9).
 *
 * Carried from `test/unit/tab-title.test.js`: the `unitTitleFields` cases are
 * gone. The tests set their format with `setTabTitleFormat`, as `dispatch`
 * does (S-2202). The cases that set several fields run under `FIELDS`, a
 * format that names them all. The cases that run `bl-next` itself are in
 * `main.test.js`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'fs';
import { delimiter, join } from 'path';
import { withEnv } from '../test/helpers/env.js';
import { fakeTmux, renamedTitles } from '../test/helpers/fake-tmux.js';
import { recording } from '../test/helpers/recording.js';
import { spawnToFiles } from '../test/helpers/spawn-files.js';
import { mkTempDir } from '../test/helpers/tempdir.js';
import {
  TMUX_TIMEOUT_MS,
  captureTmuxWindowId,
  clearTabTitle,
  currentTabTitle,
  endTabTitle,
  finalTabTitle,
  reassertTabTitle,
  renderTabTitle,
  setTabTitleFormat,
  tabTitleFields,
  updateTabTitle,
} from './tab-title.js';

/** A format that names every field these tests set. */
const FIELDS = '{{feature}} : {{story}} : {{status}} {{next}}';

/** Run `fn` under a fake tmux: `TMUX` set, a captured window id, titles in the `FIELDS` format. */
function underFakeTmux(fn) {
  const fake = fakeTmux();
  return withEnv(
    {
      PATH: `${fake.dir}${delimiter}${process.env.PATH}`,
      TMUX: '/tmp/tmux-fake,1,0',
      BL_TMUX_WINDOW_ID: '@7',
      BL_TAB_TITLE: undefined,
    },
    () => {
      setTabTitleFormat(FIELDS);
      return fn(fake);
    },
  );
}

/** Drop the fields, the end state owed, the final mark and the format, without reaching a real tmux. */
function resetTitles() {
  underFakeTmux(() => endTabTitle(0));
  withEnv({ BL_TAB_TITLE: '' }, () => clearTabTitle());
  setTabTitleFormat(null);
}

// The module keeps its fields, the end state it owes and the final mark for the process; every test starts with none.
test.beforeEach(resetTitles);
// Titles off when the test process exits, so the exit hook never reaches the real tmux.
test.after(() => {
  process.env.BL_TAB_TITLE = '';
});

// ---------------------------------------------------------------------------
// rendering
// ---------------------------------------------------------------------------

test('no format, no title', () => {
  const fake = fakeTmux();
  withEnv(
    {
      PATH: `${fake.dir}${delimiter}${process.env.PATH}`,
      TMUX: '/tmp/tmux-fake,1,0',
      BL_TMUX_WINDOW_ID: '@7',
      BL_TAB_TITLE: undefined,
    },
    () => {
      updateTabTitle({ status: 'x' });
      reassertTabTitle();
      endTabTitle(0);
      assert.deepEqual(fake.calls(), []);
      assert.equal(currentTabTitle(), null);
      assert.deepEqual(tabTitleFields(), { status: 'x' });
    },
  );
});

test('no format, no OSC 2 sequence on a terminal', () => {
  const out = underFakeTerminal(() => {
    setTabTitleFormat(null);
    updateTabTitle({ status: 'x' });
    reassertTabTitle();
    endTabTitle(0);
  });
  assert.deepEqual(out, []);
});

test('the format can move the next field or leave it out', () => {
  const values = { story: 'S-1', status: 'clean', next: '→ bl merge' };
  assert.equal(renderTabTitle(values, '{{next}} | {{story}}'), '→ bl merge | S-1');
  assert.equal(renderTabTitle(values, '{{story}} {{status}}'), 'S-1 clean');
});

test('a missing field renders as nothing and the title is trimmed', () => {
  assert.equal(renderTabTitle({ story: 'S-210', status: 'implementing' }, FIELDS), ': S-210 : implementing');
  assert.equal(renderTabTitle({ feature: 'F-123', status: 'refining' }, FIELDS), 'F-123 :  : refining');
  assert.equal(renderTabTitle({ feature: 'F-1', story: null, status: undefined }, FIELDS), 'F-1 :  :');
  assert.equal(renderTabTitle({}, FIELDS), ':  :');
  assert.equal(renderTabTitle({ feature: 'F-1' }, '{{status}}'), '');
});

test('any field name works in the format, unknown ones render as nothing', () => {
  assert.equal(renderTabTitle({ foo: 'bar', status: 'x' }, '[{{foo}}] {{status}} {{ nope }}'), '[bar] x');
  assert.equal(renderTabTitle({ feature: 'F-2', status: 'list' }, '{{status}}'), 'list');
});

test('each name under which the parser stores an argument works, and a name that only Object.prototype has is unset, at the start and at the exit', () => {
  const format =
    '{{status}} {{attribute:points}} {{label.text}} {{some_name}} {{absent}}|{{toString}}{{constructor}}{{__proto__}}{{hasOwnProperty}}';
  assert.equal(
    renderTabTitle({ status: 'new', 'attribute:points': '5', 'label.text': 'dotted', some_name: 'x' }, format),
    'new 5 dotted x |',
  );
  underFakeTmux((fake) => {
    setTabTitleFormat(format);
    updateTabTitle({ status: 'new', 'attribute:points': '5', 'label.text': 'dotted' });
    endTabTitle(0);
    assert.deepEqual(renamedTitles(fake.calls()), ['new 5 dotted  |', 'ended 5 dotted  |']);
  });
});

test("a value of BL_TAB_TITLE other than '' changes nothing", () => {
  underFakeTmux((fake) => {
    setTabTitleFormat('{{status}} {{id}}');
    withEnv({ BL_TAB_TITLE: 'x {{status}}' }, () => updateTabTitle({ status: 'run', id: 'F-224' }));
    assert.deepEqual(fake.calls(), ['rename-window\n-t\n@7\n--\nrun F-224\n']);
  });
});

// ---------------------------------------------------------------------------
// state
// ---------------------------------------------------------------------------

test('updateTabTitle sets one field or several, keeps the rest, and unsets on an empty value', () => {
  withEnv({ BL_TAB_TITLE: '' }, () => {
    updateTabTitle('story', 'S-34');
    assert.deepEqual(tabTitleFields(), { story: 'S-34' });
    updateTabTitle({ feature: 'F-5', status: 'implement' });
    assert.deepEqual(tabTitleFields(), { story: 'S-34', feature: 'F-5', status: 'implement' });
    updateTabTitle('foo', 'bar'); // any name is valid
    assert.equal(tabTitleFields().foo, 'bar');
    updateTabTitle('story', '');
    updateTabTitle({ foo: null });
    assert.deepEqual(tabTitleFields(), { feature: 'F-5', status: 'implement' });
    updateTabTitle('status', 42);
    assert.equal(tabTitleFields().status, '42');
  });
});

test('currentTabTitle is the rendered fields, or null when titles are off', () => {
  withEnv({ BL_TAB_TITLE: '' }, () => {
    updateTabTitle({ feature: 'F-5', status: 'review' });
    assert.equal(currentTabTitle(), null);
  });
  withEnv({ BL_TAB_TITLE: undefined, TMUX: undefined }, () => {
    setTabTitleFormat('{{status}}');
    assert.equal(currentTabTitle(), 'review');
  });
});

// ---------------------------------------------------------------------------
// transport
// ---------------------------------------------------------------------------

test('under tmux every update renames the captured window, after --', () => {
  underFakeTmux((fake) => {
    updateTabTitle({ feature: 'F-56', status: 'refine' });
    updateTabTitle('story', 'S-210');
    assert.deepEqual(fake.calls(), [
      'rename-window\n-t\n@7\n--\nF-56 :  : refine\n',
      'rename-window\n-t\n@7\n--\nF-56 : S-210 : refine\n',
    ]);
  });
});

test('the history records no tmux call (F-175 D3)', async () => {
  const { lines } = await recording(() =>
    underFakeTmux((fake) => {
      updateTabTitle({ feature: 'F-56', status: 'refine' });
      assert.equal(fake.calls().length, 1);
    }),
  );
  assert.deepEqual(lines, []);
});

test('without a captured id the current window is renamed', () => {
  const fake = fakeTmux();
  withEnv(
    {
      PATH: `${fake.dir}${delimiter}${process.env.PATH}`,
      TMUX: '/tmp/tmux-fake,1,0',
      BL_TMUX_WINDOW_ID: undefined,
      BL_TAB_TITLE: undefined,
    },
    () => {
      setTabTitleFormat('{{status}}');
      updateTabTitle('status', 'agent');
      assert.deepEqual(fake.calls(), ['rename-window\n--\nagent\n']);
    },
  );
});

test('reassertTabTitle sends the current title again, and nothing before the first update', () => {
  underFakeTmux((fake) => {
    reassertTabTitle();
    assert.deepEqual(fake.calls(), []);
    updateTabTitle({ story: 'S-1', status: 'triage' });
    reassertTabTitle();
    assert.deepEqual(fake.calls(), [
      'rename-window\n-t\n@7\n--\n: S-1 : triage\n',
      'rename-window\n-t\n@7\n--\n: S-1 : triage\n',
    ]);
  });
});

test('an empty BL_TAB_TITLE turns titles off: fields are kept, tmux is never called', () => {
  const fake = fakeTmux();
  setTabTitleFormat(FIELDS);
  withEnv(
    {
      PATH: `${fake.dir}${delimiter}${process.env.PATH}`,
      TMUX: '/tmp/tmux-fake,1,0',
      BL_TMUX_WINDOW_ID: '@7',
      BL_TAB_TITLE: '',
    },
    () => {
      updateTabTitle({ story: 'S-1', status: 'merge' });
      reassertTabTitle();
      assert.deepEqual(fake.calls(), []);
      assert.deepEqual(tabTitleFields(), { story: 'S-1', status: 'merge' });
    },
  );
});

test('outside tmux with no terminal, updates do nothing and do not throw', () => {
  // node --test runs this file in a child whose stderr is a pipe, so the OSC path is skipped.
  withEnv({ TMUX: undefined, BL_TAB_TITLE: undefined }, () => {
    setTabTitleFormat(FIELDS);
    assert.doesNotThrow(() => updateTabTitle({ story: 'S-123', status: 'refine' }));
    assert.doesNotThrow(() => reassertTabTitle());
  });
});

test('a title starting with - is still a name, never a tmux option', () => {
  underFakeTmux((fake) => {
    setTabTitleFormat('-{{status}}');
    updateTabTitle('status', 'x');
    assert.deepEqual(fake.calls(), ['rename-window\n-t\n@7\n--\n-x\n']);
  });
});

// Every field can hold command-line text: the status (an unknown command) and the ids.
const UNTRUSTED = [
  { name: 'tmux format #{…}', status: 'inbox #{session_name}', tmux: ':  : inbox ##{session_name}' },
  { name: 'tmux command #(…)', status: 'task #(touch x)', tmux: ':  : task ##(touch x)' },
  { name: 'a bare #', status: 'x#y', tmux: ':  : x##y' },
  { name: 'newline', status: 'task line1\nline2', tmux: ':  : task line1line2' },
  { name: 'ESC and BEL', status: 'a\x1b]2;evil\x07b', tmux: ':  : a]2;evilb' },
];

test('a title with #{…} or #(…) reaches tmux with the # doubled', () => {
  for (const c of UNTRUSTED) {
    for (const field of ['status', 'feature', 'story']) {
      const fields = { feature: null, story: null, status: null, [field]: c.status };
      underFakeTmux((fake) => {
        updateTabTitle(fields);
        finalTabTitle({});
        const sent = fake.calls().map((call) => call.split('\n').slice(4, -1));
        // One argument per call: no newline survived into the window name.
        for (const args of sent) assert.equal(args.length, 1, `${c.name} in ${field}: ${JSON.stringify(args)}`);
        const expected = renderTabTitle({ [field]: c.status }, FIELDS)
          .replace(/\p{Cc}/gu, '')
          .replaceAll('#', '##');
        assert.equal(sent.at(-1)[0], expected, `${c.name} in ${field}`);
        if (field === 'status') assert.equal(sent.at(-1)[0], c.tmux, c.name);
      });
      resetTitles();
    }
  }
});

test('a control character in a title never reaches the terminal', () => {
  for (const c of UNTRUSTED) {
    const out = underFakeTerminal(() => {
      updateTabTitle({ status: c.status });
      endTabTitle(1);
    });
    resetTitles();
    for (const s of out) {
      const inner = s.slice('\x1b]2;'.length, -1);
      assert.ok(s.startsWith('\x1b]2;') && s.endsWith('\x07'), `${c.name}: ${JSON.stringify(s)}`);
      assert.doesNotMatch(inner, /\p{Cc}/u, `${c.name}: ${JSON.stringify(s)}`);
    }
    // OSC 2 does not expand #, so it is sent as typed.
    assert.equal(out[0], `\x1b]2;${renderTabTitle({ status: c.status }, '{{status}}').replace(/\p{Cc}/gu, '')}\x07`);
  }
});

test('a shorter title is padded to the widest title shown; a longer one raises the width', () => {
  underFakeTmux((fake) => {
    updateTabTitle({ feature: 'F-56', story: 'S-210', status: 'implement' });
    updateTabTitle('status', 'test');
    assert.equal(currentTabTitle(), 'F-56 : S-210 : test');
    updateTabTitle('status', 'implementing');
    updateTabTitle('status', 'x');
    const name = (i) => fake.calls()[i].split('\n')[4];
    assert.equal(name(0), 'F-56 : S-210 : implement');
    assert.equal(name(1), 'F-56 : S-210 : test'.padEnd(24));
    assert.equal(name(2), 'F-56 : S-210 : implementing');
    assert.equal(name(3), 'F-56 : S-210 : x'.padEnd(27));
  });
});

/** Run `fn` outside tmux with stderr as a fake terminal, in the format `{{status}}`; returns what was written to it. */
function underFakeTerminal(fn) {
  const tty = Object.getOwnPropertyDescriptor(process.stderr, 'isTTY');
  const write = process.stderr.write;
  const out = [];
  withEnv({ TMUX: undefined, BL_TAB_TITLE: undefined }, () => {
    setTabTitleFormat('{{status}}');
    process.stderr.isTTY = true;
    process.stderr.write = (s) => (out.push(s), true);
    try {
      fn();
    } finally {
      process.stderr.write = write;
      if (tty) Object.defineProperty(process.stderr, 'isTTY', tty);
      else delete process.stderr.isTTY;
    }
  });
  return out;
}

test('OSC 2 path pads a shorter title and never uses the title stack', () => {
  const out = underFakeTerminal(() => {
    updateTabTitle({ feature: 'F-56', story: 'S-210', status: 'implement' });
    updateTabTitle('status', 'test');
    endTabTitle(0);
  });
  assert.deepEqual(out, ['\x1b]2;implement\x07', `\x1b]2;${'test'.padEnd(9)}\x07`, '\x1b]2;ended\x07']);
  assert.ok(!out.some((s) => s.includes('\x1b[22;2t') || s.includes('\x1b[23;2t')), 'no XTWINOPS 22/23');
});

test('a title set while titles are off does not change the width', () => {
  underFakeTmux((fake) => {
    updateTabTitle({ feature: 'F-56', story: 'S-210', status: 'test' });
    withEnv({ BL_TAB_TITLE: '' }, () => updateTabTitle('status', 'implementing'));
    updateTabTitle('status', 'x');
    assert.equal(fake.calls().length, 2);
    assert.equal(fake.calls()[1], `rename-window\n-t\n@7\n--\n${'F-56 : S-210 : x'.padEnd(19)}\n`);
  });
});

test('reassertTabTitle pads to the current width', () => {
  underFakeTmux((fake) => {
    updateTabTitle({ feature: 'F-56', story: 'S-210', status: 'implement' });
    updateTabTitle('status', 'test');
    reassertTabTitle();
    assert.equal(fake.calls()[2], `rename-window\n-t\n@7\n--\n${'F-56 : S-210 : test'.padEnd(24)}\n`);
  });
});

test('clearTabTitle keeps the width', () => {
  underFakeTmux((fake) => {
    updateTabTitle({ feature: 'F-56', story: 'S-210', status: 'implement' });
    clearTabTitle();
    assert.equal(fake.calls()[1], `rename-window\n-t\n@7\n--\n${':  :'.padEnd(24)}\n`);
    assert.equal(currentTabTitle(), ':  :');
  });
});

// ---------------------------------------------------------------------------
// final title and exit
// ---------------------------------------------------------------------------

test('a final title is sent unpadded', () => {
  underFakeTmux((fake) => {
    updateTabTitle({ feature: 'F-56', story: 'S-210', status: 'implementing' });
    finalTabTitle({ story: '', status: 'clean', next: '→ bl merge' });
    reassertTabTitle();
    assert.deepEqual(fake.calls().slice(1), [
      'rename-window\n-t\n@7\n--\nF-56 :  : clean → bl merge\n',
      'rename-window\n-t\n@7\n--\nF-56 :  : clean → bl merge\n',
    ]);
  });
});

test('exit after a final title sends nothing, and never turns automatic-rename on', () => {
  underFakeTmux((fake) => {
    updateTabTitle({ feature: 'F-56', status: 'review' });
    finalTabTitle({ status: 'escalated', next: '→ fix, --resume' });
    endTabTitle(0);
    endTabTitle(0);
    assert.deepEqual(fake.calls(), [
      'rename-window\n-t\n@7\n--\nF-56 :  : review\n',
      'rename-window\n-t\n@7\n--\nF-56 :  : escalated → fix, --resume\n',
    ]);
  });
});

test('exit without a final title shows ended / interrupted / failed (exit N), unpadded, and keeps next', () => {
  for (const [code, status] of [
    [0, 'ended'],
    [130, 'interrupted'],
    [143, 'interrupted'],
    [2, 'failed (exit 2)'],
  ]) {
    underFakeTmux((fake) => {
      updateTabTitle({ story: 'S-1', status: 'implementing', next: '→ x' });
      endTabTitle(code);
      const calls = fake.calls();
      assert.equal(calls.length, 2, `code ${code}`);
      assert.equal(calls[1], `rename-window\n-t\n@7\n--\n: S-1 : ${status} → x\n`, `code ${code}`);
      assert.ok(!calls.some((c) => c.includes('automatic-rename')));
    });
  }
});

test('the exit keeps the other fields, also a command argument named next', () => {
  for (const [code, title] of [
    [0, 'ended F-224 later'],
    [1, 'failed (exit 1) F-224 later'],
    [130, 'interrupted F-224 later'],
    [143, 'interrupted F-224 later'],
    [2, 'failed (exit 2) F-224 later'],
  ]) {
    underFakeTmux((fake) => {
      setTabTitleFormat('{{status}} {{id}} {{next}}');
      updateTabTitle({ status: 'run', id: 'F-224', next: 'later' });
      endTabTitle(code);
      assert.deepEqual(fake.calls(), [
        'rename-window\n-t\n@7\n--\nrun F-224 later\n',
        `rename-window\n-t\n@7\n--\n${title}\n`,
      ]);
    });
  }
});

test('a later update clears the final mark, so the exit shows ended', () => {
  underFakeTmux((fake) => {
    finalTabTitle({ story: 'S-1', status: 'done' });
    updateTabTitle('status', 'review');
    endTabTitle(0);
    assert.equal(fake.calls().at(-1), 'rename-window\n-t\n@7\n--\n: S-1 : ended\n');
  });
});

test('a later update after a final title drops next', () => {
  for (const [name, update, title] of [
    ['one field, no next', () => updateTabTitle('status', 'implement'), 'F-2 :  : implement'],
    ['several fields, no next', () => updateTabTitle({ story: 'S-1', status: 'fix' }), 'F-2 : S-1 : fix'],
    ['next set again', () => updateTabTitle({ status: 'fix', next: '→ x' }), 'F-2 :  : fix → x'],
  ]) {
    underFakeTmux((fake) => {
      updateTabTitle({ feature: 'F-2', story: null });
      finalTabTitle({ status: 'clean', next: '→ bl merge' });
      update();
      assert.equal(fake.calls().at(-1).split('\n')[4].trimEnd(), title, name);
    });
  }
  underFakeTmux((fake) => {
    updateTabTitle({ feature: 'F-2', story: null, status: 'review', next: '→ y' });
    updateTabTitle('status', 'fix');
    assert.equal(fake.calls().at(-1).split('\n')[4].trimEnd(), 'F-2 :  : fix → y', 'no final title: next stays');
  });
});

test('a final title without next drops an earlier next', () => {
  for (const [name, before] of [
    ['after finalTabTitle', () => finalTabTitle({ status: 'clean', next: '→ bl merge' })],
    ['after updateTabTitle', () => updateTabTitle({ status: 'review', next: '→ y' })],
  ]) {
    for (const [values, title] of [
      [{ status: 'failed' }, 'F-1 :  : failed'],
      [{ status: 'done', next: '→ z' }, 'F-1 :  : done → z'],
    ]) {
      underFakeTmux((fake) => {
        updateTabTitle({ feature: 'F-1', story: null });
        before();
        finalTabTitle(values);
        assert.equal(fake.calls().at(-1).split('\n')[4], title, `${name}: ${title}`);
      });
    }
  }
});

test('the exit hook does nothing before a title or with titles off', () => {
  underFakeTmux((fake) => {
    endTabTitle(1);
    assert.deepEqual(fake.calls(), [], 'nothing before a title');
    updateTabTitle('status', 'x');
    withEnv({ BL_TAB_TITLE: '' }, () => {
      finalTabTitle({ status: 'clean' });
      endTabTitle(1);
    });
    assert.deepEqual(fake.calls(), ['rename-window\n-t\n@7\n--\n:  : x\n']);
  });
});

test('after the exit hook the next title is not padded', () => {
  underFakeTmux((fake) => {
    updateTabTitle({ feature: 'F-56', story: 'S-210', status: 'implement' });
    endTabTitle(0);
    updateTabTitle({ feature: null, story: null, status: 'x' });
    assert.equal(fake.calls()[2], 'rename-window\n-t\n@7\n--\n:  : x\n');
  });
});

// ---------------------------------------------------------------------------
// signals (in a child process: the handlers belong to the whole process)
// ---------------------------------------------------------------------------

/**
 * Run `body` as an ES module in a child `node` under a fake tmux, which sets
 * its own format, send it `signal` once it prints `ready`, and resolve with
 * its exit code, signal and the fake tmux's calls. `mod(path)` in `body` is
 * the URL of `path`, relative to this file.
 */
async function signalChild(body, signal) {
  const fake = fakeTmux();
  const url = (path) => JSON.stringify(new URL(path, import.meta.url).href);
  const code = `${body.replace(/mod\(([\w./-]+)\)/g, (_, p) => url(p))}\nprocess.stdout.write('ready\\n');\n`;
  const env = {
    ...process.env,
    PATH: `${fake.dir}${delimiter}${process.env.PATH}`,
    TMUX: '/tmp/tmux-fake,1,0',
    BL_TMUX_WINDOW_ID: '@7',
  };
  delete env.BL_TAB_TITLE;
  const run = spawnToFiles(process.execPath, ['--input-type=module', '-e', code], { env });
  const { child } = run;
  while (!run.read().stdout.includes('ready\n')) await new Promise((r) => setTimeout(r, 10));
  // A blocking spawnSync is called after `ready`; give the child a moment to enter it.
  await new Promise((r) => setTimeout(r, 300));
  const started = Date.now();
  child.kill(signal);
  const { status: exitCode, signal: exitSignal } = await run.closed;
  return { exitCode, exitSignal, ms: Date.now() - started, calls: fake.calls() };
}

for (const [signal, number] of [
  ['SIGTERM', 143],
  ['SIGINT', 130],
]) {
  test(`a process without main.js that sets no title still ends on ${signal} during spawnSync`, async () => {
    // Loading the configuration and tab-title.js registers no signal handler.
    const r = await signalChild(
      `await import(mod(../config/load.js)); await import(mod(./tab-title.js));
       setTimeout(() => import('child_process').then((cp) => cp.spawnSync('sleep', ['5'])), 0);`,
      signal,
    );
    assert.equal(r.exitSignal, signal, `Node's default action (exit ${r.exitCode})`);
    assert.ok(r.ms < 3000, `ended at once, not after the child (${r.ms} ms)`);
    assert.deepEqual(r.calls, []);
  });

  test(`a signalled process ends its title as interrupted (${signal})`, async () => {
    const r = await signalChild(
      `const t = await import(mod(./tab-title.js));
       t.setTabTitleFormat('{{status}}');
       t.updateTabTitle({ status: 'implement', next: '→ x' });
       setInterval(() => {}, 1000);`,
      signal,
    );
    assert.deepEqual([r.exitCode, r.exitSignal], [number, null]);
    assert.equal(r.calls.at(-1), 'rename-window\n-t\n@7\n--\ninterrupted\n');
  });

  test(`a signal after finalTabTitle keeps the final title (${signal})`, async () => {
    const r = await signalChild(
      `const t = await import(mod(./tab-title.js));
       t.setTabTitleFormat('{{status}}');
       t.updateTabTitle({ status: 'review' });
       t.finalTabTitle({ status: 'clean', next: '→ bl merge' });
       setInterval(() => {}, 1000);`,
      signal,
    );
    assert.deepEqual([r.exitCode, r.exitSignal], [number, null]);
    assert.equal(r.calls.length, 2);
    assert.equal(r.calls.at(-1), 'rename-window\n-t\n@7\n--\nclean\n');
  });

  test(`a process that calls exitOnSignal, as main.js does when bl-next starts, ends on ${signal} with exit ${number}`, async () => {
    const r = await signalChild(
      `(await import(mod(../lib/signal-exit.js))).exitOnSignal(); setInterval(() => {}, 1000);`,
      signal,
    );
    assert.deepEqual([r.exitCode, r.exitSignal], [number, null]);
  });
}

// ---------------------------------------------------------------------------
// a hung tmux
// ---------------------------------------------------------------------------

test('a hung tmux costs one timeout in all, however many titles follow', () => {
  // Each tmux call hangs for 20 s. The window id capture, eight titles, a
  // reassert and the exit title wait for tmux once; the exit title clears the state.
  const dir = mkTempDir('bl-tmux-hung-');
  writeFileSync(join(dir, 'tmux'), '#!/bin/sh\nexec sleep 20\n');
  chmodSync(join(dir, 'tmux'), 0o755);
  const env = { PATH: `${dir}${delimiter}${process.env.PATH}`, TMUX: '/tmp/tmux-fake,1,0', BL_TAB_TITLE: undefined };
  setTabTitleFormat('{{status}}');
  const started = Date.now();
  withEnv({ ...env, BL_TMUX_WINDOW_ID: undefined }, () => captureTmuxWindowId());
  withEnv({ ...env, BL_TMUX_WINDOW_ID: '@7' }, () => {
    for (const status of ['integrate', 'test gate', 'pull', 'check', 'push', 'install', 'cleanup', 'sync']) {
      updateTabTitle({ status });
    }
    reassertTabTitle();
    endTabTitle(0);
  });
  const ms = Date.now() - started;
  assert.ok(ms < 2 * TMUX_TIMEOUT_MS, `took ${ms} ms`);
  // After the exit title, tmux is called again.
  underFakeTmux((fake) => {
    updateTabTitle({ status: 'next' });
    assert.equal(fake.calls().length, 1);
  });
});

// ---------------------------------------------------------------------------
// window id capture
// ---------------------------------------------------------------------------

test('captureTmuxWindowId is a no-op when not under tmux', () => {
  withEnv({ TMUX: undefined, BL_TMUX_WINDOW_ID: undefined }, () => {
    captureTmuxWindowId();
    assert.equal(process.env.BL_TMUX_WINDOW_ID, undefined);
  });
});

test('captureTmuxWindowId does not overwrite an already-captured id', () => {
  const fake = fakeTmux();
  withEnv(
    { PATH: `${fake.dir}${delimiter}${process.env.PATH}`, TMUX: '/tmp/tmux-fake,1,0', BL_TMUX_WINDOW_ID: '@7' },
    () => {
      captureTmuxWindowId();
      assert.equal(process.env.BL_TMUX_WINDOW_ID, '@7');
      assert.deepEqual(fake.calls(), []); // tmux is never consulted
    },
  );
});

test('captureTmuxWindowId asks tmux for the window id once', () => {
  const dir = mkTempDir('bl-tmux-');
  writeFileSync(join(dir, 'tmux'), '#!/bin/sh\necho @42\n');
  chmodSync(join(dir, 'tmux'), 0o755);
  withEnv(
    { PATH: `${dir}${delimiter}${process.env.PATH}`, TMUX: '/tmp/tmux-fake,1,0', BL_TMUX_WINDOW_ID: undefined },
    () => {
      captureTmuxWindowId();
      assert.equal(process.env.BL_TMUX_WINDOW_ID, '@42');
    },
  );
});
