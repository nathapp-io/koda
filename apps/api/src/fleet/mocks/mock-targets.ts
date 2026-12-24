/** mock-flow-checks: which of a thread's mocks belong to the set of one of its worktrees. Pure (no I/O). */

/** The most repositories one mock can be aimed at. */
export const MAX_TARGET_REPOS = 10;
/** The longest repository id a target list takes. */
export const MAX_TARGET_REPO_ID = 200;

/** One worktree of the thread as the target rule reads it: live or removed, with what its spec declares. */
export interface TargetWorktree {
  repoId: string;
  latestSpecUiImpact: string | null;
  /** Null while the thread has the worktree open. Required, so a caller cannot pass the live ones only by mistake. */
  removedAt: Date | null;
}

/**
 * A mock with a list goes to the live worktrees it names. An id with no worktree in the thread is ignored, and a list
 * with none left counts as no list. A mock without one goes to the live worktrees whose spec says the UI changes, or
 * to every live worktree when none does. A repository without a live worktree gets nothing.
 *
 * A removed worktree keeps its say: its `changes` still counts when deciding whether any spec changes UI, and a list
 * that names it is still a list. So closing the one repository a mock was for does not send the mock to the others.
 * `worktrees` is every worktree of the thread, removed ones included.
 */
export function mocksForWorktree<T extends { targetRepoIds: readonly string[] }>(
  mocks: readonly T[],
  worktree: { repoId: string },
  worktrees: readonly TargetWorktree[],
): T[] {
  const live = new Set(worktrees.filter((row) => row.removedAt === null).map((row) => row.repoId));
  if (!live.has(worktree.repoId)) return [];
  const known = new Set(worktrees.map((row) => row.repoId));
  const changing = worktrees.filter((row) => row.latestSpecUiImpact === 'changes').map((row) => row.repoId);
  const byDefault = changing.length === 0 || changing.includes(worktree.repoId);
  return mocks.filter((mock) => {
    const named = mock.targetRepoIds.filter((repoId) => known.has(repoId));
    return named.length === 0 ? byDefault : named.includes(worktree.repoId);
  });
}
