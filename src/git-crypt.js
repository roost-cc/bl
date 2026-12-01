/**
 * git-crypt keys in linked worktrees.
 *
 * git-crypt keeps its keys in the main git directory, under `git-crypt/keys/`.
 * A linked worktree has its own git directory, so git-crypt's smudge filter
 * cannot find the key and a checkout of an encrypted file fails. Each caller
 * adds the worktree with `--no-checkout`, calls `linkGitCryptKeys`, and then
 * runs `git checkout`.
 */

import { existsSync, symlinkSync } from 'fs';
import { join } from 'path';
import { gitOut } from './child.js';

/**
 * If the repo at `repoPath` uses git-crypt, link its key directory into the
 * git directory of the linked worktree at `worktreePath`. A repo without a
 * git-crypt key is left as it is.
 * @param {string} repoPath  the main checkout
 * @param {string} worktreePath  a linked worktree of it, added with `--no-checkout`
 */
export function linkGitCryptKeys(repoPath, worktreePath) {
  const mainGitCrypt = join(repoPath, '.git', 'git-crypt');
  if (!existsSync(join(mainGitCrypt, 'keys', 'default'))) return;
  const linkPath = join(gitOut(worktreePath, ['rev-parse', '--absolute-git-dir']), 'git-crypt');
  if (!existsSync(linkPath)) symlinkSync(mainGitCrypt, linkPath);
}
