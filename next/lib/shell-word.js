/**
 * shell-word.js — a text as one POSIX shell word (carried from `shellWord` of
 * `src/hooks/bash-guard.js`). The Bash guard hook puts the paths of its
 * messages through it, and the `claude` adapter the script path of the hook's
 * command (F-154 D7).
 */

/**
 * `text` as one shell word: as is when it has only characters that the shell
 * leaves alone, else single-quoted (`'` as `'\''`), so that a command line
 * holding it runs as written whatever the text is.
 * @param {string} text
 * @returns {string}
 */
export function shellWord(text) {
  return /^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;
}
