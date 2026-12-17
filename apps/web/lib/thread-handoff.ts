/**
 * Fleet S5a thread handoff (C2/C3): pure action availability for Publish, Plan, Run and Discard.
 * No Vue imports; the API stays the authority, so these checks only decide what the page offers.
 * Each action is an ordered pipeline: the first failing check gives the reason.
 *
 * thread-grow-in-place US-014: the per-checkout state the actions read — the written paths, the published spec, the
 * worktree's own PLAN and RUN handoff and its stale flag — lives on the worktree row, so the strip offers one set of
 * actions per row. What stays thread-level comes from the thread: its mode, its active job and its session.
 */

import { isTerminalJobState } from '~/lib/fleet-jobs'
import { hasQueuedInput, isTurnRunning, sessionLabel } from '~/lib/thread-view'
import type { ChatMessageDto, ThreadDetailDto, ThreadWorktreeDto } from '~/lib/thread-types'

export type HandoffAction = 'publish' | 'plan' | 'run' | 'discard'

export type HandoffBlock =
  | 'nothingToPublish'
  | 'turnRunning'
  | 'handoffBusy'
  | 'notPublished'
  | 'sessionActive'
  | 'notPlanned'
  | 'planNotCompleted'

export interface HandoffActionState {
  enabled: boolean
  reason: HandoffBlock | null
}

export function showActionBar(thread: ThreadDetailDto, isCreator: boolean): boolean {
  // thread-grow-in-place US-014: a PROJECT thread with a worktree runs Publish, Discard, Plan and Run exactly as a
  // REPO thread does, so the bar is no longer limited by kind — the strip renders a row only for a thread's worktrees,
  // and the API still refuses a thread with none (`threads.noWorktree`).
  return isCreator && thread.archivedAt === null && thread.sendRefusal !== 'disabled'
}

/** thread-grow-in-place US-014: stale is per worktree, so one row shows the banner while another does not. */
export function showStaleBanner(worktree: ThreadWorktreeDto): boolean {
  return worktree.stale === true
}

export function showKodaToolsNotice(thread: ThreadDetailDto): boolean {
  return thread.session?.state === 'live' && thread.session.kodaToolsUnavailableOn !== undefined
}

/** S5b 1c-b-D16: a live PROJECT session on a runner without projectCode cannot read the project's repos. */
export function showProjectCodeNotice(thread: ThreadDetailDto): boolean {
  return thread.session?.state === 'live' && thread.session.projectCodeUnavailableOn !== undefined
}

const COMPLETED = 'COMPLETED'

const blocked = (reason: HandoffBlock): HandoffActionState => ({ enabled: false, reason })
const allowed: HandoffActionState = { enabled: true, reason: null }

/** True while the PLAN or the RUN of this worktree has a job that is not terminal. */
export function isHandoffBusy(worktree: ThreadWorktreeDto): boolean {
  const { plan, run } = worktree.handoff
  return [plan, run].some(job => job !== null && !isTerminalJobState(job.state))
}

/**
 * The availability of one handoff action. A live session does not block Publish (the API sends
 * THREAD_PUBLISH to it); a running turn or a starting/closing session does. Plan, Run and Discard
 * are blocked by any active THREAD job (`activeJob` is non-null).
 *
 * thread-steer US-007: a message that is `steering` or `waiting` is queued input — the thread still owes that turn — so
 * it keeps Publish busy exactly as a streaming message does.
 */
export function handoffActionState(
  thread: ThreadDetailDto,
  worktree: ThreadWorktreeDto,
  messages: readonly ChatMessageDto[],
  action: HandoffAction,
): HandoffActionState {
  const turnOpen = isTurnRunning(messages) || hasQueuedInput(messages)
  switch (action) {
    case 'publish': {
      // thread-agents-modes (branch fix B1): `writtenPaths` counts write_doc only. An `ask`/`full` turn edits the
      // worktree through the agent's own tools, so its publish carries the runner's own diff and there is nothing for
      // the page to count — only `read` needs a written path first. The API applies the same rule.
      if ((thread.mode ?? 'read') === 'read' && worktree.writtenPaths.length === 0) return blocked('nothingToPublish')
      if (isHandoffBusy(worktree)) return blocked('handoffBusy')
      const label = sessionLabel(thread)
      if (turnOpen || label === 'starting' || label === 'closing') return blocked('turnRunning')
      return allowed
    }
    case 'plan': {
      if (!worktree.specPublished) return blocked('notPublished')
      if (isHandoffBusy(worktree)) return blocked('handoffBusy')
      if (thread.activeJob !== null) return blocked('sessionActive')
      return allowed
    }
    case 'run': {
      const plan = worktree.handoff.plan
      if (plan === null) return blocked('notPlanned')
      if (isHandoffBusy(worktree)) return blocked('handoffBusy')
      if (plan.state !== COMPLETED) return blocked('planNotCompleted')
      if (thread.activeJob !== null) return blocked('sessionActive')
      return allowed
    }
    case 'discard': {
      if (isHandoffBusy(worktree)) return blocked('handoffBusy')
      if (thread.activeJob !== null) return blocked('sessionActive')
      return allowed
    }
  }
}
