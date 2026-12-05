/**
 * command-output.js — the evidence of a failed command in `change.md`
 * (F-143 D5; history.md, "Evidence goes in `change.md` as a summary").
 *
 * `tail` and `outputParts` are carried from `src/command-output.js`, and the
 * fence helpers `fenced` and `codeSpan` from `src/escalation.js` (D-489).
 * `failureSummary` is the one writer of a failed command's block: the `test`
 * step's failing test command and the `open_pr` step's refusing pre-push hook
 * call it. The full output is not in the block: it stays on `bl`'s stderr and
 * in the command history.
 *
 * Pure: no I/O.
 */

import { EXCERPT_MAX_LINES, failureExcerpt, NO_MARKERS } from './test-excerpt.js';

/** A fence longer than any backtick run in `text`, so the text cannot close it. */
export function fenced(text, lang = 'text') {
  const s = String(text ?? '');
  const longest = Math.max(2, ...(s.match(/`+/g) ?? []).map((m) => m.length));
  const f = '`'.repeat(longest + 1);
  return `${f}${lang}\n${s}\n${f}`;
}

/** `text` as an inline code span, its fence longer than any backtick run inside. */
export function codeSpan(text) {
  const s = String(text ?? '');
  const fence = '`'.repeat(Math.max(0, ...(s.match(/`+/g) ?? []).map((m) => m.length)) + 1);
  return fence.length > 1 ? `${fence} ${s} ${fence}` : `${fence}${s}${fence}`;
}

/**
 * The last `n` lines of `text`, trailing blanks dropped.
 * @param {unknown} text
 * @param {number} n
 */
export function tail(text, n) {
  const lines = String(text ?? '')
    .replace(/\s+$/, '')
    .split('\n');
  return lines.slice(Math.max(0, lines.length - n)).join('\n');
}

/**
 * The failure excerpt and the last `lines` lines of a failed command's
 * output, trailing whitespace dropped first.
 * @param {unknown} output
 * @param {number} lines
 */
export function outputParts(output, lines) {
  const shown = String(output ?? '').replace(/\s+$/, '');
  return { excerpt: failureExcerpt(shown), tail: tail(shown, lines) };
}

/**
 * The `change.md` block of a failed command: a `## <box>: <repo>` heading,
 * the command and its exit status, the failure excerpt when a marker matched,
 * and the last `EXCERPT_MAX_LINES` lines of the output.
 * @param {{ box: string, repo: string, command: string, code: number, output: string }} failed
 *   `box` the box path, `command` the command as the configuration writes it
 * @returns {string}
 */
export function failureSummary({ box, repo, command, code, output }) {
  const { excerpt, tail: last } = outputParts(output, EXCERPT_MAX_LINES);
  return [
    `## ${box}: ${repo}`,
    `The command ${codeSpan(command)} exited ${code}.`,
    ...(excerpt === NO_MARKERS ? [] : [`Failure excerpt:\n\n${fenced(excerpt)}`]),
    `Last ${EXCERPT_MAX_LINES} lines:\n\n${fenced(last)}`,
  ].join('\n\n');
}
