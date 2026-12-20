/**
 * The shell scripts of `next/completions/` (F-171 D5): each one runs in its shell against a
 * stub `bl-complete` on PATH. The stub writes each argument it got on a line of its own, in
 * brackets, and prints the candidates the test gives it. The test checks those arguments and
 * the candidates that reach the shell: `COMPREPLY` in bash, the array given to a stub
 * `_describe` in zsh. The stub gives `--shell` to the real `bl-complete`, so two tests install
 * the script with the `eval` line of the rc file (S-2178). The zsh tests are skipped when `zsh`
 * is not installed.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { shellWord } from '../lib/shell-word.js';
import { spawnToFiles } from './helpers/spawn-files.js';
import { mkTempDir } from './helpers/tempdir.js';

/**
 * @typedef {object} Paths  where the shell lines of a test find node and bl's `next/`
 * @property {string} node
 * @property {string} next
 */

/** @type {Paths} */
const REAL = { node: process.execPath, next: fileURLToPath(new URL('..', import.meta.url)) };

/**
 * Links to the paths of `REAL` in a new directory whose name has a quote.
 * @returns {Paths}
 */
function quotedPaths() {
  const dir = join(mkTempDir('bl-completions-'), "it's");
  mkdirSync(dir);
  symlinkSync(REAL.node, join(dir, 'node'));
  symlinkSync(REAL.next, join(dir, 'next'));
  return { node: join(dir, 'node'), next: join(dir, 'next') };
}

/**
 * The stub `bl-complete`. `--shell` goes to the real `bl-complete`, so a test can install the
 * script as a user does.
 * @param {Paths} paths
 */
const stub = ({ node, next }) => `#!/bin/sh
[ "$1" = --shell ] && exec ${shellWord(node)} ${shellWord(join(next, 'bin', 'bl-complete'))} "$@"
for arg in "$@"; do printf '[%s]\\n' "$arg" >> "$STUB_ARGS"; done
cat "$STUB_OUT"
`;

/**
 * Run `script` in `shell` with a stub `bl-complete` first on PATH that prints `output`.
 * @param {'bash' | 'zsh'} shell
 * @param {string} script
 * @param {string} output  what the stub prints
 * @param {Paths} [paths]  where the stub finds node and `next/`
 * @returns {Promise<{ args: string[], lines: string[] }>}  the stub's arguments, and the
 *   lines the script printed
 */
async function runWithStub(shell, script, output, paths = REAL) {
  const dir = mkTempDir('bl-completions-');
  writeFileSync(join(dir, 'bl-complete'), stub(paths));
  chmodSync(join(dir, 'bl-complete'), 0o755);
  writeFileSync(join(dir, 'out'), output);
  writeFileSync(join(dir, 'args'), '');
  const env = {
    ...process.env,
    PATH: `${dir}:${process.env.PATH}`,
    STUB_ARGS: join(dir, 'args'),
    STUB_OUT: join(dir, 'out'),
    // zsh reads no `.zshenv` of the person who runs the test.
    ZDOTDIR: dir,
  };
  const { stdout, stderr, status, error } = await spawnToFiles(shell, ['-c', script], { env }).closed;
  assert.equal(error, null);
  assert.equal(status, 0, stderr);
  const args = readFileSync(join(dir, 'args'), 'utf8').split('\n').filter(Boolean);
  return { args, lines: stdout.split('\n').filter(Boolean) };
}

/**
 * A bash line that sources the script, sets the words as bash splits `line` at COMP_WORDBREAKS,
 * completes and prints COMPREPLY.
 * @param {string} words  COMP_WORDS as shell words
 * @param {number} cword
 * @param {string} line  COMP_LINE, with no single quote
 * @param {Paths} [paths]  where the script is
 */
const bashLine = (words, cword, line, { next } = REAL) =>
  `source ${shellWord(join(next, 'completions', 'bl.bash'))}
COMP_WORDS=(${words}); COMP_CWORD=${cword}; COMP_LINE='${line}'
_bl_complete
for c in "\${COMPREPLY[@]}"; do printf '<%s>\\n' "$c"; done
complete -p bl`;

/** A zsh line with stubs of compdef and _describe that sources the script and completes. */
const zshLine = (/** @type {string} */ words, /** @type {number} */ current, /** @type {Paths} */ { next } = REAL) =>
  `compdef() { print -r -- "compdef $*" }
_describe() { print -r -- "describe $1"; for c in "\${(@P)2}"; do print -r -- "<$c>"; done }
source ${shellWord(join(next, 'completions', 'bl.zsh'))}
words=(${words}); CURRENT=${current}
_bl_complete`;

const zshMissing = (await spawnToFiles('zsh', ['-c', 'true']).closed).status !== 0;

test('the bash script gives bl-complete the words up to the current word, and fills COMPREPLY with its lines', async () => {
  const { args, lines } = await runWithStub('bash', bashLine(`bl list --t`, 2, 'bl list --t'), '--type\n--tree\n');
  assert.deepEqual(args, ['[--]', '[list]', '[--t]']);
  assert.deepEqual(lines, ['<--type>', '<--tree>', 'complete -F _bl_complete bl']);
});

test('the bash script gives an empty current word as an empty last argument', async () => {
  const { args, lines } = await runWithStub('bash', bashLine(`bl list --id ''`, 3, 'bl list --id '), 'S-1\nS-2\n');
  assert.deepEqual(args, ['[--]', '[list]', '[--id]', '[]']);
  assert.deepEqual(lines, ['<S-1>', '<S-2>', 'complete -F _bl_complete bl']);
});

test('the bash script leaves COMPREPLY empty when bl-complete prints nothing', async () => {
  const { args, lines } = await runWithStub('bash', bashLine(`bl ''`, 1, 'bl '), '');
  assert.deepEqual(args, ['[--]', '[]']);
  assert.deepEqual(lines, ['complete -F _bl_complete bl']);
});

test('the bash script joins the words that COMP_WORDBREAKS split at =, and gives readline only the part after it', async () => {
  const cases = [
    // [what, COMP_WORDS, COMP_CWORD, COMP_LINE, the stub's output, its arguments, COMPREPLY]
    [
      'a prefix after =',
      `bl next --after = S-`,
      4,
      'bl next --after=S-',
      '--after=S-1\n--after=S-2\n',
      ['[next]', '[--after=S-]'],
      ['S-1', 'S-2'],
    ],
    [
      'the cursor right after =',
      `bl next --after =`,
      3,
      'bl next --after=',
      '--after=S-1\n',
      ['[next]', '[--after=]'],
      ['S-1'],
    ],
    [
      'a choice after = in a later word',
      `bl demo --flag --mode = b`,
      5,
      'bl demo --flag --mode=b',
      '--mode=beta\n',
      ['[demo]', '[--flag]', '[--mode=b]'],
      ['beta'],
    ],
    [
      'a word after a whole --option=value',
      `bl next --after = S-1 ''`,
      5,
      'bl next --after=S-1 ',
      '--json\n',
      ['[next]', '[--after=S-1]', '[]'],
      ['--json'],
    ],
    [
      'an = typed between spaces',
      `bl demo --mode = b`,
      4,
      'bl demo --mode = b',
      'beta\n',
      ['[demo]', '[--mode]', '[=]', '[b]'],
      ['beta'],
    ],
  ];
  for (const [what, words, cword, line, out, args, reply] of cases) {
    const run = await runWithStub('bash', bashLine(String(words), Number(cword), String(line)), String(out));
    assert.deepEqual(run.args, ['[--]', .../** @type {string[]} */ (args)], String(what));
    assert.deepEqual(
      run.lines,
      [.../** @type {string[]} */ (reply).map((word) => `<${word}>`), 'complete -F _bl_complete bl'],
      String(what),
    );
  }
});

test(
  'the zsh script gives bl-complete --describe the words up to the current word, and passes its lines to _describe',
  { skip: zshMissing && 'zsh is not installed' },
  async () => {
    const out = 'S-1:story one\nS-2:a title: with a colon\nlist\\:all:a word with a colon\nnone\n';
    const { args, lines } = await runWithStub('zsh', zshLine(`bl state S`, 3), out);
    assert.deepEqual(args, ['[--describe]', '[--]', '[state]', '[S]']);
    assert.deepEqual(lines, [
      'compdef _bl_complete bl',
      'describe bl',
      '<S-1:story one>',
      '<S-2:a title: with a colon>',
      '<list\\:all:a word with a colon>',
      '<none>',
    ]);
  },
);

test(
  'the zsh script gives an empty current word as an empty last argument',
  { skip: zshMissing && 'zsh is not installed' },
  async () => {
    const { args, lines } = await runWithStub('zsh', zshLine(`bl list --id ''`, 4), 'S-1:story one\n');
    assert.deepEqual(args, ['[--describe]', '[--]', '[list]', '[--id]', '[]']);
    assert.deepEqual(lines, ['compdef _bl_complete bl', 'describe bl', '<S-1:story one>']);
  },
);

test(
  'the zsh script gives an --option=prefix word to bl-complete as one word',
  { skip: zshMissing && 'zsh is not installed' },
  async () => {
    const { args, lines } = await runWithStub('zsh', zshLine(`bl next --after=S-`, 3), '--after=S-1:story one\n');
    assert.deepEqual(args, ['[--describe]', '[--]', '[next]', '[--after=S-]']);
    assert.deepEqual(lines, ['compdef _bl_complete bl', 'describe bl', '<--after=S-1:story one>']);
  },
);

test(
  'the zsh script gives _describe no candidate when bl-complete prints nothing',
  { skip: zshMissing && 'zsh is not installed' },
  async () => {
    const { args, lines } = await runWithStub('zsh', zshLine(`bl ''`, 2), '');
    assert.deepEqual(args, ['[--describe]', '[--]', '[]']);
    assert.deepEqual(lines, ['compdef _bl_complete bl', 'describe bl']);
  },
);

test('the bash install line registers _bl_complete for bl, and bl then completes from bl-complete', async () => {
  const script = `eval "$(bl-complete --shell bash)"
COMP_WORDS=(bl list --t); COMP_CWORD=2; COMP_LINE='bl list --t'
_bl_complete
for c in "\${COMPREPLY[@]}"; do printf '<%s>\\n' "$c"; done
complete -p bl`;
  const { args, lines } = await runWithStub('bash', script, '--type\n--tree\n');
  assert.deepEqual(args, ['[--]', '[list]', '[--t]']);
  assert.deepEqual(lines, ['<--type>', '<--tree>', 'complete -F _bl_complete bl']);
});

test(
  'the zsh install line after compinit registers _bl_complete for bl, and bl then completes from bl-complete',
  { skip: zshMissing && 'zsh is not installed' },
  async () => {
    const script = `autoload -Uz compinit && compinit -D -u
eval "$(bl-complete --shell zsh)"
print -r -- "bl is completed by $_comps[bl]"
_describe() { print -r -- "describe $1"; for c in "\${(@P)2}"; do print -r -- "<$c>"; done }
words=(bl state S); CURRENT=3
$_comps[bl]`;
    const { args, lines } = await runWithStub('zsh', script, 'S-1:story one\n');
    assert.deepEqual(args, ['[--describe]', '[--]', '[state]', '[S]']);
    assert.deepEqual(lines, ['bl is completed by _bl_complete', 'describe bl', '<S-1:story one>']);
  },
);

test('the stub and the source lines give the shell node and next/ as one word each, also when a path has a quote', async () => {
  const paths = quotedPaths();
  const bash = await runWithStub('bash', bashLine(`bl list --t`, 2, 'bl list --t', paths), '--type\n', paths);
  assert.deepEqual(bash.lines, ['<--type>', 'complete -F _bl_complete bl']);
  const install = await runWithStub('bash', `eval "$(bl-complete --shell bash)"\ncomplete -p bl`, '', paths);
  assert.deepEqual(install.lines, ['complete -F _bl_complete bl']);
  if (zshMissing) return;
  const zsh = await runWithStub('zsh', zshLine(`bl ''`, 2, paths), '', paths);
  assert.deepEqual(zsh.lines, ['compdef _bl_complete bl', 'describe bl']);
});
