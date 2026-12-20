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
import { BL_COMPLETE } from './helpers/bl-complete.js';
import { spawnToFiles } from './helpers/spawn-files.js';
import { mkTempDir } from './helpers/tempdir.js';

/**
 * @typedef {object} Paths  what the shell lines of a test run and source
 * @property {string} node
 * @property {string} blComplete  the program `next/bin/bl-complete`
 * @property {string} completions  the directory `next/completions/`
 */

/** @type {Paths} */
const REAL = {
  node: process.execPath,
  blComplete: BL_COMPLETE,
  completions: fileURLToPath(new URL('../completions/', import.meta.url)),
};

/**
 * Links to the paths of `REAL` in a new directory whose name has a quote.
 * @returns {Paths}
 */
function quotedPaths() {
  const dir = join(mkTempDir('bl-completions-'), "it's");
  mkdirSync(dir);
  const link = (/** @type {keyof Paths} */ name) => {
    symlinkSync(REAL[name], join(dir, name));
    return join(dir, name);
  };
  return { node: link('node'), blComplete: link('blComplete'), completions: link('completions') };
}

/**
 * The stub `bl-complete`. `--shell` goes to the real `bl-complete`, so a test can install the
 * script as a user does.
 * @param {Paths} paths
 */
const stub = ({ node, blComplete }) => `#!/bin/sh
[ "$1" = --shell ] && exec ${shellWord(node)} ${shellWord(blComplete)} "$@"
for arg in "$@"; do printf '[%s]\\n' "$arg" >> "$STUB_ARGS"; done
cat "$STUB_OUT"
`;

/**
 * Run `script` in `shell` with a stub `bl-complete` first on PATH that prints `output`.
 * @param {'bash' | 'zsh'} shell
 * @param {string} script
 * @param {string} output  what the stub prints
 * @param {Paths} [paths]  where the stub finds node and `bl-complete`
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

/** The install of each shell's script with the `eval` line of the rc file; zsh's after compinit. */
const EVAL = {
  bash: 'eval "$(bl-complete --shell bash)"',
  zsh: 'autoload -Uz compinit && compinit -D -u\neval "$(bl-complete --shell zsh)"',
};

/** The install of the bash script by `source` of its file in `paths`. */
const bashSource = (/** @type {Paths} */ { completions } = REAL) => `source ${shellWord(join(completions, 'bl.bash'))}`;

/** The install of the zsh script by `source` of its file in `paths`, with a stub of compdef. */
const zshSource = (/** @type {Paths} */ { completions } = REAL) =>
  `compdef() { print -r -- "compdef $*" }
source ${shellWord(join(completions, 'bl.zsh'))}`;

/**
 * A bash line that installs the script, sets the words as bash splits `line` at
 * COMP_WORDBREAKS, completes and prints COMPREPLY.
 * @param {string} words  COMP_WORDS as shell words
 * @param {number} cword
 * @param {string} line  COMP_LINE, with no single quote
 * @param {string} [install]
 */
const bashLine = (words, cword, line, install = bashSource()) =>
  `${install}
COMP_WORDS=(${words}); COMP_CWORD=${cword}; COMP_LINE='${line}'
_bl_complete
for c in "\${COMPREPLY[@]}"; do printf '<%s>\\n' "$c"; done
complete -p bl`;

/**
 * A zsh line that installs the script, stubs _describe, and completes with `completer`.
 * @param {string} words
 * @param {number} current
 * @param {string} [install]
 * @param {string} [completer]
 */
const zshLine = (words, current, install = zshSource(), completer = '_bl_complete') =>
  `${install}
_describe() { print -r -- "describe $1"; for c in "\${(@P)2}"; do print -r -- "<$c>"; done }
words=(${words}); CURRENT=${current}
${completer}`;

/** zsh does not start. `-f` reads no startup file of the person who runs the test. */
const zshMissing = (await spawnToFiles('zsh', ['-f', '-c', 'true']).closed).error !== null;

/**
 * Complete `bl list --t` in bash after `install`, and check the stub's arguments and COMPREPLY.
 * @param {string} install
 * @param {Paths} [paths]  where the stub finds node and `bl-complete`
 */
async function bashCompletesList(install, paths) {
  const script = bashLine(`bl list --t`, 2, 'bl list --t', install);
  const { args, lines } = await runWithStub('bash', script, '--type\n--tree\n', paths);
  assert.deepEqual(args, ['[--]', '[list]', '[--t]']);
  assert.deepEqual(lines, ['<--type>', '<--tree>', 'complete -F _bl_complete bl']);
}

/**
 * Complete `bl state S` in zsh after `install` with `completer`, and check the stub's arguments
 * and the candidates given to _describe.
 * @param {string} install
 * @param {string} completer
 * @param {string} registered  the line that the install prints first
 */
async function zshCompletesState(install, completer, registered) {
  const out = 'S-1:story one\nS-2:a title: with a colon\nlist\\:all:a word with a colon\nnone\n';
  const { args, lines } = await runWithStub('zsh', zshLine(`bl state S`, 3, install, completer), out);
  assert.deepEqual(args, ['[--describe]', '[--]', '[state]', '[S]']);
  assert.deepEqual(lines, [
    registered,
    'describe bl',
    '<S-1:story one>',
    '<S-2:a title: with a colon>',
    '<list\\:all:a word with a colon>',
    '<none>',
  ]);
}

/**
 * Complete `bl ` in zsh after `zshSource(paths)` while bl-complete prints nothing, and check
 * that _describe gets no candidate.
 * @param {Paths} [paths]  where the stub finds node and `bl-complete`
 */
async function zshCompletesNothing(paths) {
  const { args, lines } = await runWithStub('zsh', zshLine(`bl ''`, 2, zshSource(paths)), '', paths);
  assert.deepEqual(args, ['[--describe]', '[--]', '[]']);
  assert.deepEqual(lines, ['compdef _bl_complete bl', 'describe bl']);
}

test('the bash script gives bl-complete the words up to the current word, and fills COMPREPLY with its lines', () =>
  bashCompletesList(bashSource()));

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
  () => zshCompletesState(zshSource(), '_bl_complete', 'compdef _bl_complete bl'),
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
  () => zshCompletesNothing(),
);

test('the bash install line registers _bl_complete for bl, and bl then completes from bl-complete', () =>
  bashCompletesList(EVAL.bash));

test(
  'the zsh install line after compinit registers _bl_complete for bl, and bl then completes from bl-complete',
  { skip: zshMissing && 'zsh is not installed' },
  () =>
    zshCompletesState(
      `${EVAL.zsh}\nprint -r -- "bl is completed by $_comps[bl]"`,
      '$_comps[bl]',
      'bl is completed by _bl_complete',
    ),
);

test('the stub and the source lines give the shell each path as one word, also when a path has a quote', async () => {
  const paths = quotedPaths();
  await bashCompletesList(bashSource(paths), paths);
  await bashCompletesList(EVAL.bash, paths);
  if (!zshMissing) await zshCompletesNothing(paths);
});
