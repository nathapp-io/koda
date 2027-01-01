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
import { mockSkipOffersRetry } from '~/lib/mock-skip'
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

/**
 * worktree-cleanup US-009: one row's action bar. A worktree the runner reported removed offers no Publish, Plan or
 * Run — there is no checkout left to publish or hand off — whatever the thread's own state says.
 */
export function showWorktreeActionBar(thread: ThreadDetailDto, worktree: ThreadWorktreeDto, isCreator: boolean): boolean {
  return showActionBar(thread, isCreator) && !worktreeRemoved(worktree)
}

/**
 * web-ux-round4-leftovers US-005: a viewer who is not the creator cannot publish, plan or run from the thread page, so
 * the bar is replaced by one line naming who can. It shows only where the creator would see the bar itself: an archived
 * thread, a removed worktree and a thread whose send is disabled offer the creator nothing, so they explain nothing.
 */
export function showCreatorOnlyNotice(thread: ThreadDetailDto, worktree: ThreadWorktreeDto, isCreator: boolean): boolean {
  return !isCreator && showWorktreeActionBar(thread, worktree, true)
}

/** thread-grow-in-place US-014: stale is per worktree, so one row shows the banner while another does not. */
export function showStaleBanner(worktree: ThreadWorktreeDto): boolean {
  // worktree-cleanup US-009: a removed worktree is gone from the runner, and the banner's Discard is an action a
  // removed row must not offer — so a row the runner has reported removed shows no stale banner at all.
  if (worktreeRemoved(worktree)) return false
  return worktree.stale === true
}

/**
 * worktree-cleanup US-009: the runner reported this worktree gone (after a merged PR, or the idle TTL). A removed
 * worktree offers no Publish, Discard, Plan or Run; its row names the removal instead.
 */
export function worktreeRemoved(worktree: ThreadWorktreeDto): boolean {
  return worktree.removedAt !== null && worktree.removedAt !== undefined
}

/**
 * worktree-cleanup US-009: the "Draft not published" banner. `unpublished` is the API's own verdict (a live worktree
 * with written paths, or whose newest draft differs from the published spec), never re-derived here. The banner hides
 * itself while a thread job is active — a running job is still adding to the checkout — and shows nothing on a row
 * the runner has already reported removed.
 */
export function showDraftBanner(thread: ThreadDetailDto, worktree: ThreadWorktreeDto): boolean {
  return !worktreeRemoved(worktree) && worktree.unpublished === true && thread.activeJob === null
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
      // the page to count — only `read` needs something first: a written path, or (mock-publish) approved mocks that
      // are ahead or were skipped for a reason worth a retry. The API applies the same rule.
      const hasMocks = worktree.mocksAhead || mockSkipOffersRetry(worktree.mockSkipReason)
      if ((thread.mode ?? 'read') === 'read' && worktree.writtenPaths.length === 0 && !hasMocks) return blocked('nothingToPublish')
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
