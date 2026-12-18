/**
 * conflict-marker.js — the one definition of a git conflict marker line (F-183, F-226 D9).
 *
 * A marker line is `<<<<<<<` or `>>>>>>>`, the seven characters followed by a space or the line
 * end. git writes all three markers for every conflict, so the `=======` line, which a Markdown
 * heading underline can be, is not needed. A marker inside a line is no marker.
 */

const MARKER = '(<{7}|>{7})( |$)';

/** A text with a conflict marker line. */
export const MARKER_LINE = new RegExp(`^${MARKER}`, 'm');

/** A `git diff -U0` text that adds a conflict marker line: a `+` and then the marker. */
export const ADDED_MARKER_LINE = new RegExp(`^\\+${MARKER}`, 'm');
