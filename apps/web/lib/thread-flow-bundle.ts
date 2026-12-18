import { draftAhead } from './thread-spec-panel'
import type { ThreadWorktreeDto } from './thread-types'

export type BundleBarStep = 'publish' | 'start'

/**
 * Branch fix B4: how long the approval bar waits for one worktree's publish outcome before reporting a timeout.
 * Publish runs on the runner, so the POST answering only means the job was dispatched.
 */
export const PUBLISH_CONFIRM_TIMEOUT_MS = 120_000

/**
 * The identity of a worktree's latest publish outcome: a completed publish or a failed one changes `lastWrite`,
 * and its commit/paths change with it. The approval bar snapshots this before asking for a publish and waits until
 * the thread it is given reports a different value for that worktree.
 */
export function publishOutcomeKey(worktree: Pick<ThreadWorktreeDto, 'lastWrite' | 'publishedSha' | 'writtenPaths'>): string {
  const write = worktree.lastWrite
  return [
    write?.kind ?? 'none',
    write?.jobId ?? '',
    write?.at ?? '',
    worktree.publishedSha ?? '',
    worktree.writtenPaths.join('\u0000'),
  ].join('|')
}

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
