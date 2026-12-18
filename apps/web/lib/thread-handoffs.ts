import type { ThreadDetailDto, ThreadHandoff } from '~/lib/thread-types'

/** Worktrees own handoffs; use the aggregate only for older servers without worktree data. */
export function threadHandoffs(thread: ThreadDetailDto): Array<{ repoId: string | null; handoff: ThreadHandoff }> {
  return thread.worktrees === undefined
    ? [{ repoId: thread.repoId, handoff: thread.handoff }]
    : thread.worktrees.map(worktree => ({ repoId: worktree.repoId, handoff: worktree.handoff }))
}
