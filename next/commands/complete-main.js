/**
 * complete-main.js — the process start of `bl-complete` (F-171 Decision A1; S-2178).
 *
 * `bl-complete --shell <shell>` prints the completion script of that shell, the file
 * `next/completions/bl.<shell>`. A person installs completion with
 * `eval "$(bl-complete --shell <shell>)"` in the shell's rc file. Every new shell runs that
 * line, in any directory. So `--shell` starts on no backlog, and this module imports only the
 * parser: a call for candidates, `[--describe] -- <words before the cursor> <current word>`,
 * loads `complete.js` when it runs.
 *
 * A usage error, such as a shell with no script, is said on stderr with exit 2. The call of
 * the shell scripts cannot make one, because its words follow `--`.
 */

import { readFileSync } from 'fs';
import { Parser, ParserExit, writeExit } from './parser.js';

/** `next/completions/`: the completion script of each shell of `SHELLS`, as `bl.<shell>`. */
const COMPLETIONS = new URL('../completions/', import.meta.url);
export const SHELLS = ['bash', 'zsh'];

/**
 * Run `bl-complete`: `[--describe] -- <words before the cursor> <current word>`, or
 * `--shell <shell>`, which prints that shell's completion script whatever else is given.
 * @param {string[]} argv  the arguments after the program name
 * @param {Parameters<typeof import('./complete.js').complete>[1]} [options]  as `complete`'s
 * @returns {Promise<number>} the exit code: 0; 2 with argparse's message on a usage error; or
 *   1 on any error of the candidates, with nothing printed
 */
export async function main(argv, options) {
  const parser = new Parser({ prog: 'bl-complete' });
  parser.add_argument('--describe', { action: 'store_true', help: 'print word:description pairs' });
  parser.add_argument('--shell', { choices: SHELLS, help: 'print the completion script of this shell' });
  parser.add_argument('words', { nargs: '*', help: 'the words before the cursor, then the current word' });
  // An option may stand between two words, so the words before `--` are parsed intermixed. The
  // intermixed parse reads options after `--` too, so the words after it join unparsed.
  const end = argv.indexOf('--');
  const [before, after] = end < 0 ? [argv, []] : [argv.slice(0, end), argv.slice(end + 1)];
  let describe, shell, words;
  try {
    ({ describe, shell, words } = parser.parse_intermixed_args(before));
  } catch (error) {
    if (error instanceof ParserExit) return writeExit(error.exit);
    throw error;
  }
  words = [...words, ...after];
  if (shell !== undefined) {
    process.stdout.write(readFileSync(new URL(`bl.${shell}`, COMPLETIONS), 'utf8'));
    return 0;
  }
  const { complete } = await import('./complete.js');
  return complete({ describe, words }, options);
}
