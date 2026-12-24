/** mock-flow-checks: which of a thread's mocks belong to the set of one of its worktrees. Pure (no I/O). */

/** The most repositories one mock can be aimed at. */
export const MAX_TARGET_REPOS = 10;
/** The longest repository id a target list takes. */
export const MAX_TARGET_REPO_ID = 200;

/**
 * A mock with a list goes to the live worktrees it names. An id without a live worktree is ignored, and a list with
 * none left counts as no list. A mock without one goes to the live worktrees whose spec says the UI changes, or to
 * every live worktree when none does. A repository without a live worktree gets nothing.
 */
export function mocksForWorktree<T extends { targetRepoIds: readonly string[] }>(
  mocks: readonly T[],
  worktree: { repoId: string },
  liveWorktrees: readonly { repoId: string; latestSpecUiImpact: string | null }[],
): T[] {
  const live = new Set(liveWorktrees.map((row) => row.repoId));
  if (!live.has(worktree.repoId)) return [];
  const changing = liveWorktrees.filter((row) => row.latestSpecUiImpact === 'changes').map((row) => row.repoId);
  const byDefault = changing.length === 0 || changing.includes(worktree.repoId);
  return mocks.filter((mock) => {
    const named = mock.targetRepoIds.filter((repoId) => live.has(repoId));
    return named.length === 0 ? byDefault : named.includes(worktree.repoId);
  });
}
