/**
 * The Bash guard hook (F-154 D7, Decision A5), carried from
 * `test/unit/bash-guard.test.js`: the rules of `checkCommand`, and `runHook`
 * with each rule's message from the partial `guard-<rule>`, in process and as
 * the script that Claude Code runs.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RULES,
  checkCommand,
  commitTakesWholeIndex,
  inlineVariables,
  prefixEnv,
  rewriteCdGit,
  runHook,
} from './bash-guard.js';
import { spawnSyncFiles } from '../lib/child-stdio.js';
import { shellWord } from '../lib/shell-word.js';
import { withEnv } from '../test/helpers/env.js';
import { commitFile, git, initRepo } from '../test/helpers/git.js';
import { mkTempDir } from '../test/helpers/tempdir.js';

const HOOK = fileURLToPath(new URL('./bash-guard.js', import.meta.url));
const W = '/home/alice/work/acme/worktrees/app.acme.com/f8-x';

// [command, expected rules]
const CASES = [
  // --- denied: the shapes from the F-8 run ---
  [`cd ${W}/server/instances/account && npm test`, ['cd']],
  [`cd ${W} && cat client/app/js/roost.js`, ['cd']],
  [`cd ${W}\nnode scripts/x.js`, ['cd']],
  ['for f in server/instances/account/config/*/jwt-signer.json; do echo "== $f"; cat "$f"; done', ['shell-construct']],
  ['while read l; do echo $l; done < f.txt', ['shell-construct']],
  [`W=${W}; git -C $W add server/src/m.js`, ['shell-construct']],
  [`B=/b; sed -i 's/x/y/' \${B}/f.md`, ['shell-construct']],
  ['NODE_ENV=test NODE_NO_WARNINGS=1 node --test test/commsService.unit.test.js 2>&1 | tail -20', ['env-prefix']],
  ['env PLAYWRIGHT_SESSION_ID=651 TEST_JWT_PRIVATE_KEY="$(node /tmp/key.mjs)" pnpm test', ['shell-construct']],
  ['rg -n "after `_follow` failures" docs/', ['shell-construct']],
  ['echo `date`', ['shell-construct']],
  ['docker restart containers-account-s651-1', ['docker']],
  ['docker exec -i -e AS=abc -e TEMPLATE=storage-client containers-account-s651-1 node x.js', ['docker']],
  ["docker inspect containers-account-s651-1 --format '{{json .Mounts}}'", ['docker']],
  ['docker stop comms-proto', ['docker']],
  ['docker container stop synapse-s650', ['docker']],
  ['docker run --rm -d --name comms-proto node:22', ['docker']],
  ['curl -s localhost && docker start x', ['docker']],
  ['docker exec -i x sh <<< "ls"', ['docker']], // a here-string, not a heredoc
  ['( for x in a b; do echo $x; done )', ['shell-construct']],
  [`cd ${W} && NODE_ENV=test node --test`, ['cd', 'env-prefix']],
  // --- denied: cd before git (rewritten by runHook where it can be), or before a search tool ---
  [`cd ${W} && git status`, ['cd-git']],
  [`cd ${W}; git log -1`, ['cd-git']],
  [`cd ${W}\ngit diff`, ['cd-git']],
  [`ls; cd ${W} && git status`, ['cd-git']],
  [`cd ${W} && rg foo`, ['cd']],
  [`cd ${W}; fdfind x`, ['cd']],
  [`cd ${W}\nls -la`, ['cd']],
  ...['fd', 'ast-grep', 'grep', 'find', 'ack'].map((tool) => [`cd ${W} && ${tool} x`, ['cd']]),
  [`cd ${W} && git status && cd /tmp && rg x && cd /y && npm test`, ['cd', 'cd-git']],

  // --- allowed: legitimate commands must pass untouched ---
  ['env NODE_ENV=test NODE_NO_WARNINGS=1 node --test t.js', []],
  [`git -C ${W} add server/src/m.js`, []],
  [`pnpm --dir ${W} test`, []],
  ["rg -n 'after `_follow` failures\\.' docs/", []],
  ["rg -n '\\$\\(' src/", []],
  ['git commit -m "set a=b in config; for real"', []],
  ["echo 'W=x; echo $W'", []],
  ['echo "cost is \\$5"', []],
  ['docker compose -f /c/docker-compose.yml restart account', []],
  ['docker logs containers-account-s651-1 --tail 50', []],
  ['/r/containers/scripts/session restart 651 account', []],
  ['npm test 2>&1 | tail -40', []],
  ['node x.js &> out.log', []],
  ['npm test >| /tmp/out.log 2>&1', []],
  ['timeout 60 npm test', []],
  ['cd /tmp', []],
  [`cd ${W} || git status`, []],
  ['echo $((1 + 2))', []],
  ['W=x', []], // assignment never used
  ['ls # for f in x; do $(y); done', []],
  ["node - <<'EOF'\nfor (const x of [1]) console.log(`${x}`);\nEOF", []],
  ["echo 'unterminated", []], // unparseable → allow
  ["git log --format='%h %s' -3", []],
  ['python3 /tmp/scratch/loop.py', []],
  ["grep -E 'for|while' file.txt", []],
  ["echo 'cd x && git status'", []],
];

for (const [cmd, expected] of CASES) {
  test(`checkCommand: ${JSON.stringify(cmd).slice(0, 90)}`, () => {
    assert.deepEqual(checkCommand(cmd), expected);
  });
}

// The backlog-commit rule (S-867): a whole-index commit in the shared
// backlog takes along what other sessions have staged.
const BACKLOG = '/r/backlog';
const AT_BACKLOG = { backlogDir: BACKLOG, cwd: W };
const BACKLOG_CASES = [
  // --- denied ---
  [`git -C ${BACKLOG} commit -m "chore: S-1 implemented"`, AT_BACKLOG],
  [`git -C ${BACKLOG} commit -a -m x`, AT_BACKLOG],
  [`git -C ${BACKLOG} commit --all -m x`, AT_BACKLOG],
  [`git -C ${BACKLOG} commit -am x`, AT_BACKLOG],
  [`git -C ${BACKLOG} commit -qam x -- s.md`, AT_BACKLOG],
  [`git -C ${BACKLOG} commit -i -m x -- s.md`, AT_BACKLOG], // s.md on top of the index
  [`git -C ${BACKLOG} commit --include -m x s.md`, AT_BACKLOG],
  [`git -C ${BACKLOG} commit -im x s.md`, AT_BACKLOG],
  [`git -C ${BACKLOG} commit -m "<msg>"`, AT_BACKLOG],
  [
    `git -C ${BACKLOG} add projects/p/S1-x/index.md && git -C ${BACKLOG} commit -m "chore: S-1 implemented"`,
    AT_BACKLOG,
  ],
  [`git -C ${BACKLOG}/projects commit -m x`, AT_BACKLOG],
  [`git -C /r -C backlog commit -m x`, AT_BACKLOG],
  ['git commit -m "chore: x"', { backlogDir: BACKLOG, cwd: BACKLOG }],
  ['git commit -F /tmp/msg 2>&1', { backlogDir: BACKLOG, cwd: BACKLOG }],
  ['git commit --amend --no-edit', { backlogDir: BACKLOG, cwd: `${BACKLOG}/projects` }],
  ['git -C backlog commit -m x', { backlogDir: BACKLOG, cwd: '/r' }],
  // --git-dir selects the repository, whatever the cwd (review 2026-10-15)
  [`git --git-dir ${BACKLOG}/.git --work-tree ${BACKLOG} commit -m x`, { backlogDir: BACKLOG, cwd: '/tmp/other' }],
  [`git --git-dir=${BACKLOG}/.git --work-tree=${BACKLOG} commit -m x`, { backlogDir: BACKLOG, cwd: '/tmp/other' }],
  [`git --git-dir=${BACKLOG}/.git commit -m x`, AT_BACKLOG],
  ['git --git-dir=.git commit -m x', { backlogDir: BACKLOG, cwd: BACKLOG }],
  ['git --git-dir .git -C /r/backlog commit -m x', AT_BACKLOG], // relative to the final -C
  ['git -C /r --git-dir backlog/.git commit -m x', AT_BACKLOG],
  [`git --git-dir=/tmp/other/.git --git-dir=${BACKLOG}/.git commit -m x`, AT_BACKLOG], // last wins
  [`git -C ${W} --git-dir=${BACKLOG}/.git commit -am x`, AT_BACKLOG],
  [`git --work-tree=${W} commit -m x`, { backlogDir: BACKLOG, cwd: BACKLOG }], // the cwd's repo
];
const BACKLOG_ALLOWED = [
  [`git -C ${BACKLOG} commit -m x -- projects/p/S1-x/index.md`, AT_BACKLOG],
  [`git -C ${BACKLOG} commit --only -m x -- a.md b.md`, AT_BACKLOG],
  [`git -C ${BACKLOG} commit -m x a.md`, AT_BACKLOG],
  [`git -C ${BACKLOG} commit -ma -- a.md`, AT_BACKLOG], // message "a", not --all
  [`git -C ${BACKLOG} commit -m "<msg>" a.md`, AT_BACKLOG], // a quoted message, not a redirection
  [`git -C ${BACKLOG} commit -m x -- a.md > /tmp/out`, AT_BACKLOG],
  [`git -C ${BACKLOG} commit -F - -- a.md <<'EOF'\nmsg\nEOF`, AT_BACKLOG],
  [`git -C ${BACKLOG} commit --pathspec-from-file=/tmp/p -m x`, AT_BACKLOG],
  [`git -C ${W} commit -m x`, AT_BACKLOG], // another repo
  [`git -C ${W} commit -am x`, AT_BACKLOG],
  ['git commit -m x', AT_BACKLOG], // cwd is the code worktree
  [`git -C ${BACKLOG}-old commit -m x`, AT_BACKLOG], // a sibling, not the backlog
  [`git -C ${BACKLOG} add a.md`, AT_BACKLOG],
  [`git -C ${BACKLOG} status`, AT_BACKLOG],
  [`git -C ${BACKLOG} log -1 --format=%s`, AT_BACKLOG],
  ['bl sync --commit -m "chore: S-1 implemented" --story S-1', AT_BACKLOG],
  ['git commit -m x', { backlogDir: BACKLOG }], // no cwd: can't tell
  ['git -C backlog commit -m x', { backlogDir: BACKLOG }], // relative, no cwd
  [`git -C ${BACKLOG} commit -m x`, { cwd: W }], // no backlog root
  // --git-dir aimed at another repository, from the backlog (review 2026-10-15)
  ['git --git-dir /tmp/other/.git commit -m x', { backlogDir: BACKLOG, cwd: BACKLOG }],
  ['git --git-dir=/tmp/other/.git commit -m x', { backlogDir: BACKLOG, cwd: BACKLOG }],
  [`git -C ${BACKLOG} --git-dir=/tmp/other/.git commit -m x`, AT_BACKLOG],
  [`git --git-dir=${BACKLOG}/.git --git-dir=/tmp/other/.git commit -m x`, AT_BACKLOG], // last wins
  ['git --git-dir=.git -C /tmp/other commit -m x', { backlogDir: BACKLOG, cwd: BACKLOG }],
  [`git --work-tree=${BACKLOG} commit -m x`, AT_BACKLOG], // the cwd's repo
  [`git --git-dir=${BACKLOG}/.git commit -m x -- a.md`, AT_BACKLOG],
  ['git --git-dir=.git commit -m x', { backlogDir: BACKLOG }], // relative, no cwd
];

for (const [cmd, where] of BACKLOG_CASES) {
  test(`checkCommand denies a whole-index backlog commit: ${JSON.stringify(cmd).slice(0, 80)}`, () => {
    assert.deepEqual(checkCommand(cmd, where), ['backlog-commit']);
  });
}
for (const [cmd, where] of BACKLOG_ALLOWED) {
  test(`checkCommand allows: ${JSON.stringify(cmd).slice(0, 80)} ${JSON.stringify(where)}`, () => {
    assert.deepEqual(checkCommand(cmd, where), []);
  });
}

// A wrapper (an assignment, env, command, exec, nohup) does not hide the git or docker command it runs.
const IN_BACKLOG = { backlogDir: BACKLOG, cwd: BACKLOG };
const WRAPPED_CASES = [
  ...[
    'env',
    'env -i',
    'env -u HOME',
    'env --unset=HOME',
    'env --',
    'env A=1',
    'command',
    'command -p',
    'exec',
    'exec -c',
  ]
    .concat(['nohup', 'env command', 'command env A=1'])
    .map((wrapper) => [`${wrapper} git commit -m x`, IN_BACKLOG, ['backlog-commit']]),
  [`env GIT_DIR=${BACKLOG}/.git git commit -m x`, AT_BACKLOG, ['backlog-commit']],
  [`GIT_DIR=${BACKLOG}/.git git commit -m x`, AT_BACKLOG, ['env-prefix', 'backlog-commit']],
  ['A=1 git commit -m x', IN_BACKLOG, ['env-prefix', 'backlog-commit']],
  [`cd ${BACKLOG} && env git commit -m x`, AT_BACKLOG, ['cd-git', 'backlog-commit']],
  [`cd ${BACKLOG} && command git status`, AT_BACKLOG, ['cd-git']],
  [`cd ${W} && env rg x`, AT_BACKLOG, ['cd']],
  // A GIT_DIR of another repository, a lookup, and a wrapper option the guard cannot follow allow.
  ['env GIT_DIR=/tmp/other/.git git commit -m x', IN_BACKLOG, []],
  [`env GIT_DIR=${BACKLOG}/.git git commit -m x -- a.md`, AT_BACKLOG, []],
  ['command -v git', IN_BACKLOG, []],
  ...['', 'env ', 'env A=1 ', 'command ', 'command -p ', 'exec ', 'nohup ', 'A=1 '].flatMap((wrapper) =>
    ['restart', 'stop', 'start', 'exec', 'inspect', 'run', 'kill', 'rm', 'container stop'].map((verb) => [
      `${wrapper}docker ${verb} x`,
      {},
      wrapper.startsWith('A=') ? ['env-prefix', 'docker'] : ['docker'],
    ]),
  ),
  ['env docker logs x', {}, []],
];

for (const [cmd, where, expected] of WRAPPED_CASES) {
  test(`guardClassifiesWrappedGitAndDocker: ${JSON.stringify(cmd).slice(0, 80)} ${JSON.stringify(where)}`, () => {
    assert.deepEqual(checkCommand(String(cmd), /** @type {any} */ (where)), expected);
  });
}

// The directory and the words that `env -C` and `env -S` select, and the GIT_DIR left after `env -u` or `env -i`,
// in each form a wrapper can reach `env` (direct, `command`, `exec`, `nohup`).
const AT_TMP = { backlogDir: BACKLOG, cwd: '/tmp' };
const SET = `GIT_DIR=${BACKLOG}/.git `;
const ENV_CASES = [
  // env -C moves the command's directory.
  ...[
    `-C ${BACKLOG}`,
    `-C${BACKLOG}`,
    `--chdir=${BACKLOG}`,
    `--chdir ${BACKLOG}`,
    `-vC ${BACKLOG}`,
    '-C backlog -v',
    `--chd ${BACKLOG}`, // the start of one long option stands for it
    `--ch=${BACKLOG}`,
  ].map((opt) => [`env ${opt} git commit -m x`, { backlogDir: BACKLOG, cwd: '/r' }, ['backlog-commit']]),
  [`env -C /tmp -C ${BACKLOG} git commit -m x`, AT_TMP, ['backlog-commit']],
  ['env -C .. -C backlog git commit -m x', { backlogDir: BACKLOG, cwd: '/r/x' }, ['backlog-commit']],
  [`env -C ${BACKLOG} git commit -m x -- a.md`, AT_TMP, []],
  ['env -C /tmp git commit -m x', IN_BACKLOG, []],
  ['env -C backlog git commit -m x', { backlogDir: BACKLOG }, []], // relative, no cwd
  // env -S splits its string into words, and env reads on.
  ...[
    `env -S 'git -C ${BACKLOG} commit -m x'`,
    `env -S'git -C ${BACKLOG} commit -m x'`,
    `env --split-string='git -C ${BACKLOG} commit -m x'`,
    `env --split-string 'git -C ${BACKLOG} commit -m x'`,
    `env -S 'git -C ${BACKLOG}' commit -m x`,
    `env -S '-C ${BACKLOG} git' commit -m x`,
    `env -S 'GIT_DIR=${BACKLOG}/.git git' commit -m x`,
  ].map((cmd) => [cmd, AT_TMP, ['backlog-commit']]),
  ['env -S \'git commit -m "a b"\'', IN_BACKLOG, ['backlog-commit']],
  [`env -S 'git -C ${BACKLOG} commit -m x a.md'`, AT_TMP, []],
  ["env -S 'git commit -m x; ls'", IN_BACKLOG, []], // a shell operator: the guard cannot split it as env does
  ["env -S 'git commit -m x", IN_BACKLOG, []], // unparseable
  // env -u and env -i clear a GIT_DIR that a wrapper set; git then finds its repository from its directory.
  ...[
    '-u GIT_DIR',
    '-uGIT_DIR',
    '--unset=GIT_DIR',
    '--unset GIT_DIR',
    '--uns=GIT_DIR',
    '-vu GIT_DIR',
    '-i',
    '--ignore-environment',
    '-',
    '-iv',
  ].flatMap((opt) => [
    [`${SET}env ${opt} git commit -m x`, AT_TMP, ['env-prefix']],
    [`env ${SET}env ${opt} git commit -m x`, AT_TMP, []],
    [`${SET}env ${opt} git commit -m x`, IN_BACKLOG, ['env-prefix', 'backlog-commit']],
  ]),
  [`${SET}env -u HOME git commit -m x`, AT_TMP, ['env-prefix', 'backlog-commit']],
  [`env -u GIT_DIR ${SET}git commit -m x`, AT_TMP, ['backlog-commit']], // set again after the unset
  [`env -i ${SET}git commit -m x`, AT_TMP, ['backlog-commit']],
  [`GIT_DIR=/tmp/other/.git env -u GIT_DIR git commit -m x`, IN_BACKLOG, ['env-prefix', 'backlog-commit']],
  // env -C and env -S reach docker, and the command after a cd.
  ...['-C /tmp docker run x', '--chdir=/tmp docker run x', "-S 'docker' run x", "-S 'docker run x'"].map((rest) => [
    `env ${rest}`,
    {},
    ['docker'],
  ]),
  [`cd /tmp && env -C ${BACKLOG} git status`, AT_TMP, ['cd-git']],
  ["cd /tmp && env -S 'git status'", AT_TMP, ['cd-git']],
  ["cd /tmp && env -S 'rg x'", AT_TMP, ['cd']],
  ['cd /tmp && env -C /x rg x', AT_TMP, ['cd']],
  // An env option the guard does not know, or one with no value, allows.
  ['env --frob git commit -m x', IN_BACKLOG, []],
  ['env -x git commit -m x', IN_BACKLOG, []],
  ['env --null=1 git commit -m x', IN_BACKLOG, []],
  ['env -C', IN_BACKLOG, []],
  ['env --i git commit -m x', IN_BACKLOG, []], // the start of two long options
  // The options that change nothing the guard reads.
  ...[
    '--block-signal=INT',
    '--block',
    '--ignore-signal',
    '--list-signal-handling',
    '-a x',
    '-ax',
    '-va x',
    '--argv0=x',
    '--argv0 x',
  ].map((opt) => [`env ${opt} git commit -m x`, IN_BACKLOG, ['backlog-commit']]),
].flatMap(([cmd, where, expected]) =>
  ['', 'command ', 'exec ', 'nohup '].map((wrapper) => {
    // A wrapper before the first word: after a leading assignment, it still reaches `env`.
    const at = String(cmd).startsWith('cd ')
      ? String(cmd).indexOf('env ')
      : (/^[A-Za-z_]\w*=\S+ /.exec(String(cmd))?.[0].length ?? 0);
    return [`${String(cmd).slice(0, at)}${wrapper}${String(cmd).slice(at)}`, where, expected];
  }),
);

for (const [cmd, where, expected] of ENV_CASES) {
  test(`guardClassifiesEnvWrappersAndEffectiveGitDir: ${JSON.stringify(cmd).slice(0, 80)} ${JSON.stringify(where)}`, () => {
    assert.deepEqual(checkCommand(String(cmd), /** @type {any} */ (where)), expected);
  });
}

test('checkCommand follows a cd into the backlog: the cd-git rule and the backlog-commit rule', () => {
  assert.deepEqual(checkCommand('cd /r/backlog && git commit -m x', AT_BACKLOG), ['cd-git', 'backlog-commit']);
});

// S-1870: `cd <dir>` and then only git commands becomes `git -C <abs-dir> …`; any other shape gives null.
// [command, cwd, expected]
const REWRITE_CASES = [
  [`cd ${W} && git status`, '/tmp', `git -C ${W} status`],
  [`cd ${W}; git log -1`, '/tmp', `git -C ${W} log -1`],
  [`cd ${W}\ngit diff`, '/tmp', `git -C ${W} diff`],
  [
    `cd ${W} && git add a.md && git commit -m "x y" -- a.md`,
    '/tmp',
    `git -C ${W} add a.md && git -C ${W} commit -m "x y" -- a.md`,
  ],
  [`cd ${W} && git log --oneline | head -5`, '/tmp', `git -C ${W} log --oneline | head -5`],
  // A git command after a pipe runs in <dir> too.
  [`cd ${W} && git diff | git apply`, '/tmp', `git -C ${W} diff | git -C ${W} apply`],
  [`cd ${W} && git status |& git log`, '/tmp', `git -C ${W} status |& git -C ${W} log`],
  [`cd ${W} && git log | head | git apply`, '/tmp', `git -C ${W} log | head | git -C ${W} apply`],
  [`cd ${W} && git log |`, '/tmp', null], // an empty pipe tail
  // After a pipe, only a filter with short options only stays: any other command would open its files in the wrong directory.
  ...['head -5', 'head -n5 -q', 'tail -n3', 'wc -l', 'cat', 'uniq -c', 'cat -', 'head -5 2>&1'].flatMap((filter) => [
    [`cd ${W} && git log | ${filter}`, '/tmp', `git -C ${W} log | ${filter}`],
    [`cd ${W} && git log |& ${filter}`, '/tmp', `git -C ${W} log |& ${filter}`],
  ]),
  ...[
    'xargs rm',
    'xargs wc -l',
    'tee out.txt',
    'wc -l a.md',
    "sh -c 'rm x'",
    'sort',
    'head -- a.md',
    'wc --files0-from=list',
    'wc --files0-from list',
    // A --long option can name a file: `--files0-from -` reads file names from the pipe.
    'wc --files0-from -',
    'wc --files0 -',
    'wc -l --files0-from -',
    'head --lines=5',
    'tail --pid 5',
    'cat --number',
    'head -n 5',
  ].flatMap((tail) => [
    [`cd ${W} && git ls-files -o | ${tail}`, '/tmp', null],
    [`cd ${W} && git ls-files -o |& ${tail}`, '/tmp', null],
  ]),
  [`cd ${W} && git status || git stash list`, '/tmp', `git -C ${W} status || git -C ${W} stash list`],
  [`cd ${W} && git status;`, '/tmp', `git -C ${W} status`],
  [`cd ${W} && git status\n`, '/tmp', `git -C ${W} status`],
  [`cd ${W} && git log 2>&1 > /tmp/out`, '/tmp', `git -C ${W} log 2>&1 > /tmp/out`],
  [`cd ${W} && git log -1 <<< x`, '/tmp', `git -C ${W} log -1 <<< x`],
  ['cd "/tmp/my dir" && git status', '/tmp', "git -C '/tmp/my dir' status"],
  ['cd sub && git status', W, `git -C ${W}/sub status`],
  // --- null: another shape, which the cd-git rule denies ---
  [`cd ${W} && git status && npm test`, '/tmp', null],
  [`ls; cd ${W} && git status`, '/tmp', null],
  [`cd ${W} && git log $(echo x)`, '/tmp', null],
  [`cd ${W} && git log \`x\``, '/tmp', null],
  [`cd ${W} && git commit -F - <<'EOF'\nmsg\nEOF`, '/tmp', null],
  [`cd ${W} && git status &`, '/tmp', null],
  [`cd ${W} && git status &&`, '/tmp', null],
  [`cd -P ${W} && git status`, '/tmp', null],
  ['cd - && git status', '/tmp', null],
  ['cd ~/x && git status', '/tmp', null],
  ['cd $W && git status', '/tmp', null],
  ['cd sub && git status', undefined, null],
  [`cd ${W} && env git status`, '/tmp', null],
  [`(cd ${W} && git status)`, '/tmp', null],
  [`cd ${W} && git log | head && rg x`, '/tmp', null],
  // A relative file that the shell, not git, opens: the dropped cd would have moved it.
  [`cd ${W} && git log > out.txt`, '/tmp', null],
  [`cd ${W} && git log | tee >out.txt`, '/tmp', null],
  [`cd ${W} && git apply < p.diff`, '/tmp', null],
  [`cd ${W} && git diff>p.diff`, '/tmp', null], // the shell splits the word at `>`
  [`cd ${W} && git log -m "a > b"`, '/tmp', `git -C ${W} log -m "a > b"`], // a quoted `>` is text
  // The dropped cd would have changed $PWD and $OLDPWD, which `~+` and `~-` expand to.
  [`cd ${W} && git add "$PWD/a.md"`, '/tmp', null],
  [`cd ${W} && git add $OLDPWD/a.md`, '/tmp', null],
  // `$_` is the cd's last word, and a brace makes a word that starts with `~+` or `~-`.
  ...[
    '~+/a.md',
    '~-/a.md',
    '~+',
    '~0/a.md',
    'X=~+/a.md',
    '{~+/a.md,b}',
    '{b,~-/a.md}',
    '"$_"',
    '$_',
    '${_}',
    '${#PWD}',
    '"${!OLDPWD}"',
    '${DIRSTACK[0]}',
    '$((PWD))',
    '"$((_))"',
    '$[PWD]',
  ].flatMap((word) => [
    [`cd ${W} && git add ${word}`, '/tmp', null],
    [`cd ${W} && git status | git add ${word}`, '/tmp', null],
  ]),
  // `~` is the home directory in both, and a quoted or escaped `~+` is text.
  ...['~/a.md', "'~+/a.md'", '\\~+/a.md'].map((word) => [
    `cd ${W} && git add ${word}`,
    '/tmp',
    `git -C ${W} add ${word}`,
  ]),
  [`cd ${W};`, '/tmp', null],
  // The shell expands an unquoted glob in its own directory, which the dropped cd would have moved.
  ...['*.md', 'a?.md', '[ab].md', '"x"*.md', "'x'?.md", "$'a\\'b'*'d'"].flatMap((glob) => [
    [`cd ${W} && git add ${glob}`, '/tmp', null],
    [`cd ${W} && git rm -- ${glob}`, '/tmp', null],
    [`cd ${W} && git checkout -- ${glob}`, '/tmp', null],
    [`cd ${W} && git status | git add ${glob}`, '/tmp', null],
    [`cd ${W} && git ls-files | head ${glob}`, '/tmp', null],
  ]),
  [`cd ${W} && git ls-files | xargs wc -l *.md`, '/tmp', null],
  // A quoted or escaped glob is git's pathspec, read in <dir>; a brace expands to words, and $VAR is the same in both.
  ...["'*.md'", '"a?.md"', '\\[ab\\].md', '{a,b}.md', '$X', "$'*\\'?.md'"].map((word) => [
    `cd ${W} && git add ${word}`,
    '/tmp',
    `git -C ${W} add ${word}`,
  ]),
  // An unquoted glob or brace in <dir> expands; the rewrite would quote it.
  ...['/tmp/w*', '/tmp/w?', '/tmp/[w]', '/tmp/{a,b}', 'w*'].map((dir) => [`cd ${dir} && git status`, '/tmp', null]),
  ['cd "/tmp/w*" && git status', '/tmp', "git -C '/tmp/w*' status"], // a quoted glob is a literal name
];

for (const [cmd, cwd, expected] of REWRITE_CASES) {
  test(`rewriteCdGit: ${JSON.stringify(cmd).slice(0, 80)} in ${cwd}`, () => {
    assert.equal(rewriteCdGit(String(cmd), cwd ?? undefined), expected);
  });
}

test('rewriteCdGit gives null for a command that is not a string', () => {
  for (const command of [undefined, null, 1, {}])
    assert.equal(rewriteCdGit(/** @type {any} */ (command), '/tmp'), null);
});

// The rewrite's invariant: the rewritten command reads and changes the same files as the original,
// or there is no rewrite (null), and the cd-git rule denies the command.
test('rewriteCdGit: the rewritten command does on disk what the original does', () => {
  const tails = [
    "git add '*.md' && git status --short", // a quoted glob is git's pathspec
    'git diff | git apply -R --check && git status --short', // a git command after a pipe
    'git ls-files | head -1',
    'git status --short |& cat',
    'git ls-files -z | wc -c --files0-from -', // wc opens the listed files: no rewrite
  ];
  for (const tail of tails) {
    const original = `cd ../w && ${tail}`;
    const [before, after] = [false, true].map((rewrite) => {
      // <root>/w: a repo with a changed doc.md and a new new.md; <root>/session, where the command starts:
      // secret.md and a doc.md of another size.
      const root = mkTempDir('bl-bash-guard-disk-');
      const w = join(root, 'w');
      const session = join(root, 'session');
      mkdirSync(w);
      mkdirSync(session);
      initRepo(w);
      commitFile(w, 'doc.md', 'a\n', 'doc');
      writeFileSync(join(w, 'doc.md'), 'b\n');
      writeFileSync(join(w, 'new.md'), 'n\n');
      initRepo(session);
      writeFileSync(join(session, 'secret.md'), 's\n');
      writeFileSync(join(session, 'doc.md'), 'session doc\n');
      const command = rewrite ? rewriteCdGit(original, session) : original;
      if (command === null) return null;
      const r = spawnSyncFiles('bash', ['-c', command], { cwd: session, encoding: 'utf8', stdio: 'pipe' });
      return [r.status, r.stdout, r.stderr, git(w, 'status', '--short'), git(session, 'status', '--short')];
    });
    assert.equal(before?.[0], 0, original);
    if (tail.includes('--files0-from')) assert.equal(after, null, original);
    else assert.deepEqual(after, before, original);
  }
});

// --- the variable and env rewrites (S-1896) ---

// [command, the command with its variables inlined, or null], with an empty environment
const INLINE_CASES = [
  // --- rewritten ---
  ['W=/a; git -C $W add a.md', 'git -C /a add a.md'],
  ['W=/a; cat ${W}/x.md', 'cat /a/x.md'],
  ['W=/a; cat "$W/x.md"', 'cat "/a/x.md"'],
  ['W="/a"; ls $W', 'ls /a'], // a value in quotes
  ["W='/a'; ls $W", 'ls /a'],
  ['ls; W=/a; ls $W', 'ls; ls /a'], // an assignment after a command
  ['W=/a\ngit -C $W status', 'git -C /a status'],
  ['W=/a && ls $W', 'ls /a'],
  ['W=/a; ls $W; ls $W/b', 'ls /a; ls /a/b'],
  ['A=/a B=/b; cp $A $B', 'cp /a /b'], // two names in one segment
  ['A=/a; B=/b; cp $A $B', 'cp /a /b'], // two assignment segments
  ['A=/a U=1; ls $A', 'ls /a'], // an unread name in a flagged segment
  ['W=/a; echo $W\\ b $W/x', 'echo /a\\ b /a/x'],
  // the characters around a read that `BEFORE_READ`, `AFTER_READ` and `AFTER_BRACED_READ` allow
  ['W=/a; echo ${W}_x ${W}$HOME_ "$W"x x="$W" $W >f', 'echo /a_x /a$HOME_ "/a"x x="/a" /a >f'],
  ['W=/a\necho $W;ls|cat $W', 'echo /a;ls|cat /a'],
  // a redirection before a read, and `.`, `-`, `:` or `,` after one (review 2026-12-07, round 2)
  ['W=/a; npm test >$W/log 2>$W/err <$W/in', 'npm test >/a/log 2>/a/err </a/in'],
  ['F=a.md; cp $F $F.bak ${F}.old $F-x ${F}-y', 'cp a.md a.md.bak a.md.old a.md-x a.md-y'],
  ['W=/a; echo ${W}:/b ${W},c', 'echo /a:/b /a,c'],
  ['W=/a; cd $W && echo $W; pwd', 'cd /a && echo /a; pwd'], // builtins of `INLINE_BUILTINS`
  ['W=/a; >f echo $W; echo $W 2>/dev/null; : $W; [ -d $W ]', '>f echo /a; echo /a 2>/dev/null; : /a; [ -d /a ]'],
  ["W=/a; echo $'x\\'y' $W", "echo $'x\\'y' /a"], // a `\'` inside an ANSI-C string
  ['W=x:y@z+1-2_3; echo $W', 'echo x:y@z+1-2_3'],
  ['A=/a; B=b; echo ${A}${B} $A/$B', 'echo /ab /a/b'], // a `${…}` before a read is no brace
  ['A=/a; echo "{$A}" "~$A"', 'echo "{/a}" "~/a"'], // a quoted read
  // --- null: a value that is not LITERAL ---
  ...['*.md', 'a?', '[ab]', '{a,b}', '~/x', 'a=b', 'a,b', '$HOME/x', '"$HOME"', "'$x'", '`x`', '$(x)', '', '"a b"'].map(
    (value) => [`W=${value}; ls $W`, null],
  ),
  ['W=%x; ls $W', null],
  // --- null: a name in the environment or one that the shell reads ---
  ['IFS=/; ls $IFS', null],
  ['CDPATH=/x; cd sub && ls $CDPATH', null],
  ['path=/x; ls $path', null],
  // --- null: the name occurs elsewhere ---
  ['W=/a; W=/b; ls $W', null],
  ['W=/a; read W; ls $W', null],
  ['W=/a; unset W; ls $W', null],
  ['W=/a; echo ${W:-x}', null],
  ['W=/a; echo ${#W} $W', null],
  ['W=/a; echo ${!W} $W', null],
  ['W=/a; echo $W $((W))', null],
  ["W=/a; echo '$W' $W", null],
  ['W=/a; echo \\$W $W', null],
  ["W=/a; eval 'echo $W'; ls $W", null],
  ['W=/a; cat <<EOF\n$W\nEOF\nls $W', null], // a heredoc body
  ['W=/a; ls $W # W', null], // a comment
  ['W=/x/W; ls $W', null], // the value holds the name
  ['ls $W; W=/a; ls $W', null], // a read before the assignment
  ['W=/a; echo $W:h', null], // zsh: a modifier
  ['W=/a; echo $W[1]', null], // zsh: a subscript
  ['W=/a; echo $W{b,c}', null], // bash: a brace expansion first
  ['N=3; echo {1..$N}', null], // bash: a brace expansion first, so no sequence
  ['A=root; ls ~$A', null], // bash: a tilde expansion first, so no home directory
  ['A=x; $A=1 node', null], // the value and the `=` make an assignment
  ['C=time; $C ls', null], // a reserved word in a command's place
  // --- null: a character next to a read joins the value to the text around it (review 2026-12-07, (a) to (c)) ---
  ['N=2; echo $N>f', null], // a redirection of descriptor 2
  ['N=3; echo ${N}>f', null],
  ['N=2; echo x $N>>f', null],
  ['N=0; echo $N<s.sh', null],
  ['N=2; echo 1$N>f', null],
  ['N=2; echo ${N}1>f', null], // a digit after a braced read
  ['N=1; echo <$N-9>', null], // zsh: `<1-9>` is a glob of numbers
  ['N=1; echo x<${N}-9>', null],
  ['W=/a; echo ${W}[1]', null],
  ['S=_x; echo $USER$S', null], // `$USER_x`
  ['S=_x; echo "$USER$S"', null],
  ['S=:t; echo $HOME$S', null], // zsh: a modifier
  ['W=/a; echo $$W', null], // `$/a`
  ['W=ab; WX=zz; echo $W\\\nX', null], // a line continuation after the read
  ['W=ab; echo "$W\\\nX"', null],
  ['W=/a; echo $W\\\n:h', null],
  ['S=_x; echo $USER\\\n$S', null], // a line continuation before the read
  // --- null: the assignment runs in a background list (review 2026-12-07, (d)) ---
  ['W=/a && true & echo $W', null],
  ['W=/a && true && true & echo $W', null],
  ['W=/a && false || true & echo $W', null],
  // --- null: an assignment in a function body or a process substitution (review 2026-12-07, (e)) ---
  ['f () {\n  W=/a\n  true\n}\necho $W', null],
  ['f ( ) {\nW=/a\ntrue\n}\nls $W', null],
  ['f () (\ntrue\nW=/a\ntrue\n)\nls $W', null],
  ['cat <(true; W=/a; true); echo $W', null],
  ['diff x >(true; W=/a; true); ls $W', null],
  // --- null: a heredoc, whose body the dropped text can hold (review 2026-12-07, (f)) ---
  ['cat <<EOF >out; W=/a\nbody\nEOF\necho $W', null],
  ['cat <<EOF; W=/a\nbody\nEOF\necho $W', null],
  ['W=/a; cat <<EOF\nbody\nEOF\necho $W', null],
  // --- null: shell state that sees the assignment go (review 2026-12-07, (g)) ---
  ['set -a; Q=1; node x.js $Q', null], // `node` gets Q in its environment
  ['setopt allexport; Q=1; node x.js $Q', null],
  ['D=/a; . ./s.sh; echo $D', null],
  ['D=/a; source s.sh; echo $D', null],
  ['W=/a; command . ./s.sh; ls $W', null],
  ['W=/a; if true; then set -a; fi; ls $W', null],
  ["IFS=:; P=a:b; printf '%s\\n' $P", null],
  // an assignment past a reserved word, and a declaration, which zsh reads as a reserved word
  ...[
    'if true; then IFS=:; fi',
    '! IFS=:',
    'for x in 1; do IFS=:; done',
    'export IFS=:',
    'local IFS=:',
    'typeset IFS=:',
  ].map((state) => [`P=a:b; ${state}; printf '%s\\n' $P`, null]),
  ['W=/a; declare -p; ls $W', null], // bash prints W
  ['false; W=/a; echo $? $W', null],
  ['false; W=/a; echo ${?} $W', null],
  ['echo x; W=/a; echo $_ $W', null],
  ['W=/a\necho $LINENO $W', null],
  // --- null: any segment of the whole command that `inlineKeeps` refuses (review 2026-12-07, round 2) ---
  // (a) a background list that holds a compound command or a substitution
  ['W=/a && { true; true; } & echo $W', null],
  ['W=/a && (true; true) & echo $W', null],
  ['W=/a && if true; then true; fi & echo $W', null],
  ['W=/a && echo $(true; echo y) & echo $W', null],
  ['W=/a && true | { cat; true; } & echo $W', null],
  ['W=/a; true & echo $W', null], // a `&` after the assignment
  // a group, a substitution or a compound command anywhere, also after the assignment
  ['W=/a; (true); echo $W', null],
  ['W=/a; echo $(ls $W)', null], // the hook denies the substitution anyway
  ['W=/a; ($W/x)', null],
  ['W=/a; { echo $W; }', null],
  ['W=/a; echo {x,y} $W', null],
  // (b) a builtin in a spelling or a place that the command word shows
  ...[
    '\\. ./s.sh',
    '"source" ./s.sh',
    "'.' ./s.sh",
    '2>/dev/null . ./s.sh',
    '>x set -a',
    '"set" -a',
    '\\set -a',
    '\\eval D=/b',
    'S=.; $S ./s.sh',
    '(. ./s.sh; echo $D)',
    'case x in x) . ./s.sh;; esac',
    'f() { . ./s.sh; }; f',
  ].map((state) => [`D=/a; ${state}; echo $D`, null]),
  ['W=/a\n$W/bin/x', null], // a command word that is not a plain word in the source
  // (c) an allowed builtin or a syntax that assigns out of sight
  ...[
    'printf -v IFS :',
    'printf -vW /b',
    'print -vW /b',
    'print -rv IFS :',
    'for IFS in :; do true; done',
    '>x IFS=:',
    '2>/dev/null IFS=:',
    'IFS+=:',
    ': $((IFS=1))',
    ': $[IFS=1]',
    'case x in x) IFS=:;; esac',
  ].map((state) => [`P=a:b; ${state}; printf '%s\\n' $P`, null]),
  ['W=/a; W+=b; echo $W', null],
  // --- null: a shape that the parser or `inlineKeeps` misread (review 2026-12-07, round 3) ---
  // (a) a `\'` inside an ANSI-C string does not end it
  ["W=/a; echo $'\\''; . ./s.sh; echo \\'; echo $W", null],
  ["P=a:b; echo $'\\''; IFS=:; echo \\'; printf '[%s]\\n' $P", null],
  ["P=a:b; printf $'-v' IFS :; printf '[%s]\\n' $P", null],
  ["W=/a; echo $'\\'$W'; ls $W", null], // the name inside the string
  // (b) a zsh redirection that bash reads otherwise
  ...['>!', '>>|', '>>!', '&>!', '&>|', '&>>|', '2>!', '>&!', '>&|'].map((op) => [
    `W=/a; ${op} x . ./s.sh; echo $W`,
    null,
  ]),
  // (c) `printf` and `print`, whose `-v` can come from a read
  ["O=-vIFS; P=a:b; printf $O :; printf '[%s]\\n' $P", null],
  ["O=-vIFS; P=a:b; print $O :; printf '[%s]\\n' $P", null],
  ["W=/a; printf '%s' $W; print -r $W", null],
  // (d) a read that sees the dropped assignment
  ['false; W=/a; echo $((?)) $W', null],
  ['false; W=/a; echo $(( $? )) $W', null],
  // (e) a command word with a read, which the value would make an assignment
  ['W=x; ${W}a=1 env', null],
  ['W=x; x${W}=1 env', null],
  ['W=x; $W.a=1 env', null],
  // --- null: an assignment in a compound command can be conditional ---
  ['if c; then\n  W=/a\n  foo\nfi\nls $W', null],
  ['f() {\nW=/a\n}\nls $W', null],
  ['function f {\nW=/a\n}\nls $W', null],
  ['ls && {\nW=/a\n}\nls $W', null],
  ['(ls\nW=/a\nls $W)', null],
  // --- null: the assignment can fail to run, or runs in a subshell ---
  ['ls && W=/a; ls $W', null],
  ['ls || W=/a; ls $W', null],
  ['ls | W=/a; ls $W', null],
  ['ls & W=/a; ls $W', null],
  ['W=/a | ls $W', null],
  ['W=/a & ls $W', null],
  ['W=/a || ls $W', null],
  ['( W=/a; ls $W )', null],
  ['{ W=/a; ls $W; }', null],
  ['( ls ); W=/a; ls $W', null], // after a group
  // --- null: other shapes ---
  ['W=x; ; echo $W', null], // no command after the assignment
  ['W=/a; for W in x y; do echo $W; done', null], // a loop that assigns the name
  ['while true; do W=/a; ls $W; done', null], // an assignment in a loop
  ['W=/a; echo "$W', null], // an unterminated quote
  ['W=/a', null], // never read
  ['ls /a', null],
];

for (const [cmd, expected] of INLINE_CASES) {
  test(`inlineVariables: ${JSON.stringify(cmd).slice(0, 80)}`, () => {
    assert.equal(inlineVariables(cmd, {}), expected);
  });
}

test('inlineVariables gives null for a variable of the environment, which a child reads', () => {
  const command = 'NODE_ENV=test; node x.js $NODE_ENV';
  assert.equal(inlineVariables(command, { NODE_ENV: 'production' }), null);
  assert.equal(inlineVariables(command, {}), 'node x.js test');
});

// [command, the command with env before each VAR=val cmd, or null]
const ENV_PREFIX_CASES = [
  // --- rewritten ---
  ['NODE_ENV=test node --test', 'env NODE_ENV=test node --test'],
  [
    'NODE_ENV=test NODE_NO_WARNINGS=1 node --test t.js 2>&1 | tail -20',
    'env NODE_ENV=test NODE_NO_WARNINGS=1 node --test t.js 2>&1 | tail -20',
  ],
  ['npm ci && NODE_ENV=test node x.js', 'npm ci && env NODE_ENV=test node x.js'],
  ['A=1 node a.js | B=2 node b.js', 'env A=1 node a.js | env B=2 node b.js'],
  [`A="a b" C='$x' D="$HOME/x" node x.js`, `env A="a b" C='$x' D="$HOME/x" node x.js`],
  ['GIT_DIR=/r/.git git status', 'env GIT_DIR=/r/.git git status'],
  ['A= node x.js', 'env A= node x.js'],
  ['A=1 env B=2 node', 'env A=1 env B=2 node'],
  ['A=1 ./bin/x', 'env A=1 ./bin/x'],
  // --- null ---
  ['node x.js', null],
  ['env A=1 node', null],
  ['A=1', null],
  ['A=1; node x.js', null],
  ...[
    'read',
    'cd',
    'export',
    'source',
    '.',
    'command',
    'exec',
    'eval',
    'set',
    'printf',
    'echo',
    'time',
    '[[',
    'print',
    'whence',
    'test',
  ].map((builtin) => [`A=1 ${builtin} x`, null]),
  ...['$B', '`x`', '~/x', 'a:~/x', '*.md', 'a?', '[ab]', '{a,b}', '$(x)'].map((value) => [`A=${value} node`, null]),
  // an assignment that reads an earlier one of the same prefix (review 2026-12-07, (a))
  ...['"$A"', '"${A}"', '"$((A+1))"', '"${A:-x}"', '"x`echo $A`"', '"$1"'].map((value) => [
    `A=1 B=${value} node`,
    null,
  ]),
  ['B="$A" A=1 node', null],
  ['A=1 B="$E" C="${D}x" node', 'env A=1 B="$E" C="${D}x" node'], // reads of names that the prefix does not assign
  // a value that the shell reads otherwise as an argument (review 2026-12-07, (b) and (c))
  ['A==ls node', null], // zsh: `=ls` is a path
  ['A=(1) node', null], // an array
  ['A=x(1) node', null], // zsh: a glob qualifier
  ['A=1 $CMD x', null],
  ['A=1 "node" x', null],
  ['A=1 >out node', null],
  ['( A=1 node )', null],
  ['{ A=1 node; }', null],
  ['A=1 node && B=2 read x', null], // only one of two segments can be rewritten
  ['A=1 node "x', null], // an unterminated quote
  // a `\'` inside an ANSI-C string does not end it (review 2026-12-07, round 3, (a))
  ["echo $'\\'; A=1 node ' # '", null],
  ["A=1 B=$'a\\'b'\"$A\"'c' node", null], // a read of A outside the ANSI-C string
  ["A=$'x\\'y' node", "env A=$'x\\'y' node"],
];

for (const [cmd, expected] of ENV_PREFIX_CASES) {
  test(`prefixEnv: ${JSON.stringify(cmd).slice(0, 80)}`, () => {
    assert.equal(prefixEnv(cmd), expected);
  });
}

test('inlineVariables and prefixEnv give null for a command that is not a string', () => {
  for (const command of [undefined, null, 1, {}]) {
    assert.equal(inlineVariables(/** @type {any} */ (command), {}), null);
    assert.equal(prefixEnv(/** @type {any} */ (command)), null);
  }
});

// The rewrites' invariant: the rewritten command prints what the original prints, in each shell.
test('inlineVariables and prefixEnv: the rewritten command prints what the original prints, in bash and zsh', () => {
  const root = mkTempDir('bl-bash-guard-print-');
  writeFileSync(join(root, 'a.md'), 'a\n');
  mkdirSync(join(root, 'w d'));
  writeFileSync(join(root, 'w d', 'b.md'), 'b\n');
  const commands = [
    `W=${root}; cat $W/a.md "\${W}"/a.md`,
    `D=${root}/w; ls -d "$D d"; cd $D\\ d && cat b.md`,
    'A=x:y; echo $A ${A}z "$A"',
    'A=-n; echo $A x',
    'A=x; B=y; echo ${A}${B} $A/$B "{$A}" "~$A"',
    'A=x; echo ${A}_y "$A"z q="$A" $A >f; cat f; echo $A;echo $A|cat',
    'A=x; >g echo $A; cat g; : $A; [ -n $A ]',
    'W=d; F=a.md; mkdir -p $W ${W}-old; echo x >$W/log; ls nope 2>$W/err; cat <$W/log; cp $F $F.bak; cat ${F}.bak',
    'W=d; mkdir -p $W-x; ls -d ${W}-x $W-x; echo ${W}:/b ${W},c $W.',
    `X="a b" Y='$1' Z="$HOME" sh -c 'echo "$X|$Y|$Z"'`,
    `sort <<< $'b\\na' | X=1 sh -c 'cat; echo "$X"'`,
    `X=$'a\\'b' sh -c 'echo "$X"'`,
    "W=x; echo $'a\\'b' $W",
  ];
  const shells = ['bash', 'zsh'].filter(
    (shell) => shell === 'bash' || spawnSyncFiles(shell, ['-c', 'true'], { stdio: 'pipe' }).status === 0,
  );
  const run = (shell, command) => {
    const r = spawnSyncFiles(shell, ['-c', command], {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: root },
      encoding: 'utf8',
      stdio: 'pipe',
    });
    return [r.status, r.stdout, r.stderr];
  };
  for (const command of commands) {
    const inlined = inlineVariables(command, {}) ?? command;
    const rewritten = prefixEnv(inlined) ?? inlined;
    assert.notEqual(rewritten, command, command);
    for (const shell of shells) {
      const before = run(shell, command);
      assert.equal(before[0], 0, `${shell}: ${command}`);
      assert.deepEqual(run(shell, rewritten), before, `${shell}: ${command} → ${rewritten}`);
    }
  }
});

// Repository identity is the index a commit uses, read from disk, not where
// the selected path sits (review 2026-10-15, round 2).
function gitRepos() {
  const root = mkTempDir('bl-s867-repos-');
  // <root>/main: the backlog's main checkout; <root>/backlog: the backlog as
  // a linked worktree of it, so its Git directory is outside the backlog.
  const main = join(root, 'main');
  git(root, 'init', '-q', main);
  git(main, 'commit', '--allow-empty', '-qm', 'i');
  const backlog = join(root, 'backlog');
  git(main, 'worktree', 'add', '-q', '-b', 'b', backlog);
  git(main, 'worktree', 'add', '-q', '-b', 'o', join(root, 'other-wt'));
  // Repositories below the backlog: nested, bare, a submodule-style gitfile.
  git(root, 'init', '-q', join(backlog, 'vendor/nested'));
  git(root, 'init', '-q', '--bare', join(backlog, 'vendor/bare.git'));
  mkdirSync(join(main, '.git/modules'));
  git(root, 'init', '-q', '--separate-git-dir', join(main, '.git/modules/sub'), join(backlog, 'sub'));
  // A plain backlog (not a worktree) with a linked worktree inside its .git.
  const plain = join(root, 'plain');
  git(root, 'init', '-q', plain);
  git(plain, 'commit', '--allow-empty', '-qm', 'i');
  git(plain, 'worktree', 'add', '-q', '-b', 'w', join(root, 'plain-wt'));
  return { root, main, backlog, plain };
}

test('checkCommand identifies the selected repository rather than classifying it by lexical containment', () => {
  const { root, main, backlog, plain } = gitRepos();
  try {
    const at = (cwd, dir = backlog) => ({ backlogDir: dir, cwd });
    const denied = [
      ['git commit -m x', at(backlog)],
      ['git commit -m x', at(join(backlog, 'vendor'))],
      [`git -C ${backlog} commit -am x`, at(root)],
      [`git --git-dir=${main}/.git/worktrees/backlog --work-tree=${backlog} commit -m x`, at(root)],
      [`git --work-tree ${backlog} --git-dir ${main}/.git/worktrees/backlog commit -m x`, at(root)],
      [`git --git-dir=${backlog}/.git commit -m x`, at(root)], // the gitfile
      ['git --git-dir=../main/.git/worktrees/backlog commit -m x', at(backlog)],
      [`git --git-dir=/tmp/x/.git --git-dir=${main}/.git/worktrees/backlog commit -m x`, at(root)],
      ['git commit -m x', at(join(plain, '.git'), plain)], // inside the backlog's .git
      ['git commit -m x', at(plain, plain)],
    ];
    const allowed = [
      ['git commit -m x', at(join(backlog, 'vendor/nested'))], // nested repository
      [`git --git-dir=${backlog}/vendor/nested/.git commit -m x`, at(backlog)],
      [`git -C ${backlog}/vendor/nested commit -m x`, at(root)],
      ['git commit -m x', at(join(backlog, 'vendor/bare.git'))], // bare repository
      [`git --git-dir ${backlog}/vendor/bare.git commit -m x`, at(backlog)],
      ['git commit -m x', at(join(backlog, 'sub'))], // submodule gitfile
      ['git commit -m x', at(join(main, '.git/modules/sub'))],
      ['git commit -m x', at(main)], // the common checkout beside the backlog
      ['git commit -m x', at(join(root, 'other-wt'))], // a sibling linked worktree
      [`git --git-dir=${main}/.git/worktrees/other-wt --work-tree=${backlog} commit -m x`, at(backlog)],
      [`git --git-dir=${main}/.git/worktrees/backlog --git-dir=${main}/.git commit -m x`, at(backlog)],
      [`git --git-dir=${plain}/.git/worktrees/plain-wt commit -m x`, at(plain, plain)], // under <backlog>/.git
      ['git commit -m x', at(join(plain, '.git/worktrees/plain-wt'), plain)],
      ['git commit -m x', at(join(root, 'plain-wt'), plain)],
    ];
    for (const [cmd, where] of denied) {
      assert.deepEqual(checkCommand(cmd, where), ['backlog-commit'], `${cmd} in ${where.cwd}`);
    }
    for (const [cmd, where] of allowed) {
      assert.deepEqual(checkCommand(cmd, where), [], `${cmd} in ${where.cwd}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("checkCommand allows a whole-index commit through a linked worktree's distinct index", () => {
  const { root, main } = gitRepos();
  try {
    const linked = join(root, 'other-wt');
    const command = `git --git-dir=${main}/.git/worktrees/other-wt --work-tree=${linked} commit -m x`;
    assert.deepEqual(checkCommand(command, { backlogDir: main, cwd: root }), []);
    assert.deepEqual(checkCommand(`git --git-dir=${main}/.git commit -m x`, { backlogDir: main, cwd: linked }), [
      'backlog-commit',
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('commitTakesWholeIndex: options that take a value never count as a pathspec', () => {
  assert.equal(commitTakesWholeIndex(['--author', 'A <a@x>', '-m', 'x']), true);
  assert.equal(commitTakesWholeIndex(['-C', 'HEAD']), true);
  assert.equal(commitTakesWholeIndex(['-m', 'x', '>', '/tmp/out']), true);
  assert.equal(commitTakesWholeIndex(['-m', 'x', '--']), true);
  assert.equal(commitTakesWholeIndex(['-Sabc', '-m', 'x', 'f.md']), false);
});

// --- runHook: the messages are the backlog's partials guard-<rule> ---

/** A command that breaks each rule, and nothing else. */
const BREAKS = {
  cd: `cd ${W} && npm test`,
  'cd-git': `cd ${W} && git status && npm test`, // not only git, so not rewritten
  'env-prefix': 'IFS=, read a b', // a builtin, which env cannot run, so not rewritten
  'shell-construct': 'echo $(date)',
  'backlog-commit': 'git commit -m x',
  docker: 'docker stop x',
};

/** A partial that names its rule and both paths. */
const PARTIAL = (rule) => `${rule}: in {{backlog_dir}} under {{roost_dir}}\n`;

/**
 * A backlog (a git repo) at `<home>/<parent>/<name>`, with the partial
 * `guard-<rule>` of each of `rules` in `config/partials/`, and an empty
 * operator directory at `<home>/xdg/bl`.
 * @param {{ rules?: readonly string[], parent?: string, name?: string }} [shape]
 */
function guardBacklog({ rules = RULES, parent = 'ws', name = 'backlog' } = {}) {
  const home = mkTempDir('bl-bash-guard-');
  const backlog = join(home, parent, name);
  const partials = join(backlog, 'config', 'partials');
  mkdirSync(partials, { recursive: true });
  initRepo(backlog);
  for (const rule of rules) writeFileSync(join(partials, `guard-${rule}.mustache`), PARTIAL(rule));
  const xdg = join(home, 'xdg');
  mkdirSync(join(xdg, 'bl', 'partials'), { recursive: true });
  return { home, backlog, roost: dirname(backlog), xdg, operator: join(xdg, 'bl') };
}

/** The hook's input for `command`, which starts in `cwd`. */
const input = (command, cwd) => JSON.stringify({ tool_name: 'Bash', cwd, tool_input: { command } });

/** `runHook` in process for the backlog `b`, its operator dir from `XDG_CONFIG_HOME`; the reason, or `''`. */
function reasonOf(b, command, cwd = b.backlog) {
  const out = withEnv({ XDG_CONFIG_HOME: b.xdg }, () => runHook(input(command, cwd), { BL_BACKLOG_DIR: b.backlog }));
  if (out === '') return '';
  const { hookSpecificOutput } = JSON.parse(out);
  assert.equal(hookSpecificOutput.hookEventName, 'PreToolUse');
  assert.equal(hookSpecificOutput.permissionDecision, 'deny');
  return hookSpecificOutput.permissionDecisionReason;
}

test('every rule of RULES has a command that breaks it alone', () => {
  assert.deepEqual(Object.keys(BREAKS), [...RULES]);
  const b = guardBacklog();
  for (const [rule, command] of Object.entries(BREAKS)) {
    assert.deepEqual(checkCommand(command, { backlogDir: b.backlog, cwd: b.backlog }), [rule], rule);
  }
});

test('each rule denies its command with its partial, rendered with both paths; with no partial it allows', () => {
  for (const [rule, command] of Object.entries(BREAKS)) {
    const b = guardBacklog();
    assert.equal(reasonOf(b, command), `${rule}: in ${b.backlog} under ${b.roost}`, rule);
    const none = guardBacklog({ rules: RULES.filter((r) => r !== rule) });
    assert.equal(reasonOf(none, command), '', `${rule} with no partial`);
  }
});

test('several hits give their messages in the order of RULES; a hit with no partial is left out', () => {
  const command = Object.values(BREAKS).reverse().join('; ');
  const b = guardBacklog();
  assert.deepEqual(checkCommand(command, { backlogDir: b.backlog, cwd: b.backlog }), [...RULES]);
  const message = (rules) => rules.map((r) => `${r}: in ${b.backlog} under ${b.roost}`).join('\n\n');
  assert.equal(reasonOf(b, command), message(RULES));
  const some = guardBacklog({ rules: ['cd-git', 'docker'] });
  assert.equal(
    reasonOf(some, command),
    ['cd-git', 'docker'].map((r) => `${r}: in ${some.backlog} under ${some.roost}`).join('\n\n'),
  );
});

test("the operator's partial replaces the shop's, and a partial may name another", () => {
  const b = guardBacklog();
  writeFileSync(join(b.operator, 'partials', 'guard-docker.mustache'), 'mine: {{> guard-cd}}');
  assert.equal(reasonOf(b, 'docker stop x'), `mine: cd: in ${b.backlog} under ${b.roost}`);
});

test('runHook allows a tool other than Bash, and a command that breaks no rule', () => {
  const b = guardBacklog();
  const read = JSON.stringify({ tool_name: 'Read', tool_input: { command: 'for x' } });
  assert.equal(runHook(read, { BL_BACKLOG_DIR: b.backlog }), '');
  assert.equal(reasonOf(b, `git -C ${b.backlog} status`), '');
});

/** `runHook` in process for the backlog `b` with the hook input `payload`; its `hookSpecificOutput`, or `''`. */
function outputOf(b, payload) {
  const out = withEnv({ XDG_CONFIG_HOME: b.xdg }, () =>
    runHook(JSON.stringify(payload), { BL_BACKLOG_DIR: b.backlog }),
  );
  return out === '' ? '' : JSON.parse(out).hookSpecificOutput;
}

test('runHook rewrites cd-then-git with updatedInput and no decision', () => {
  const payload = (b) => ({
    tool_name: 'Bash',
    cwd: b.backlog,
    tool_input: { command: 'cd sub && git status', description: 'd', timeout: 5 },
  });
  const expected = (b) => ({
    hookEventName: 'PreToolUse',
    updatedInput: { command: `git -C ${b.backlog}/sub status`, description: 'd', timeout: 5 },
  });
  const b = guardBacklog();
  assert.deepEqual(outputOf(b, payload(b)), expected(b));
  const none = guardBacklog({ rules: RULES.filter((r) => r !== 'cd-git') });
  assert.deepEqual(outputOf(none, payload(none)), expected(none));
  // A git command after a pipe gets -C too, and a filter after a pipe stays.
  const piped = {
    tool_name: 'Bash',
    cwd: b.backlog,
    tool_input: { command: 'cd sub && git diff | git apply | head -5' },
  };
  const dir = `${b.backlog}/sub`;
  assert.deepEqual(outputOf(b, piped), {
    hookEventName: 'PreToolUse',
    updatedInput: { command: `git -C ${dir} diff | git -C ${dir} apply | head -5` },
  });
});

test('runHook: a command after a pipe that is no filter is not rewritten, and every rule it breaks denies it', () => {
  const b = guardBacklog();
  const message = (rules) => rules.map((r) => `${r}: in ${b.backlog} under ${b.roost}`).join('\n\n');
  assert.equal(reasonOf(b, `cd ${W} && git log | docker exec x y`), message(['cd-git', 'docker']));
  assert.equal(reasonOf(b, `cd ${W} && git ls-files -o | xargs rm`), message(['cd-git']));
});

test('runHook: a rule that the rewritten command breaks denies it', () => {
  const b = guardBacklog();
  const command = `cd ${b.backlog} && git commit -m x`;
  assert.equal(reasonOf(b, command), `backlog-commit: in ${b.backlog} under ${b.roost}`);
  // A git command after a pipe is checked in <dir> too.
  const tail = `cd ${b.backlog} && git log | git commit -m x`;
  assert.equal(reasonOf(b, tail, '/tmp'), `backlog-commit: in ${b.backlog} under ${b.roost}`);
  const none = guardBacklog({ rules: RULES.filter((r) => r !== 'backlog-commit') });
  const payload = {
    tool_name: 'Bash',
    cwd: none.backlog,
    tool_input: { command: `cd ${none.backlog} && git commit -m x` },
  };
  assert.deepEqual(outputOf(none, payload), {
    hookEventName: 'PreToolUse',
    updatedInput: { command: `git -C ${none.backlog} commit -m x` },
  });
});

test('runHook inlines a variable, then rewrites the cd-then-git it gives', () => {
  const b = guardBacklog();
  const rewrites = [
    [`W=${W}; cd $W && git status`, `git -C ${W} status`],
    ['NODE_ENV=test node --test', 'env NODE_ENV=test node --test'],
    ['npm ci && NODE_ENV=test node x.js', 'npm ci && env NODE_ENV=test node x.js'],
    [`W=${W}; git -C $W add a.md`, `git -C ${W} add a.md`],
  ];
  for (const [command, rewritten] of rewrites) {
    const payload = { tool_name: 'Bash', cwd: b.backlog, tool_input: { command, description: 'd' } };
    assert.deepEqual(
      outputOf(b, payload),
      { hookEventName: 'PreToolUse', updatedInput: { command: rewritten, description: 'd' } },
      command,
    );
  }
});

test("runHook: a rule that the rewritten command still breaks denies it, with only that rule's message", () => {
  const b = guardBacklog();
  const message = (rule) => `${rule}: in ${b.backlog} under ${b.roost}`;
  const denied = [
    [`W=${W}; cd $W && npm test`, 'cd'],
    ['NODE_ENV=test node $(cat f)', 'shell-construct'],
    [`cd ${W} && NODE_ENV=test npm test`, 'cd'],
    [`W=${b.backlog}; git -C $W commit -m x`, 'backlog-commit'],
    ['W="a b"; ls $W', 'shell-construct'],
    ['IFS=, read a b', 'env-prefix'],
  ];
  for (const [command, rule] of denied) assert.equal(reasonOf(b, command), message(rule), command);
});

// The command of review 2026-12-07 (round 1), whose rewrite the parser could not read. `inlineVariables`
// now refuses its heredoc, so the test reaches that refusal; no known input reaches `runHook`'s own
// `parseShell(next)` check (review 2026-12-07, round 2).
test('runHook denies a heredoc command that inlineVariables refuses, with every rule it breaks', () => {
  const b = guardBacklog();
  const message = (rules) => rules.map((r) => `${r}: in ${b.backlog} under ${b.roost}`).join('\n\n');
  const command = `cat <<EOF; W=/a\nbody\nEOF\necho $W; git -C ${b.backlog} commit -m x; docker rm c`;
  assert.equal(reasonOf(b, command), message(['shell-construct', 'backlog-commit', 'docker']));
});

// A command that a message names runs as written for any backlog path: both
// paths are shell words (`next/lib/shell-word.test.js` reads them back).
for (const name of ['queue', 'acme workspace', 'it$s', "o'brien", 'a;b&c', 'x$&y']) {
  test(`runHook renders the paths as shell words (${JSON.stringify(name)})`, () => {
    const b = guardBacklog({ parent: name, name: 'queue' });
    if (name === 'queue') assert.equal(shellWord(b.backlog), b.backlog);
    else assert.notEqual(shellWord(b.roost), b.roost);
    assert.equal(reasonOf(b, 'docker stop x'), `docker: in ${shellWord(b.backlog)} under ${shellWord(b.roost)}`);
  });
}

// --- the script, as Claude Code runs it ---

/**
 * Run the script with `stdin`, `BL_BACKLOG_DIR` the backlog `b` (none with
 * `null`), and `XDG_CONFIG_HOME` its operator dir.
 */
function script(stdin, b) {
  const env = { ...process.env, XDG_CONFIG_HOME: b?.xdg ?? '/nowhere' };
  delete env.BL_BACKLOG_DIR;
  if (b) env.BL_BACKLOG_DIR = b.backlog;
  return spawnSyncFiles(process.execPath, [HOOK], { input: stdin, encoding: 'utf8', env, stdio: 'pipe' });
}

test('the script denies on its stdin with the partial, and allows a command that breaks no rule', () => {
  const b = guardBacklog();
  const denied = script(input(BREAKS['cd-git'], b.backlog), b);
  assert.equal(denied.status, 0);
  assert.equal(denied.stderr, '');
  const out = JSON.parse(denied.stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, 'deny');
  assert.equal(out.permissionDecisionReason, `cd-git: in ${b.backlog} under ${b.roost}`);
  const allowed = script(input('npm test', b.backlog), b);
  assert.deepEqual([allowed.status, allowed.stdout, allowed.stderr], [0, '', '']);
  const rewritten = script(input(`cd ${W} && git status`, b.backlog), b);
  assert.deepEqual([rewritten.status, rewritten.stderr], [0, '']);
  assert.deepEqual(JSON.parse(rewritten.stdout), {
    hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { command: `git -C ${W} status` } },
  });
});

test('a bad stdin, no BL_BACKLOG_DIR or a throw allows, with one line on stderr', () => {
  const b = guardBacklog();
  // A partial that does not parse makes the render throw.
  writeFileSync(join(b.backlog, 'config', 'partials', 'guard-docker.mustache'), '{{#a}}x');
  const rows = [
    ['not json', b],
    [input(BREAKS['cd-git'], b.backlog), null],
    [input(BREAKS.docker, b.backlog), b],
  ];
  for (const [stdin, backlog] of rows) {
    const r = script(stdin, backlog);
    assert.equal(r.status, 0, stdin);
    assert.equal(r.stdout, '', stdin);
    assert.match(r.stderr, /^warning: the Bash guard allows the command: [^\n]+\n$/, stdin);
  }
});
