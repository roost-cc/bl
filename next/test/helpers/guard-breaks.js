// A Bash command for each rule of the guard hook (`RULES`, `next/hooks/bash-guard.js`) that breaks
// that rule alone, and that no rewrite of the hook fixes, so the hook denies it with the rule's
// partial. The hook's tests and the seed test (`next/test/seed.test.js`) run them.

/** A worktree path, which the `cd` commands name. */
const W = '/home/alice/work/acme/worktrees/app.acme.com/f8-x';

/** A command that breaks each rule, and nothing else, in the order of `RULES`. */
export const GUARD_BREAKS = Object.freeze({
  cd: `cd ${W} && npm test`,
  'cd-git': `cd ${W} && git status && npm test`, // not only git, so not rewritten
  'env-prefix': 'IFS=, read a b', // a builtin, which env cannot run, so not rewritten
  'shell-construct': 'echo $(date)',
  'backlog-commit': 'git commit -m x', // when it starts in the backlog
  docker: 'docker stop x',
});
