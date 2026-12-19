import type { Git } from '../executor/git';

/**
 * Fail-closed predicate for automatic worktree removal. `status --untracked-files=all` lists tracked changes and
 * untracked files but not gitignored ones (#702 R-L6): an ignored file never keeps a worktree, and goes with it. Design
 * §6.8 point 4 records that choice: thread worktrees hold specs and docs, which are never ignored.
 */
export async function worktreeIsSafe(git: Git, dir: string, headSha?: string): Promise<boolean> {
  try {
    const status = await git.run(['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: dir });
    if (status.code !== 0 || status.stdout.length !== 0) return false;

    const refs = await git.run(['for-each-ref', '--contains', 'HEAD', 'refs/remotes/origin'], { cwd: dir });
    if (refs.code !== 0) return false;
    if (refs.stdout.trim().length > 0) return true;
    if (headSha === undefined) return false;

    const result = await git.run(['rev-parse', '--verify', 'HEAD'], { cwd: dir });
    return result.code === 0 && result.stdout.trim() === headSha;
  } catch {
    return false;
  }
}
