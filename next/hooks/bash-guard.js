#!/usr/bin/env node
/**
 * bash-guard.js — the Bash guard hook (F-154 D7, Decision A5; carried from
 * `src/hooks/bash-guard.js`, D-486). Claude Code runs it before each Bash call
 * of a headless `claude` or `local` session, which the adapter starts with
 * `--settings` naming this script (`next/adapters/claude.js`). Nothing is
 * written to `~/.claude/`, and an interactive session runs no guard.
 *
 * It denies the Bash command shapes that a headless session can never get
 * approved, with a message that says what to do instead. The rules
 * (`checkCommand`), in the order their messages are given:
 *
 *   - `cd`: `cd <dir>` and then another command;
 *   - `cd-git`: `cd <dir>` and then `git`;
 *   - `env-prefix`: a bare `VAR=val cmd`;
 *   - `shell-construct`: a shell variable assigned and then used
 *     (`W=…; git -C $W …`), a `for`, `while` or `until` loop, or a `$(…)` or
 *     backtick command substitution;
 *   - `backlog-commit`: a `git commit` that uses the backlog's index
 *     (`git -C <backlog> commit …`, or `git commit …` in the backlog) with no
 *     pathspec, or with `-a` / `--all` or `-i` / `--include`. The backlog's
 *     index is shared by every session, so such a commit takes along what
 *     others have staged. "Uses the backlog's index" means that the Git
 *     directory the command selects (`--git-dir`, else found from its
 *     directory as git does) is the backlog's own, read from disk;
 *   - `docker`: `docker restart|stop|start|exec|inspect|run|kill|rm …`, also
 *     as `docker container <verb>`.
 *
 * The `cd-git`, `backlog-commit` and `docker` rules see a
 * command past its wrappers (`unwrap`: `VAR=val`, `env`, `command`, `exec`,
 * `nohup`), so `env git commit` is a `git commit`, and a `GIT_DIR` that a
 * wrapper sets (and no later `env -u` or `env -i` clears) selects the Git
 * directory as `--git-dir` does. `env -C` moves the command's directory, and
 * `env -S` splits its string into the command's words.
 *
 * Three rules rewrite a hit, not deny it, when they can do so with
 * confidence. The hook tries them in this order (`REWRITES`, S-1896):
 *
 *   1. `shell-construct`: a variable that a segment of its own assigns a
 *      literal value (`W=/abs/path;`) and later segments read is written in
 *      place of each read, and the assignment is dropped (`inlineVariables`).
 *      It comes first, so that `cd $W` becomes a `cd` that rule 3 can follow.
 *   2. `env-prefix`: `env ` is written before each `VAR=val cmd`
 *      (`prefixEnv`).
 *   3. `cd-git`: a command that is only `cd <dir>` and then git commands, with
 *      at most a filter such as `head -5` after a pipe (`rewriteCdGit`): each
 *      git command, also one after a pipe, becomes `git -C <dir> …` with
 *      `<dir>` absolute.
 *
 * The hook returns the rewritten command as `updatedInput` with no permission
 * decision. Claude Code then checks it against its normal permission rules,
 * which allow `env` and `git -C <dir>` for the session's directories, and runs
 * it. Claude Code asks for every `cd` and then git, and a headless session
 * cannot answer; only a hook removes that prompt. The rules then check the
 * rewritten command, and a rule it breaks (`cd`, `backlog-commit`) denies it
 * with that rule's message only. A wrong rewrite runs a command that the agent
 * did not mean, so each rewrite errs towards the deny: it gives null for every
 * shape that it cannot rewrite with confidence, and its rule then denies.
 *
 * Known risks, accepted (S-1896): `env cmd` runs the program `cmd`, never a
 * shell function or alias of that name. The hook's environment can differ
 * from the session shell's when a shell profile exports a variable;
 * `inlineVariables` checks the hook's environment. A shell function that the
 * session defined and the command calls can change an inlined variable
 * unseen.
 *
 * Known risk, accepted (S-1880): the rewrite and the `cd` tracking resolve a
 * relative `<dir>` against the session's directory. If the shell sets
 * `CDPATH`, `cd sub` can go to `<CDPATH entry>/sub` instead, and the rewrite
 * then names another directory. The hook cannot read `CDPATH` reliably,
 * because a shell profile can set it without exporting it. `CDPATH` is not
 * set on the workstation. A `<dir>` that starts with `/`, `./` or `../` is
 * safe, because the shell does not search `CDPATH` for it.
 *
 * A rule's message is the backlog's partial `guard-<rule>` (`readPartial`, the
 * operator's over the shop's), rendered with `roost_dir` (the backlog's
 * parent) and `backlog_dir` as shell words. A rule with no partial allows, so
 * the docker rule works only where the shop gives `guard-docker`.
 *
 * The parser tracks quoting, heredoc bodies and comments, and when it cannot
 * make sense of a command it allows it. A missed shape costs one ordinary
 * permission denial; a false positive blocks a command that works, so every
 * rule errs towards allowing. For the same reason a failure of the script (a
 * bad stdin, no `BL_BACKLOG_DIR`, a throw) allows, with one line on stderr.
 */

import { existsSync, readFileSync, statSync } from 'fs';
import { dirname, isAbsolute, join, resolve } from 'path';
import { fileURLToPath } from 'url';
import { operatorDir } from '../config/files.js';
import { readPartial } from '../config/load.js';
import { render } from '../config/template.js';
import { isWithin, realOrResolved } from '../lib/real-path.js';
import { shellWord } from '../lib/shell-word.js';
import { warn } from '../lib/stderr.js';
import { SHELL_BUILTINS, SHELL_RESERVED_WORDS, SHELL_VARIABLES } from './shell-names.js';

/** The rules, in the order their messages are given (D7). */
export const RULES = Object.freeze(['cd', 'cd-git', 'env-prefix', 'shell-construct', 'backlog-commit', 'docker']);

/**
 * The separators after which the next command runs in the same shell, once
 * this one ends: a `cd` moves its directory, an assignment sets its variables.
 */
const SEQUENCE_SEPARATORS = new Set(['&&', ';', '\n']);

const DOCKER_VERBS = new Set(['restart', 'stop', 'start', 'exec', 'inspect', 'run', 'kill', 'rm']);

const LOOP_KEYWORDS = new Set(['for', 'while', 'until']);

const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=/;

/** Git global options whose value may be the next word. */
const GIT_VALUE_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env']);

/** `git commit` long options whose value may be the next word. */
const COMMIT_VALUE_LONG = new Set([
  '--message',
  '--file',
  '--author',
  '--date',
  '--template',
  '--reuse-message',
  '--reedit-message',
  '--fixup',
  '--squash',
  '--cleanup',
  '--trailer',
  '--pathspec-from-file',
]);

/** `git commit` short options that take a value (attached or the next word). */
const COMMIT_VALUE_SHORT = new Set(['m', 'F', 'C', 'c', 't']);

/** `git commit` short options whose optional value can only be attached. */
const COMMIT_OPTIONAL_SHORT = new Set(['S', 'u']);

/** A redirection word: `>f`, `2>&1`, `>>f`, `<f`, `&>f`, `<<`. */
const REDIRECT = /^(\d*(>>|>\||>&|>|<<<|<&|<)|&>>|&>)/;

/**
 * True for a redirection word that goes on with a `!` or a `|`: zsh reads
 * `>!`, `>>|`, `>>!`, `&>!` and `&>|` as one redirection, bash as another
 * thing (a file named `!`, a pipe).
 * @param {string} w  the source text of a word
 */
const zshRedirect = (w) => /^[!|]/.test(w.slice(REDIRECT.exec(w)?.[0].length ?? w.length));

/**
 * Split a shell command into simple commands. Returns `null` when the command
 * cannot be parsed confidently (unterminated quote, unterminated heredoc…).
 *
 * Each segment is `{ words: string[], raw: string[], sep: string, start?: number }`:
 * `words` are the unquoted word texts, `raw` the source text of each word
 * (quotes kept, so `"A=b"` is not mistaken for an assignment), `sep` the
 * operator that ended the segment (`&&`, `||`, `;`, `|`, `&`, `\n`, or `""` at
 * the end), and `start` the offset of its first word (undefined when it has
 * none).
 *
 * Also reports every command substitution (`$(` or a backtick outside single
 * quotes) and every `$NAME` / `${NAME}` reference (and `$?`, as the name
 * `?`) outside single quotes, with the index of the segment it occurs in, the
 * offsets of its `$` (`at`) and
 * just past its end (`end`, past the `}` of `${NAME}`), and `plain`: true for
 * a `$NAME` or `${NAME}` that its value can replace as it is.
 *
 * @param {string} src
 * @returns {{ segments: {words: string[], raw: string[], sep: string, start?: number}[],
 *             substitutions: number,
 *             refs: {name: string, seg: number, at: number, end: number, plain: boolean}[] } | null}
 */
function parseShell(src) {
  const segments = [];
  const refs = [];
  let substitutions = 0;
  let words = [];
  let raw = [];
  let start; // the offset of the segment's first word
  let word = null; // current word text, or null when between words
  let wordRaw = '';
  let pendingHeredocs = []; // delimiters whose bodies start at the next newline
  let i = 0;
  const n = src.length;

  const startWord = () => {
    if (word === null) {
      if (words.length === 0) start = i;
      word = '';
      wordRaw = '';
    }
  };
  const endWord = () => {
    if (word !== null) {
      words.push(word);
      raw.push(wordRaw);
      word = null;
      wordRaw = '';
    }
  };
  const endSegment = (sep) => {
    endWord();
    if (words.length > 0 || sep !== '\n') {
      segments.push({ words, raw, sep, start });
    }
    words = [];
    raw = [];
    start = undefined;
  };
  const noteDollar = (at, quoted = false) => {
    // `src[at]` is `$`. Records a substitution or a variable reference.
    const next = src[at + 1];
    if (next === '(') {
      if (src[at + 2] !== '(') substitutions++; // `$((` is arithmetic
      return;
    }
    // `${#X}` and `${!X}` read X too; only `$X` and `${X}` are plain. `$?` is a ref named `?`.
    const m = /^\{([#!]?)([A-Za-z_][A-Za-z0-9_]*|\?)(\}?)|^([A-Za-z_][A-Za-z0-9_]*|\?)/.exec(src.slice(at + 1));
    if (!m) return;
    const end = at + 1 + m[0].length;
    // After a bare `$X`, zsh reads `[` as a subscript and `:` as a modifier (`$X:h`), and bash
    // reads `{` as a brace expansion before it expands `$X` (`$X{a,b}` is `$Xa $Xb`). After any
    // ref, a `=` can make an assignment of the value (`$X=1 cmd`). Unquoted, bash expands a `~`
    // or a brace before the ref in its word first (`~$X`, `{1..$X}`); `${…}` is no brace.
    const before = quoted ? '' : wordRaw.replace(/\$\{[^}]*\}/g, '');
    const plain =
      (m[4] !== undefined ? !/[[:{]/.test(src[end] ?? '') : m[1] === '' && m[3] === '}') &&
      src[end] !== '=' &&
      !/[~{]/.test(before);
    refs.push({ name: m[2] ?? m[4], seg: segments.length, at, end, plain });
  };
  const skipHeredocBodies = () => {
    // `i` points just past a newline. Consume each pending heredoc body.
    for (const { delim, stripTabs } of pendingHeredocs) {
      for (;;) {
        if (i >= n) return false; // unterminated heredoc
        let end = src.indexOf('\n', i);
        if (end < 0) end = n;
        let line = src.slice(i, end);
        if (stripTabs) line = line.replace(/^\t+/, '');
        i = end + 1;
        if (line === delim) break;
      }
    }
    pendingHeredocs = [];
    return true;
  };

  while (i < n) {
    const c = src[i];

    if (c === '\\') {
      startWord();
      if (src[i + 1] === '\n') {
        i += 2; // line continuation
        continue;
      }
      word += src[i + 1] ?? '';
      wordRaw += src.slice(i, i + 2);
      i += 2;
      continue;
    }

    if (c === "'") {
      const end = src.indexOf("'", i + 1);
      if (end < 0) return null;
      startWord();
      word += src.slice(i + 1, end);
      wordRaw += src.slice(i, end + 1);
      i = end + 1;
      continue;
    }

    if (c === '"') {
      startWord();
      let j = i + 1;
      let text = '';
      for (;;) {
        if (j >= n) return null;
        const d = src[j];
        if (d === '"') break;
        if (d === '\\' && j + 1 < n) {
          text += src[j + 1];
          j += 2;
          continue;
        }
        if (d === '`') substitutions++;
        if (d === '$') noteDollar(j, true);
        text += d;
        j++;
      }
      word += text;
      wordRaw += src.slice(i, j + 1);
      i = j + 1;
      continue;
    }

    if (c === '`') {
      substitutions++;
      const end = src.indexOf('`', i + 1);
      if (end < 0) return null;
      startWord();
      word += src.slice(i, end + 1);
      wordRaw += src.slice(i, end + 1);
      i = end + 1;
      continue;
    }

    // ANSI-C quoting: `$'…'`, where a `\` escapes the next character, also a `'`.
    if (c === '$' && src[i + 1] === "'") {
      let j = i + 2;
      while (j < n && src[j] !== "'") j += src[j] === '\\' ? 2 : 1;
      if (j >= n) return null;
      startWord();
      word += src.slice(i + 2, j);
      wordRaw += src.slice(i, j + 1);
      i = j + 1;
      continue;
    }

    if (c === '$') {
      noteDollar(i);
      startWord();
      word += c;
      wordRaw += c;
      i++;
      continue;
    }

    if (c === '#' && word === null) {
      const end = src.indexOf('\n', i);
      i = end < 0 ? n : end; // comment runs to end of line
      continue;
    }

    if (c === '\n') {
      endSegment('\n');
      i++;
      if (pendingHeredocs.length > 0 && !skipHeredocBodies()) return null;
      continue;
    }

    if (c === ' ' || c === '\t') {
      endWord();
      i++;
      continue;
    }

    // The second and third `<` of a here-string `<<<` are no heredoc.
    if (c === '<' && src[i + 1] === '<' && src[i + 2] !== '<' && src[i - 1] !== '<') {
      // Heredoc: `<<DELIM`, `<<-DELIM`, `<<'DELIM'`, `<<"DELIM"`.
      endWord();
      let j = i + 2;
      const stripTabs = src[j] === '-';
      if (stripTabs) j++;
      while (src[j] === ' ' || src[j] === '\t') j++;
      const m = /^(['"]?)([A-Za-z0-9_.-]+)\1/.exec(src.slice(j));
      if (!m) return null;
      pendingHeredocs.push({ delim: m[2], stripTabs });
      if (words.length === 0) start = i;
      words.push('<<');
      raw.push('<<');
      i = j + m[0].length;
      continue;
    }

    if (c === '&' || c === '|' || c === ';') {
      const prev = wordRaw.slice(-1);
      // Redirections: `2>&1`, `>&2`, `<&0`, `&>file`, `&>>file`.
      if (c === '&' && word !== null && (prev === '>' || prev === '<')) {
        word += c;
        wordRaw += c;
        i++;
        continue;
      }
      // Noclobber override: `>|file`, and zsh's `>&|file`.
      if (c === '|' && word !== null && (prev === '>' || wordRaw.endsWith('>&'))) {
        word += c;
        wordRaw += c;
        i++;
        continue;
      }
      if (c === '&' && src[i + 1] === '>') {
        startWord();
        word += c;
        wordRaw += c;
        i++;
        continue;
      }
      const two = src.slice(i, i + 2);
      if (two === '&&' || two === '||' || two === ';;' || two === '|&') {
        endSegment(two);
        i += 2;
        continue;
      }
      endSegment(c);
      i++;
      continue;
    }

    startWord();
    word += c;
    wordRaw += c;
    i++;
  }

  if (pendingHeredocs.length > 0) return null; // heredoc body never started
  endSegment('');
  return { segments, substitutions, refs };
}

/** Skip leading grouping tokens so `( for …)` and `{ cd x; …}` are seen. */
function commandWords(seg) {
  let k = 0;
  while (k < seg.raw.length && (seg.raw[k] === '(' || seg.raw[k] === '{')) k++;
  return { words: seg.words.slice(k), raw: seg.raw.slice(k) };
}

/**
 * The number of assignments (`VAR=val`) at the head of `raw`, the source text
 * of a command's words.
 * @param {string[]} raw
 */
function assignmentCount(raw) {
  let k = 0;
  while (k < raw.length && ASSIGNMENT.test(raw[k])) k++;
  return k;
}

/**
 * The indexes of the segments that only assign (`W=…`, past a grouping) a
 * variable that a later segment reads.
 * @param {{ words: string[], raw: string[] }[]} segments
 * @param {{ name: string, seg: number }[]} refs
 * @returns {number[]}
 */
function assignedThenUsed(segments, refs) {
  return segments.flatMap((seg, idx) => {
    const { raw } = commandWords(seg);
    const k = assignmentCount(raw);
    if (k === 0 || k < raw.length) return [];
    const names = raw.map((r) => ASSIGNMENT.exec(r)[1]);
    return refs.some((r) => r.seg > idx && names.includes(r.name)) ? [idx] : [];
  });
}

/**
 * True when a segment starts a heredoc. Its body sits in the source between
 * two segments, so a rewrite that drops or moves text there can lose it.
 * @param {{ raw: string[] }[]} segments
 */
const hasHeredoc = (segments) => segments.some((seg) => seg.raw.includes('<<'));

/**
 * True when `command` holds arithmetic (`$((…))`, `$[…]`): it reads and
 * assigns variables by their bare names (`$((IFS=1))`), which the parser does
 * not record.
 * @param {string} command
 */
const hasArithmetic = (command) => /\$(\(\(|\[)/.test(command);

/** The `env` short options: those that take no value, and those that take one (attached or the next word). */
const ENV_SHORT_FLAGS = new Set(['i', '0', 'v']);
const ENV_SHORT_VALUE = new Set(['u', 'C', 'S', 'a']);

/** The `env` long options, by the short option they stand for (`''`: none, and nothing the guard reads). */
const ENV_LONG = Object.freeze({
  '--ignore-environment': 'i',
  '--null': '0',
  '--debug': 'v',
  '--unset': 'u',
  '--chdir': 'C',
  '--split-string': 'S',
  '--argv0': 'a',
  '--list-signal-handling': '',
});

/** The `env` signal options, whose optional value can only be attached; they change nothing the guard reads. */
const ENV_SIGNAL = new Set(['--block-signal', '--default-signal', '--ignore-signal']);

/**
 * The `env` long option that `name` stands for: `name` itself, or the one
 * long option that it is the start of (`env` takes `--chd` for `--chdir`).
 * Undefined when it is no option or the start of several.
 * @param {string} name
 */
function envLong(name) {
  const all = [...Object.keys(ENV_LONG), ...ENV_SIGNAL];
  if (all.includes(name)) return name;
  const starts = all.filter((o) => o.startsWith(name));
  return starts.length === 1 ? starts[0] : undefined;
}

/**
 * The command that `words` runs, past its wrappers: leading assignments
 * (`VAR=val`), `env` with its options and assignments, `command -p`, `exec`
 * with `-c`, `-l` or `-a <name>`, and `nohup`. `assigned` holds the variables
 * that the assignments set (`GIT_DIR`), less those that `env -u` or `env -i`
 * then clears. `dir` is the directory the command runs in: `dir` moved by
 * each `env -C`, or undefined when a relative `-C` starts from an unknown
 * directory. `env -S <string>` splits the string into words, as `env` does,
 * and reads on. A wrapper option that the guard cannot follow (an unknown
 * `env` option, an `env -S` string with a shell operator, `command -v`)
 * gives the words unchanged, which no rule matches, so the command is allowed.
 * @param {{ words: string[], raw: string[] }} command
 * @param {string} [dir]  the directory the command starts in
 * @returns {{ words: string[], raw: string[], assigned: Record<string, string>, dir: string | undefined }}
 */
function unwrap({ words, raw }, dir) {
  /** @type {Record<string, string>} */
  const assigned = {};
  const unchanged = { words, raw, assigned: {}, dir };
  let k = 0;
  /**
   * Apply the `env` option `name` (its short letter) with its `value`.
   * @returns {boolean} false when the guard cannot follow it
   */
  const envOption = (name, value) => {
    if (name === 'i') {
      for (const v of Object.keys(assigned)) delete assigned[v];
    } else if (name === 'u') {
      delete assigned[value];
    } else if (name === 'C') {
      dir = isAbsolute(value) ? value : dir && resolve(dir, value);
    } else if (name === 'S') {
      const split = parseShell(value);
      if (!split || split.segments.length !== 1) return false;
      words = [...words.slice(0, k), ...split.segments[0].words, ...words.slice(k)];
      raw = [...raw.slice(0, k), ...split.segments[0].raw, ...raw.slice(k)];
    }
    return true;
  };
  for (;;) {
    for (let m; k < raw.length && (m = ASSIGNMENT.exec(raw[k])); k++) {
      assigned[m[1]] = words[k].slice(m[1].length + 1);
    }
    const w = raw[k];
    if (w === 'env') {
      for (k++; k < words.length && words[k].startsWith('-');) {
        const opt = words[k++];
        if (opt === '--') break;
        if (opt === '-') {
          envOption('i');
        } else if (opt.startsWith('--')) {
          const eq = opt.indexOf('=');
          const long = envLong(eq < 0 ? opt : opt.slice(0, eq));
          if (long === undefined) return unchanged;
          if (ENV_SIGNAL.has(long)) continue;
          const name = ENV_LONG[long];
          if (!ENV_SHORT_VALUE.has(name)) {
            if (eq >= 0) return unchanged;
            envOption(name);
            continue;
          }
          const value = eq < 0 ? words[k++] : opt.slice(eq + 1);
          if (value === undefined || !envOption(name, value)) return unchanged;
        } else {
          // A short cluster (`-iu GIT_DIR`, `-vC<dir>`): a value option takes the rest of the word, else the next one.
          for (let c = 1; c < opt.length; c++) {
            const name = opt[c];
            if (ENV_SHORT_VALUE.has(name)) {
              const value = c + 1 < opt.length ? opt.slice(c + 1) : words[k++];
              if (value === undefined || !envOption(name, value)) return unchanged;
              break;
            }
            if (!ENV_SHORT_FLAGS.has(name)) return unchanged;
            envOption(name);
          }
        }
      }
    } else if (w === 'command') {
      for (k++; words[k] === '-p'; k++);
      if (words[k]?.startsWith('-')) return unchanged;
    } else if (w === 'exec') {
      for (k++; k < words.length && words[k].startsWith('-'); k++) {
        if (words[k] === '-a') k++;
        else if (!/^-[cl]+$/.test(words[k])) return unchanged;
      }
    } else if (w === 'nohup') {
      k++;
    } else {
      return { words: words.slice(k), raw: raw.slice(k), assigned, dir };
    }
  }
}

/**
 * Drop redirections (and a detached redirection's target) from `words`.
 * `raw` is each word's source text: a quoted `"<msg>"` is a word, not a
 * redirection.
 */
function withoutRedirects(words, raw = words) {
  const out = [];
  for (let k = 0; k < words.length; k++) {
    const w = raw[k] ?? words[k];
    if (w === '<<') continue; // heredoc: the parser keeps no delimiter word
    const m = REDIRECT.exec(w);
    if (!m) {
      out.push(words[k]);
      continue;
    }
    // `2>&1` and `>f` carry their target; a bare `>` takes the next word.
    if (m[0] === w && !w.endsWith('&')) k++;
  }
  return out;
}

/**
 * The working directory of a `git …` command, the Git directory it names
 * with `--git-dir` (if any) and the words after its verb, or null when it is
 * not a git command or its directory can't be known. `-C` moves the working
 * directory (cumulatively); the last `--git-dir` picks the repository,
 * resolved against the final directory. `--work-tree` alone does not change
 * the repository: git still finds it from the working directory. A `GIT_DIR`
 * that the command's wrappers set (`unwrap`) counts as a first `--git-dir`.
 *
 * @param {string[]} words
 * @param {string[]} raw  each word's source text
 * @param {string | undefined} cwd
 * @param {string} [gitDirVar]  the `GIT_DIR` that the command sets
 * @returns {{ dir: string, gitDir?: string, verb: string, args: string[], rawArgs: string[] } | null}
 */
function gitInvocation(words, raw, cwd, gitDirVar) {
  if (words[0] !== 'git') return null;
  let dir = cwd;
  let gitDir = gitDirVar;
  let k = 1;
  while (k < words.length && words[k].startsWith('-')) {
    const w = words[k];
    if (w === '-C') {
      const to = words[k + 1];
      if (to === undefined) return null;
      if (isAbsolute(to)) dir = to;
      else if (dir) dir = resolve(dir, to);
      else return null;
      k += 2;
    } else if (w === '--git-dir') {
      gitDir = words[k + 1];
      if (gitDir === undefined) return null;
      k += 2;
    } else if (w.startsWith('--git-dir=')) {
      gitDir = w.slice('--git-dir='.length);
      k++;
    } else if (GIT_VALUE_OPTS.has(w)) {
      k += 2;
    } else {
      k++;
    }
  }
  if (!dir && gitDir !== undefined && isAbsolute(gitDir)) dir = gitDir;
  if (!dir || k >= words.length) return null;
  return {
    dir: resolve(dir),
    gitDir: gitDir === undefined ? undefined : resolve(dir, gitDir),
    verb: words[k],
    args: words.slice(k + 1),
    rawArgs: raw.slice(k + 1),
  };
}

/**
 * True when `git commit <args>` commits the whole index: no pathspec,
 * `-a` / `--all`, or `-i` / `--include` (which commits the paths on top of
 * what is staged). A `--pathspec-from-file` counts as a pathspec.
 *
 * @param {string[]} args  the words after `commit`
 * @param {string[]} [rawArgs]  their source text, quotes kept
 */
export function commitTakesWholeIndex(args, rawArgs = args) {
  const words = withoutRedirects(args, rawArgs);
  let pathspec = false;
  for (let k = 0; k < words.length; k++) {
    const w = words[k];
    if (w === '--') {
      if (k + 1 < words.length) pathspec = true;
      break;
    }
    if (w === '-a' || w === '--all' || w === '-i' || w === '--include') {
      return true;
    }
    if (w.startsWith('--')) {
      const eq = w.indexOf('=');
      const name = eq === -1 ? w : w.slice(0, eq);
      if (name === '--pathspec-from-file') pathspec = true;
      if (eq === -1 && COMMIT_VALUE_LONG.has(name)) k++;
      continue;
    }
    if (w.startsWith('-') && w !== '-') {
      // A short cluster (`-am`, `-qam`, `-im`): `a` and `i` count until a
      // value option takes the rest of the word (`-ma` is the message "a").
      for (let c = 1; c < w.length; c++) {
        const ch = w[c];
        if (ch === 'a' || ch === 'i') return true;
        if (COMMIT_OPTIONAL_SHORT.has(ch)) break;
        if (COMMIT_VALUE_SHORT.has(ch)) {
          if (c === w.length - 1) k++; // the value is the next word
          break;
        }
      }
      continue;
    }
    pathspec = true;
  }
  return !pathspec;
}

/** True when `path` holds a Git directory (a `HEAD`, and objects or a linked worktree's `commondir`). */
function isGitDir(path) {
  return existsSync(join(path, 'HEAD')) && (existsSync(join(path, 'objects')) || existsSync(join(path, 'commondir')));
}

/**
 * The Git directory `path` stands for: `path` itself when it is a directory,
 * where its `gitdir:` line points when it is a file (a linked worktree's or
 * a submodule's `.git`), or null when it does not exist.
 */
function gitDirAt(path) {
  let stat;
  try {
    stat = statSync(path);
  } catch {
    return null;
  }
  if (stat.isDirectory()) return path;
  const m = /^gitdir: *(.+)$/m.exec(readFileSync(path, 'utf8'));
  return m ? resolve(dirname(path), m[1].trim()) : null;
}

/**
 * The Git directory git finds from `dir`: in each directory up from it, a
 * `.git` (directory or `gitdir:` file), else the directory itself when it is
 * a Git directory (a bare repository, or inside `.git`). Null when there is
 * none on disk.
 */
function discoverGitDir(dir) {
  for (let d = dir; ; d = dirname(d)) {
    const dotGit = join(d, '.git');
    if (existsSync(dotGit) && (statSync(dotGit).isFile() || isGitDir(dotGit))) {
      return gitDirAt(dotGit);
    }
    if (isGitDir(d)) return d;
    if (d === dirname(d)) return null;
  }
}

/**
 * True when a git command commits through the backlog's index: the Git
 * directory it selects (which holds the index) is the backlog's own. When
 * neither `--git-dir` nor the filesystem names a repository, a directory
 * inside the backlog counts.
 *
 * @param {{ dir: string, gitDir?: string }} git  from `gitInvocation`
 * @param {string} backlog
 */
function usesBacklogIndex(git, backlog) {
  const own = gitDirAt(join(backlog, '.git')) ?? join(backlog, '.git');
  let selected;
  if (git.gitDir !== undefined) {
    selected = gitDirAt(git.gitDir) ?? git.gitDir;
  } else {
    selected = discoverGitDir(git.dir);
    if (!selected) return isWithin(backlog, git.dir);
  }
  return realOrResolved(selected) === realOrResolved(own);
}

/**
 * The rule of a `cd` followed by the command `next`: `cd-git` before `git`,
 * else `cd`.
 * @param {string} next  the next command's first word
 */
const cdRule = (next) => (next === 'git' ? 'cd-git' : 'cd');

/**
 * Classify a Bash command. Returns the rules it breaks, in the order of
 * `RULES`, or an empty array when the command is fine (or could not be
 * parsed). `backlog-commit` applies only when `backlogDir` is given; `cwd` is
 * the directory the command starts in (a `cd` in it moves it).
 *
 * @param {string} command
 * @param {{ backlogDir?: string, cwd?: string }} [where]
 * @returns {string[]}
 */
export function checkCommand(command, { backlogDir, cwd } = {}) {
  if (typeof command !== 'string' || !command.trim()) return [];
  const parsed = parseShell(command);
  if (!parsed) return [];
  const { segments, substitutions, refs } = parsed;
  const hits = new Set();
  const backlog = backlogDir ? resolve(backlogDir) : null;
  let dir = cwd && isAbsolute(cwd) ? cwd : undefined;

  segments.forEach((seg, idx) => {
    const { words, raw } = commandWords(seg);
    if (words.length === 0) return;
    // The command past its wrappers: `env git commit` is a git commit.
    const run = unwrap({ words, raw }, dir);

    // Follow `cd` so `cd <backlog> && git commit` is seen in the backlog.
    if (raw[0] === 'cd') {
      const to = words[1];
      if (to === undefined || to.startsWith('~') || to === '-') dir = undefined;
      else if (isAbsolute(to)) dir = to;
      else if (dir) dir = resolve(dir, to);
    }

    // A pathspec-less (or -a) git commit in the shared backlog repo.
    if (backlog) {
      const git = gitInvocation(run.words, run.raw, run.dir, run.assigned.GIT_DIR);
      if (
        git &&
        git.verb === 'commit' &&
        usesBacklogIndex(git, backlog) &&
        commitTakesWholeIndex(git.args, git.rawArgs)
      ) {
        hits.add('backlog-commit');
      }
    }

    // cd <path> followed by another command.
    if (raw[0] === 'cd' && SEQUENCE_SEPARATORS.has(seg.sep)) {
      const next = segments[idx + 1];
      const nextWords = next ? unwrap(commandWords(next)).words : [];
      if (nextWords.length > 0) hits.add(cdRule(nextWords[0]));
    }

    // Assignments at the head of the command: `VAR=val cmd`.
    const k = assignmentCount(raw);
    if (k > 0 && k < words.length) hits.add('env-prefix');

    // Loops.
    if (LOOP_KEYWORDS.has(raw[0])) hits.add('shell-construct');

    // docker <verb> / docker container <verb>.
    if (run.raw[0] === 'docker') {
      const verb = run.words[1] === 'container' ? run.words[2] : run.words[1];
      if (DOCKER_VERBS.has(verb)) hits.add('docker');
    }
  });

  // A substitution, or a `W=…` on its own that a later command uses.
  if (substitutions > 0 || assignedThenUsed(segments, refs).length > 0) hits.add('shell-construct');

  return RULES.filter((r) => hits.has(r));
}

/**
 * The source text of a word with its quoted and escaped parts taken out: the
 * part where the shell reads `<`, `>` and glob characters as such.
 * @param {string} raw
 */
const unquoted = (raw) => raw.replace(/\\.|\$'(?:\\.|[^\\'])*'|'[^']*'|"(?:\\.|[^"\\])*"/gs, '');

/**
 * True when a word of `seg` redirects to or from a relative file: the shell
 * finds that file from its own directory, which a dropped `cd` would have
 * moved. A here-string and a file-descriptor copy (`2>&1`) name no file. The
 * parser does not split a word at `<` or `>` (`diff>p.diff`), but the shell
 * does, so an unquoted `<` or `>` inside a word counts as such a redirection.
 * @param {{ words: string[], raw: string[] }} seg
 */
function redirectsRelative({ words, raw }) {
  return raw.some((w, k) => {
    const m = REDIRECT.exec(w);
    if (!m) return /[<>]/.test(unquoted(w));
    if (m[0].endsWith('<<<')) return false;
    const target = m[0] === w ? words[k + 1] : words[k].slice(m[0].length);
    if (target === undefined) return true;
    if (m[0].endsWith('&') && /^(\d+|-)$/.test(target)) return false;
    return !isAbsolute(target);
  });
}

/**
 * The commands that `rewriteCdGit` keeps after a pipe: filters of their
 * stdin, which open no file when they have short options only. `sort` is not
 * one: `sort -o<file>` writes a file.
 */
const PIPE_FILTERS = new Set(['cat', 'head', 'tail', 'uniq', 'wc']);

/**
 * True when `seg` is a command of `PIPE_FILTERS` with short options only
 * (`-5`, `-n5`, `-l`, `-`), so it reads its stdin and no file of the
 * directory. A `--long` option can name a file (`wc --files0-from -` reads
 * file names from the pipe), so it gives false.
 * @param {{ words: string[], raw: string[] }} seg
 */
function isPipeFilter({ words, raw }) {
  const [name, ...args] = withoutRedirects(words, raw);
  return PIPE_FILTERS.has(name) && args.every((w) => /^-[0-9A-Za-z]*$/.test(w));
}

/** The shell variables that a `cd` changes: `rewriteCdGit` gives null for a command that reads one. */
const CD_STATE = new Set(['PWD', 'OLDPWD', 'DIRSTACK', '_']);

/** The separators between the git commands that `rewriteCdGit` keeps, as it writes them. */
const REWRITE_SEPARATORS = Object.freeze({
  '&&': ' && ',
  '||': ' || ',
  ';': '; ',
  '\n': '\n',
  '|': ' | ',
  '|&': ' |& ',
});

/**
 * `cd <dir>` and then only git commands, rewritten with `git -C <dir>` for
 * each git command and no `cd`, or null when the command has another shape.
 * A git command after a pipe gets `-C` too; a filter after a pipe that opens
 * no file (`git log | head -5`, `isPipeFilter`) stays as it is, and any other
 * command after a pipe gives null. `<dir>` is written absolute (resolved
 * against `cwd`) as a shell word, because the allow rules `git -C <dir>` name
 * absolute directories. An unquoted glob gives null, in `<dir>` (with a brace:
 * the rewrite would quote it) and in a kept word (`*.md`: the shell expands it
 * in its own directory). Null too for a `cd` that the guard cannot follow (an
 * option, `-`, `~`, a `$`), a relative `<dir>` with no absolute `cwd`, a
 * substitution, arithmetic, a heredoc, a read of state that the dropped `cd`
 * would have changed (`CD_STATE`, `~+`, `~0`, `~-`, also inside a brace), a
 * grouping, a command that is not git, a redirection to or from a relative
 * file, and an operator other than `&&`, `||`, `;`, a newline or a pipe.
 * An unquoted `$X` in a kept word is not checked: a variable that holds a glob
 * expands in the session's directory, but only the session's environment can
 * set it.
 * @param {string} command
 * @param {string} [cwd]  the directory the command starts in
 * @returns {string | null}
 */
export function rewriteCdGit(command, cwd) {
  if (typeof command !== 'string') return null;
  const parsed = parseShell(command);
  if (!parsed || parsed.substitutions > 0) return null;
  // State that the dropped cd would have changed: `$_` is the last word of the cd.
  if (parsed.refs.some((r) => CD_STATE.has(r.name))) return null;
  if (hasArithmetic(command)) return null;
  if (hasHeredoc(parsed.segments)) return null;
  const [cd, ...rest] = parsed.segments;
  if (cd.raw.length !== 2 || cd.raw[0] !== 'cd' || !SEQUENCE_SEPARATORS.has(cd.sep)) return null;
  const dir = cd.words[1];
  if (dir.startsWith('-') || dir.startsWith('~') || cd.raw[1].includes('$')) return null;
  // An unquoted glob or brace in <dir> expands; the rewrite would quote it.
  if (/[*?[{]/.test(unquoted(cd.raw[1]))) return null;
  if (!isAbsolute(dir) && !(cwd && isAbsolute(cwd))) return null;
  const target = shellWord(isAbsolute(dir) ? dir : resolve(/** @type {string} */ (cwd), dir));
  // A trailing `;` or newline leaves an empty last segment.
  const last = rest.at(-1);
  if (last?.words.length === 0 && [';', '\n'].includes(rest.at(-2)?.sep ?? cd.sep)) rest.pop();
  if (rest.length === 0) return null;
  let out = '';
  for (const [k, seg] of rest.entries()) {
    const pipeTail = ['|', '|&'].includes((k === 0 ? cd : rest[k - 1]).sep);
    const isGit = seg.raw[0] === 'git';
    if (seg.words.length === 0 || !(isGit || (pipeTail && isPipeFilter(seg))) || redirectsRelative(seg)) return null;
    // The shell expands an unquoted glob in its own directory, and `~+`, `~0` and `~-` to $PWD and $OLDPWD,
    // which the dropped cd would have moved. A brace makes a word start after `{` or `,`.
    if (seg.raw.some((w) => /[*?[]|(^|[=:{,])~[-+0-9]/.test(unquoted(w)))) return null;
    out += (isGit ? ['git', '-C', target, ...seg.raw.slice(1)] : seg.raw).join(' ');
    if (k < rest.length - 1) {
      if (!Object.hasOwn(REWRITE_SEPARATORS, seg.sep)) return null;
      out += REWRITE_SEPARATORS[seg.sep];
    }
  }
  return out;
}

/**
 * `text` with the span `[from, to)` of each edit replaced by its `text`. The
 * edits apply from the last offset to the first, so that each offset still
 * points into the original text.
 * @param {string} text
 * @param {{ from: number, to: number, text: string }[]} edits
 */
function spliced(text, edits) {
  return [...edits]
    .sort((a, b) => b.from - a.from)
    .reduce((out, e) => out.slice(0, e.from) + e.text + out.slice(e.to), text);
}

/**
 * The values that read the same bare and quoted, in bash and in zsh:
 * `shellWord`'s safe set less `%`, `=` and `,`. A written `%1` in a
 * command's place is a job (`fg %1`), and in zsh an expanded one is not.
 * zsh expands `=cmd` at the start of a word, and a `,` inside a brace splits
 * the brace.
 */
const LITERAL = /^[A-Za-z0-9_./:@+-]+$/;

/**
 * The characters that may stand just before a read that `inlineVariables`
 * replaces, and just after it: none of them joins the value to the text
 * around it (`$USER$S`, `$N>f`, `$W\<newline>X`). A newline before a read
 * counts only when no `\` makes it a line continuation; a `\` after a read
 * counts only when it escapes a character that is no newline. After the `}`
 * of `${W}`, a letter, `_`, `$`, `:` or `,` counts too; a digit does not
 * (`${N}1>f` would give `21>f`, a redirection of descriptor 21). A `>` or
 * `<` before a read is a redirection to or from the value (`>$W/log`), but
 * a `>` or `<` after one is not allowed (`$N>f`). After `<`, a `-` is not
 * allowed either: zsh reads `<1-9>` as a glob of numbers, and `<$N-9>` as a
 * redirection.
 */
const BEFORE_READ = /^[ \t"'=/{}~(;|<>]$/;
const AFTER_READ = /^[ \t\n"'/;|)}.-]$/;
const AFTER_BRACED_READ = /^[A-Za-z_$:,]$/;

/**
 * True when the read `[at, end)` of `command` stands apart from the text
 * around it (`BEFORE_READ`, `AFTER_READ`, `AFTER_BRACED_READ`).
 * @param {string} command
 * @param {{ at: number, end: number }} read
 */
function readStandsApart(command, { at, end }) {
  const before = command[at - 1] ?? '';
  const after = command[end];
  return (
    (BEFORE_READ.test(before) || (before === '\n' && command[at - 2] !== '\\')) &&
    !(before === '<' && after === '-') &&
    (after === undefined ||
      AFTER_READ.test(after) ||
      (after === '\\' && command[end + 1] !== '\n') ||
      (command[at + 1] === '{' && AFTER_BRACED_READ.test(after)))
  );
}

/**
 * The builtins that `inlineVariables` allows in a command: none of them
 * changes a variable or an option that it does not name. Any other builtin
 * (`set -a`, `.`, `source`, `export`, `eval`) gives null, also `printf` and
 * `print`, whose `-v` can come from a read (`printf $O :`) or an ANSI-C
 * string.
 */
const INLINE_BUILTINS = new Set(['cd', 'echo', 'pwd', 'test', '[', 'true', 'false', ':']);

/** A command word that the shell reads as it is written: no quote, escape, expansion or `=`. */
const PLAIN_COMMAND = /^([A-Za-z0-9_./+-]+|\[|:)$/;

/**
 * True when the segment `seg` lets `inlineVariables` drop an assignment of
 * the command: it holds nothing that can run in the background, open a
 * group, a compound command, a function body or a subshell, or change a
 * variable or a shell option that `inlineVariables` does not see. Refused by
 * default: the segment may end only with a separator other than `&`, have no
 * unquoted `(`, `)`, `{` or `}` (`${…}` is none), assign no name of
 * `SHELL_VARIABLES`, have no zsh redirection that bash reads otherwise
 * (`zshRedirect`: `>! x`, `>>| x`), and its command word (past assignments
 * and redirections) must be `PLAIN_COMMAND`, and either no builtin or
 * reserved word or one of `INLINE_BUILTINS`.
 * @param {{ words: string[], raw: string[], sep: string }} seg
 */
function inlineKeeps(seg) {
  if (seg.sep === '&') return false;
  if (seg.raw.some((w) => /[(){}]/.test(unquoted(w).replace(/\$\{[^}]*\}/g, '')))) return false;
  if (seg.raw.some(zshRedirect)) return false;
  const raw = withoutRedirects(seg.raw, seg.raw);
  const k = assignmentCount(raw);
  if (raw.slice(0, k).some((w) => SHELL_VARIABLES.has(/** @type {RegExpExecArray} */ (ASSIGNMENT.exec(w))[1]))) {
    return false;
  }
  if (k === raw.length) return true;
  const name = raw[k];
  return PLAIN_COMMAND.test(name) && (!SHELL_BUILTINS.has(name) || INLINE_BUILTINS.has(name));
}

/**
 * `command` with each shell variable that a segment of its own assigns
 * (`W=/abs/path;`) and a later segment reads written in place of each read
 * (`$W`, `${W}`), and the assignment dropped with its separator; or null when
 * there is none, or when one of them cannot be inlined with confidence. Null
 * for:
 *
 *   - a command that the parser cannot read;
 *   - a command with a heredoc: the dropped text can hold its body
 *     (`cat <<EOF >out; W=/a\nbody\nEOF\n…`);
 *   - a command with arithmetic (`$((IFS=1))`, `$[IFS=1]`, `$((?))`), which
 *     reads and assigns names that the parser does not record;
 *   - a command with a segment that `inlineKeeps` refuses, anywhere in the
 *     command: a `&` (`W=/a && (true) & echo $W`); an unquoted `(`, `)`, `{`
 *     or `}` (a group, a compound command, a function body, a `case` arm, a
 *     process substitution, `$(…)`); an assignment of a name of
 *     `SHELL_VARIABLES` (`IFS=:`, `>x IFS=:`); a command word that is not a
 *     plain word (`\.`, `"set"`, `$S`, `IFS+=:`, and `${W}a=1`, which the
 *     value would make an assignment), or that is a builtin or
 *     reserved word outside `INLINE_BUILTINS` (`set -a`, `. ./s.sh`,
 *     `2>/dev/null . ./s.sh`, `for IFS in :`, `then IFS=:`, `printf -vW /b`);
 *     and a zsh redirection (`>! x . ./s.sh`, `>>| x`): each can run the
 *     assignment elsewhere, or change state that sees it go;
 *   - a read of `$?` or of a name of `SHELL_VARIABLES` (`$_`, `$LINENO`);
 *   - an assignment that can fail to run or runs in a subshell: one after
 *     `&&`, `||`, `|` or `&`, or one before `|` or `||`;
 *   - an assignment with no command after it (`W=x; ; echo $W`);
 *   - a value that is not `LITERAL`: a blank, a quote, a glob, a brace, `~`,
 *     `=`, `,`, `$`, a backtick, or the empty value; or a value that is a
 *     reserved word, which the shell reads as one in a command's place;
 *   - a name in `env` (a child reads it), or one that bash or zsh reads
 *     (`SHELL_VARIABLES`: `IFS`, `CDPATH`, `path`);
 *   - a read before the assignment, or one that is not plain (`${W:-x}`,
 *     `${#W}`, after a bare `$W` a `[`, `:` or `{`, after any read a `=`,
 *     and unquoted, a `~` or a brace before it in its word);
 *   - a read with a character just before or after it that is not in
 *     `BEFORE_READ` or `AFTER_READ` (`$N>f`, `1$N`, `$USER$S`, `$$W`,
 *     `$W\<newline>X`);
 *   - a name that occurs as a whole word anywhere else in the command: a
 *     second assignment, `read W`, `unset W`, `$((W))`, `'$W'`, `\$W`,
 *     `eval '…$W'`, a heredoc body, a comment, or a value that holds the name
 *     (`W=/x/W`).
 *
 * The last check counts every whole-word use of the name in the source: it
 * must be the one assignment and the plain reads that the parser recorded.
 * A shell function that the session defined and the command calls can still
 * change the variable unseen: an accepted risk, as for `env cmd`.
 * @param {string} command
 * @param {Record<string, string | undefined>} env  the session's environment
 * @returns {string | null}
 */
export function inlineVariables(command, env) {
  if (typeof command !== 'string') return null;
  const parsed = parseShell(command);
  if (!parsed) return null;
  const { segments, refs } = parsed;
  const targets = assignedThenUsed(segments, refs);
  if (targets.length === 0 || hasHeredoc(segments) || hasArithmetic(command)) return null;
  if (!segments.every(inlineKeeps)) return null;
  if (refs.some((r) => r.name === '?' || SHELL_VARIABLES.has(r.name))) return null;
  const edits = [];
  for (const idx of targets) {
    const seg = segments[idx];
    const next = segments[idx + 1];
    if (idx > 0 && ![';', '\n'].includes(segments[idx - 1].sep)) return null;
    if (!SEQUENCE_SEPARATORS.has(seg.sep) || next?.start === undefined) return null;
    edits.push({ from: /** @type {number} */ (seg.start), to: next.start, text: '' });
    for (const [k, word] of seg.raw.entries()) {
      const name = /** @type {RegExpExecArray} */ (ASSIGNMENT.exec(word))[1];
      const value = seg.words[k].slice(name.length + 1);
      if (!LITERAL.test(value) || SHELL_RESERVED_WORDS.has(value)) return null;
      if (Object.hasOwn(env, name) || SHELL_VARIABLES.has(name)) return null;
      const reads = refs.filter((r) => r.name === name);
      if (reads.some((r) => r.seg <= idx || !r.plain || !readStandsApart(command, r))) return null;
      const uses = command.match(new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`, 'g'))?.length;
      if (uses !== reads.length + 1) return null;
      for (const r of reads) edits.push({ from: r.at, to: r.end, text: value });
    }
  }
  return spliced(command, edits);
}

/**
 * The unquoted part of an assignment that reads the same as an argument of
 * `env`: a name, `=`, and characters that neither shell expands.
 */
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=[A-Za-z0-9_./:@%+,-]*$/;

/**
 * True when the double-quoted parts of the assignment word `word` expand
 * nothing but plain reads (`$NAME`, `${NAME}`) of names not in `names`.
 * @param {string} word  the source text of the word
 * @param {string[]} names  the names that the segment assigns
 */
function quotedReadsOnly(word, names) {
  const quoted = [...word.matchAll(/\\.|\$'(?:\\.|[^\\'])*'|'[^']*'|"((?:\\.|[^"\\])*)"/gs)]
    .map((m) => m[1] ?? '')
    .join(' ');
  if (quoted.includes('`')) return false;
  return (quoted.match(/\$(\{[^}]*\}?|[A-Za-z_]\w*)?/g) ?? []).every((read) => {
    const m = /^\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})$/.exec(read);
    return m !== null && !names.includes(m[1] ?? m[2]);
  });
}

/**
 * `command` with `env ` written before each `VAR=val cmd` segment, or null
 * when there is none, or when one of them cannot be rewritten with
 * confidence: all or nothing. Null for:
 *
 *   - a command that the parser cannot read;
 *   - a segment in a group (`( A=1 node )`, `{ A=1 node; }`);
 *   - an assignment whose unquoted part is not `ENV_ASSIGNMENT`: one with
 *     `$`, a backtick, `~`, a glob, a brace, `=`, `(` or `)` in it, which the
 *     shell reads otherwise in an assignment than in an argument (zsh expands
 *     no `~` in an argument of `env`, an unmatched glob there is an error,
 *     `A==ls` is a path in zsh, and `A=(1)` is an array);
 *   - an assignment whose double-quoted part holds a backtick, or a `$` that
 *     is not a plain `$NAME` or `${NAME}` of a name that the segment does not
 *     assign (`B="$A"`, `"$((A+1))"`): the shell reads `A` after the earlier
 *     assignment, and `env` gets the value from before it;
 *   - a command word that is not a plain word (`$CMD`, `"node"`, `>out`), or
 *     a builtin or reserved word of bash or zsh (`SHELL_BUILTINS`), which
 *     `env` cannot run.
 * @param {string} command
 * @returns {string | null}
 */
export function prefixEnv(command) {
  if (typeof command !== 'string') return null;
  const parsed = parseShell(command);
  if (!parsed) return null;
  const edits = [];
  for (const seg of parsed.segments) {
    const { raw } = commandWords(seg);
    const k = assignmentCount(raw);
    if (k === 0 || k === raw.length) continue;
    if (raw.length !== seg.raw.length) return null;
    const assigns = raw.slice(0, k);
    const names = assigns.map((w) => /** @type {RegExpExecArray} */ (ASSIGNMENT.exec(w))[1]);
    if (assigns.some((w) => !ENV_ASSIGNMENT.test(unquoted(w)) || !quotedReadsOnly(w, names))) return null;
    if (!PLAIN_COMMAND.test(raw[k]) || SHELL_BUILTINS.has(raw[k])) return null;
    edits.push({ from: /** @type {number} */ (seg.start), to: /** @type {number} */ (seg.start), text: 'env ' });
  }
  return edits.length === 0 ? null : spliced(command, edits);
}

/**
 * The rewrites, in the order `runHook` tries them, each with the rule whose
 * hit it rewrites. Variables come first, so that `cd $W` becomes a `cd` that
 * `rewriteCdGit` can follow.
 * @typedef {{ cwd?: string, env: Record<string, string | undefined> }} RewriteContext
 * @type {readonly [string, (command: string, at: RewriteContext) => string | null][]}
 */
const REWRITES = Object.freeze([
  ['shell-construct', (command, { env }) => inlineVariables(command, env)],
  ['env-prefix', (command) => prefixEnv(command)],
  ['cd-git', (command, { cwd }) => rewriteCdGit(command, cwd)],
]);

/**
 * The hook (A5): Claude Code's `PreToolUse` input in, a deny decision, a
 * rewritten command or `''` (allow) out. The backlog is
 * `env.BL_BACKLOG_DIR`, which the launch sets for every agent (`agentEnv`,
 * `next/adapters/launch.js`); the operator's directory is `operatorDir()`.
 * The command starts in the input's `cwd`. The hook tries the rewrites of
 * `REWRITES` in their order, variables (`inlineVariables`, with `env` as the
 * session's environment), then `env` (`prefixEnv`), then cd-then-git
 * (`rewriteCdGit`): each one when the command so far breaks its rule. A
 * rewrite that gives null, or a command that the parser cannot read, leaves
 * the command as it is, and its rule denies it. The rules then check the
 * command that the rewrites give. Each rule the command breaks gives its
 * partial `guard-<rule>`, rendered with
 * `roost_dir` (the backlog's parent) and `backlog_dir` as shell words; a rule
 * with no partial is left out. With a message left the command is
 * denied. Else a rewritten command goes back as `updatedInput`, the other
 * fields of `tool_input` kept, with no `permissionDecision`, so Claude Code's
 * permission rules decide on it; with no rewrite the command is allowed.
 * @param {string} input  the hook's stdin
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string} stdout, `''` to allow
 * @throws when the input is not JSON or `BL_BACKLOG_DIR` is not set
 */
export function runHook(input, env = process.env) {
  const payload = JSON.parse(input);
  const backlogDir = env.BL_BACKLOG_DIR;
  if (!backlogDir) throw new Error('BL_BACKLOG_DIR is not set');
  if (payload?.tool_name !== 'Bash') return '';
  const command = payload.tool_input?.command;
  const cwd = typeof payload.cwd === 'string' ? payload.cwd : undefined;
  let current = command;
  for (const [rule, rewrite] of REWRITES) {
    if (!checkCommand(current, { backlogDir, cwd }).includes(rule)) continue;
    const next = rewrite(current, { cwd, env });
    // `checkCommand` passes a command that the parser cannot read, so such a rewrite is never kept.
    // No known input reaches this check: each rewrite gives null where it would give such a command.
    if (next !== null && parseShell(next)) current = next;
  }
  const rules = checkCommand(current, { backlogDir, cwd });
  const rewritten = current === command ? null : current;
  const operator = operatorDir();
  const partial = (/** @type {string} */ name) => readPartial(backlogDir, operator, name);
  const view = { roost_dir: shellWord(dirname(resolve(backlogDir))), backlog_dir: shellWord(backlogDir) };
  const messages = rules.flatMap((rule) => {
    const text = partial(`guard-${rule}`);
    return text === undefined ? [] : [render(text, view, { partial }).trim()];
  });
  /** @type {Record<string, unknown>} */
  let hookSpecificOutput;
  if (messages.length > 0) {
    hookSpecificOutput = {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: messages.join('\n\n'),
    };
  } else if (rewritten !== null) {
    hookSpecificOutput = { hookEventName: 'PreToolUse', updatedInput: { ...payload.tool_input, command: rewritten } };
  } else {
    return '';
  }
  return `${JSON.stringify({ hookSpecificOutput })}\n`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    process.stdout.write(runHook(readFileSync(0, 'utf8')));
  } catch (error) {
    // A broken guard never blocks a session: the command goes on to the normal permission check.
    warn(`the Bash guard allows the command: ${String(error?.message ?? error).split('\n')[0]}`);
  }
}
