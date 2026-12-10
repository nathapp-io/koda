import type { TranslateNamed } from '~/lib/fleet-budgets'
import type { ThreadDetailDto } from '~/lib/thread-types'

/**
 * pr-commands US-017: the copy the "Move to another runner" confirm asks with.
 *
 * A move ends the thread's session on its old runner and places the thread on a runner that is available now. It
 * carries nothing with it: a REPO thread in `ask` or `full` mode edits a worktree through the agent's own tools, so
 * whatever it has not published stays behind on the old runner — the confirm says so before the person commits to
 * the move. A PROJECT thread, a WORKSPACE thread and a `read`-mode REPO thread have no worktree to leave behind, so
 * their body carries no such warning.
 */

export interface MoveConfirmCopy {
  title: string
  body: string
  confirmLabel: string
}

/**
 * Can this thread be holding unpublished worktree changes? Only a REPO thread in `ask` or `full` mode has a
 * worktree the agent edits (thread-agents-modes); `read` never writes one.
 */
export function leavesChangesOnOldRunner(thread: Pick<ThreadDetailDto, 'kind' | 'mode'>): boolean {
  return thread.kind === 'REPO' && (thread.mode === 'ask' || thread.mode === 'full')
}

/** The title, body and button the move confirm shows for one thread. */
export function moveConfirmCopy(thread: Pick<ThreadDetailDto, 'kind' | 'mode'>, t: TranslateNamed): MoveConfirmCopy {
  return {
    title: t('fleet.threads.controls.moveTitle'),
    body: t(leavesChangesOnOldRunner(thread)
      ? 'fleet.threads.controls.moveBodyUnpublished'
      : 'fleet.threads.controls.moveBody'),
    confirmLabel: t('fleet.threads.controls.moveConfirm'),
  }
}
