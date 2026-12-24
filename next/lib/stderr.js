/**
 * stderr.js — the progress and warning lines of `lib/` (F-135 D4).
 *
 * Copied from `info` and `warn` in `src/config.js`. `bl` follows the standard
 * Unix split, its stream policy:
 *
 * - **stdout** carries the answer to the caller's question: paths, IDs, tables,
 *   JSON. A caller can pipe it.
 * - **stderr** carries progress, status, warnings and explanatory output.
 * - **The exit code** is non-zero on error, and the error message goes to stderr.
 *
 * Every `lib/` module that writes a progress or warning line imports these two
 * helpers.
 */

/**
 * `text` as one line: a control character (a newline) or a Unicode line
 * separator is escaped as JSON escapes it, and as `\uXXXX` where JSON leaves it
 * as it is (DEL, the C1 controls such as NEL, U+2028, U+2029). For a line on
 * stderr that holds a name or a message from outside, such as a path.
 *
 * @param {string} text
 * @returns {string}
 */
export const oneLine = (text) =>
  text.replace(/[\p{Cc}\u2028\u2029]/gu, (c) => {
    const json = JSON.stringify(c).slice(1, -1);
    return json !== c ? json : `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`;
  });

/**
 * Write the arguments, joined by spaces, as one line on stderr.
 *
 * @param {...unknown} a  each is written as `String(x ?? '')`
 */
export const info = (...a) => process.stderr.write(a.map((x) => String(x ?? '')).join(' ') + '\n');

/**
 * Write the arguments, joined by spaces, as one `warning: ` line on stderr.
 *
 * @param {...unknown} a  each is written as `String(x ?? '')`
 */
export const warn = (...a) => process.stderr.write('warning: ' + a.map((x) => String(x ?? '')).join(' ') + '\n');

/**
 * `warn`, for a warning about an action that already happened, such as a
 * commit that moved `main` (F-221): a line that cannot be written is lost,
 * and the caller's result stands.
 *
 * @param {...unknown} a  as `warn` takes them
 */
export const tryWarn = (...a) => {
  try {
    warn(...a);
  } catch {
    // stderr is closed or broken: the action still happened.
  }
};
