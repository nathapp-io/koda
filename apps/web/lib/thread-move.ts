import type { TranslateNamed } from '~/lib/fleet-budgets'
import type { ThreadDetailDto } from '~/lib/thread-types'

/**
 * pr-commands US-017: the copy the "Move to another runner" confirm asks with.
 *
 * A move ends the thread's session on its old runner and places the thread on a runner that is available now. It
 * carries nothing with it: a thread in `ask` or `full` mode edits a worktree through the agent's own tools, so
 * whatever it has not published stays behind on the old runner — the confirm says so before the person commits to the
 * move. A WORKSPACE thread, a thread with no worktree and a `read`-mode thread have no worktree an agent edits, so
 * their body carries no such warning.
 *
 * thread-grow-in-place US-015: a PROJECT thread may now hold worktrees of its own, so it carries the warning too once
 * it has one in a write-capable mode.
 */

export interface MoveConfirmCopy {
  title: string
  body: string
  confirmLabel: string
}

/**
 * Can this thread be holding unpublished worktree changes? A thread an agent edits has a worktree — a REPO thread
 * always, a PROJECT thread once it has opened one — and only `ask` or `full` lets the agent write to it; `read` never
 * does. A WORKSPACE thread has no worktree at all.
 */
export function leavesChangesOnOldRunner(thread: Pick<ThreadDetailDto, 'kind' | 'mode' | 'worktrees'>): boolean {
  if (thread.kind === 'WORKSPACE') return false
  if (thread.mode !== 'ask' && thread.mode !== 'full') return false
  return thread.kind === 'REPO' || (thread.worktrees?.length ?? 0) > 0
}

/** The title, body and button the move confirm shows for one thread. */
export function moveConfirmCopy(thread: Pick<ThreadDetailDto, 'kind' | 'mode' | 'worktrees'>, t: TranslateNamed): MoveConfirmCopy {
  return {
    title: t('fleet.threads.controls.moveTitle'),
    body: t(leavesChangesOnOldRunner(thread)
      ? 'fleet.threads.controls.moveBodyUnpublished'
      : 'fleet.threads.controls.moveBody'),
    confirmLabel: t('fleet.threads.controls.moveConfirm'),
  }
}
