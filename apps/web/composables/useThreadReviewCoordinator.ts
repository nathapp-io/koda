import { getCurrentInstance, getCurrentScope, onBeforeUnmount, onScopeDispose, watchEffect } from 'vue'
import { useApprovalRequests } from '~/composables/useApprovalRequests'
import {
  createThreadReviewState, ensureReviewJob, ensureReviewRequest, readReviewJob, readReviewRequest,
  sendActionDecision, sendApprovalDecision,
} from '~/composables/useThreadReviewState'
import type { ThreadReviewState } from '~/composables/useThreadReviewState'
import {
  approvalQueued, approvalReviewKey, deliveryKeyOf, reviewRowEligible, reviewRowKeyOf, reviewRows, reviewSnapshotEntry,
} from '~/lib/thread-review'
import type { ReviewRow, ThreadReviewJobState, ThreadReviewRequestState } from '~/lib/thread-review'
import type { ThreadActionResult } from '~/lib/thread-controller'
import type {
  PendingActionDto, ThreadApprovalDecision, ThreadPendingApprovalDto, ThreadWebTrust,
} from '~/lib/thread-types'

/**
 * Whole-branch review B13: the batch coordinator belongs to the page, not to the review component.
 *
 * `Approve all` used to capture each card instance and call its `approve()`. When the review unmounted (paging,
 * placement change, navigation) the captured cards kept the props they had frozen with, so a request that was
 * replaced, removed or stopped being eligible could still be sent. This coordinator reads the live thread facts on
 * every step, validates each frozen snapshot entry against them and stops when the owning scope is disposed.
 *
 * `useThreadReviewCoordinator` never calls the transported decisions while it is being created; the action client is
 * captured in setup when the host provides a Nuxt context and falls back to a lazy lookup for harnesses.
 */
export interface ThreadReviewContext {
  activeJobKey(): string
  actions(): PendingActionDto[]
  approvals(): ThreadPendingApprovalDto[]
  isCreator(): boolean
  canAnswer(): boolean
  decideApproval(id: string, decision: ThreadApprovalDecision, webTrust?: ThreadWebTrust): Promise<ThreadActionResult>
  /** Optional action-decision transport override (tests / hosts without the Nuxt context). */
  decideAction?(id: string, decision: 'approve' | 'reject'): Promise<unknown>
  onActionError?(error: unknown): void
}

export interface ThreadReviewCoordinator {
  state: ThreadReviewState
  activeJobKey(): string
  ensureRequest(rowKey: string, jobKey?: string): ThreadReviewRequestState
  readRequest(rowKey: string, jobKey?: string): Readonly<ThreadReviewRequestState>
  ensureJob(jobKey?: string): ThreadReviewJobState
  readJob(jobKey?: string): Readonly<ThreadReviewJobState>
  runBatch(jobKey: string, frozen: readonly string[]): Promise<void>
}

export function useThreadReviewCoordinator(
  context: ThreadReviewContext,
  shared?: ThreadReviewState,
): ThreadReviewCoordinator {
  const state = shared ?? createThreadReviewState()
  if (getCurrentInstance() !== null) onBeforeUnmount(() => { state.disposed = true })
  else if (getCurrentScope() !== null) onScopeDispose(() => { state.disposed = true })

  let actionDecide = context.decideAction ?? null
  if (actionDecide === null) {
    try {
      actionDecide = useApprovalRequests().decide
    } catch {
      // A harness without a Nuxt runtime resolves the client lazily if an action is ever sent.
      actionDecide = null
    }
  }
  const dispatchAction = (id: string, decision: 'approve' | 'reject'): Promise<unknown> => {
    if (actionDecide === null) actionDecide = useApprovalRequests().decide
    return actionDecide(id, decision)
  }

  const activeJobKey = (): string => context.activeJobKey()
  const ensureRequest = (rowKey: string, jobKey: string = activeJobKey()): ThreadReviewRequestState =>
    ensureReviewRequest(state, jobKey, rowKey)
  const readRequest = (rowKey: string, jobKey: string = activeJobKey()): Readonly<ThreadReviewRequestState> =>
    readReviewRequest(state, jobKey, rowKey)
  const ensureJob = (jobKey: string = activeJobKey()): ThreadReviewJobState => ensureReviewJob(state, jobKey)
  const readJob = (jobKey: string = activeJobKey()): Readonly<ThreadReviewJobState> => readReviewJob(state, jobKey)

  // The review can be paged away when a runner acknowledges a held decision. A new delivery
  // settles the hold without waiting for a card to remount and poll the policy again.
  watchEffect(() => {
    const jobKey = activeJobKey()
    for (const approval of context.approvals()) {
      if (!approval.delivery) continue
      const rowKey = 'runner:' + approval.requestId
      const request = readRequest(rowKey, jobKey)
      if (request.pendingId && deliveryKeyOf(approval.delivery) !== request.pendingDelivery) {
        ensureRequest(rowKey, jobKey).pendingId = ''
      }
    }
  })

  function liveRows(jobKey: string): ReviewRow[] {
    return reviewRows(context.actions(), context.approvals(), {
      isCreator: context.isCreator(),
      canAnswer: context.canAnswer(),
      isCompleted: key => readReviewRequest(state, jobKey, key).completed,
    })
  }

  function fail(job: ThreadReviewJobState, rowKey: string | null): void {
    job.failed = true
    if (rowKey !== null) job.selected = rowKey
  }

  async function runBatch(jobKey: string, frozen: readonly string[]): Promise<void> {
    const job = ensureReviewJob(state, jobKey)
    if (state.disposed || job.sending) return
    job.sending = true
    job.failed = false
    try {
      for (let index = 0; index < frozen.length; index += 1) {
        if (state.disposed) break
        const item = frozen[index] ?? ''
        const rowKey = reviewRowKeyOf(item)
        if (rowKey === null) {
          fail(job, null)
          break
        }
        // The job can end or be replaced while an earlier acknowledgement is in flight.
        if (context.activeJobKey() !== jobKey) {
          fail(job, rowKey)
          break
        }
        const rows = liveRows(jobKey)
        const eligible = rows.filter(row => reviewRowEligible(row, readReviewRequest(state, jobKey, row.key), Date.now()))
        // The frozen item must still be eligible in the live thread, unchanged and in the same permission state.
        if (!eligible.some(row => reviewSnapshotEntry(row) === item)) {
          fail(job, rowKey)
          break
        }
        const row = rows.find(candidate => candidate.key === rowKey)
        if (row === undefined) {
          fail(job, rowKey)
          break
        }
        const requestState = ensureReviewRequest(state, jobKey, rowKey)
        if (requestState.busy || requestState.refreshFailed
          || (row.kind === 'runner' && approvalQueued(row.item, requestState))) {
          fail(job, rowKey)
          break
        }
        if (row.kind === 'runner') {
          const ok = await sendApprovalDecision({
            state: requestState,
            approval: row.item,
            decision: 'allow',
            reviewKey: approvalReviewKey(row.item),
            allowed: row.allowed,
            decide: context.decideApproval,
          })
          if (!ok) {
            fail(job, rowKey)
            break
          }
        } else {
          const ok = await sendActionDecision({
            state: requestState,
            action: row.item,
            decision: 'approve',
            allowed: row.allowed,
            decide: dispatchAction,
            onError: context.onActionError,
          })
          if (!ok) {
            fail(job, rowKey)
            break
          }
        }
      }
    } finally {
      job.sending = false
      job.confirmation = null
    }
  }

  return { state, activeJobKey, ensureRequest, readRequest, ensureJob, readJob, runBatch }
}
