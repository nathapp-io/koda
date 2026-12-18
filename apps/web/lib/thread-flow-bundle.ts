import { draftAhead } from './thread-spec-panel'
import type { ThreadWorktreeDto } from './thread-types'

export type BundleBarStep = 'publish' | 'start'

export function bundleBarState(worktrees: readonly ThreadWorktreeDto[]): BundleBarStep {
  return worktrees.some(worktree => worktree.writtenPaths.length > 0 || worktree.publishedSha === null || draftAhead(worktree))
    ? 'publish'
    : 'start'
}

export function bundleTotal(caps: readonly number[]): string {
  return caps.reduce((sum, cap) => sum + cap, 0).toFixed(2)
}

export function bundleBody(
  worktrees: readonly ThreadWorktreeDto[],
  caps: Record<string, number>,
  roles: { reviewer: string; supervisor: string },
): { repos: Array<{ repoId: string; specSha: string; costCapUsd: number }>; roles: { reviewer: string; supervisor: string } } {
  return {
    repos: worktrees.map(worktree => ({
      repoId: worktree.repoId,
      specSha: worktree.publishedSha ?? '',
      costCapUsd: caps[worktree.repoId] ?? 10,
    })),
    roles,
  }
}
