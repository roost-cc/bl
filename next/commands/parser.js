/**
 * parser.js — bl's `argparse` parser, and the exit of a parse that ends without a run
 * (F-138 D3).
 *
 * It imports only `argparse`. So a program that parses its arguments before it needs the
 * configuration, as `bl-complete --shell` does (S-2178), loads no other code of bl.
 */

import { ArgumentParser } from 'argparse';

/**
 * @typedef {object} Exit  a command that ends without a run: help, or an error
 * @property {number} status  the exit code
 * @property {string} stdout  the text for stdout
 * @property {string} stderr  the text for stderr
 */

/** How `Parser` ends a parse in place of `process.exit`. */
export class ParserExit extends Error {
  /** @param {Exit} exit */
  constructor(exit) {
    super('argparse exit');
    this.exit = exit;
  }
}

/**
 * `ArgumentParser` that throws `ParserExit` where `argparse` writes and exits,
 * so that the caller writes the text and gives the exit code. The op schema
 * gate test parses each mock's `argv` with it.
 */
export class Parser extends ArgumentParser {
  /**
   * The words that the last parse left over. `argparse` gives a parser's own
   * words first, then those of its subparser, so `dispatch` reads which parser
   * left each one.
   * @type {string[]}
   */
  leftOver = [];

  parse_known_args(args, namespace) {
    const [parsed, extras] = super.parse_known_args(args, namespace);
    this.leftOver = extras;
    return [parsed, extras];
  }

  print_help() {
    throw new ParserExit({ status: 0, stdout: this.format_help(), stderr: '' });
  }

  exit(status = 0, message = '') {
    throw new ParserExit({ status, stdout: '', stderr: message });
  }

  error(message) {
    throw new ParserExit({ status: 2, stdout: '', stderr: `${this.format_usage()}${this.prog}: error: ${message}\n` });
  }
}

/**
 * Write the text of `exit` to stdout and stderr.
 * @param {Exit} exit
 * @returns {number} its exit code
 */
export function writeExit({ status, stdout, stderr }) {
  process.stdout.write(stdout);
  process.stderr.write(stderr);
  return status;
}
