import { reactive } from 'vue'
import { extractApiError } from './useApi'
import { deliveryKeyOf, emptyReviewJobState, emptyReviewRequestState } from '~/lib/thread-review'
import type { ThreadReviewJobState, ThreadReviewRequestState } from '~/lib/thread-review'
import type { ThreadActionResult } from '~/lib/thread-controller'
import type { PendingActionDto, ThreadApprovalDecision, ThreadPendingApprovalDto, ThreadWebTrust } from '~/lib/thread-types'

/**
 * Whole-branch review B3/B13: the page-owned review state.
 *
 * Every request's delivery, retry, held and sending state lives in `requests`, keyed by the active job and the
 * request row, so paging Needs you away or moving the review between the panel's pinned slot and the page column
 * remounts the components without losing a queued decision, a held policy request, retry information or a lock.
 * The batch lock, selection and frozen confirmation live per active job in `jobs`. The owning page creates one
 * state and marks it disposed on unmount; the batch coordinator reads it on every step.
 */
export interface ThreadReviewState {
  requests: Record<string, ThreadReviewRequestState>
  jobs: Record<string, ThreadReviewJobState>
  disposed: boolean
}

const EMPTY_REQUEST: Readonly<ThreadReviewRequestState> = Object.freeze(emptyReviewRequestState())
const EMPTY_JOB: Readonly<ThreadReviewJobState> = Object.freeze(emptyReviewJobState())

export function createThreadReviewRequestState(): ThreadReviewRequestState {
  return emptyReviewRequestState()
}

export function createThreadReviewJobState(): ThreadReviewJobState {
  return emptyReviewJobState()
}

export function createThreadReviewState(): ThreadReviewState {
  return {
    requests: reactive<Record<string, ThreadReviewRequestState>>({}),
    jobs: reactive<Record<string, ThreadReviewJobState>>({}),
    disposed: false,
  }
}

export function reviewStateKey(jobKey: string, rowKey: string): string {
  return `${jobKey}\u0000${rowKey}`
}

export function ensureReviewRequest(
  state: ThreadReviewState,
  jobKey: string,
  rowKey: string,
): ThreadReviewRequestState {
  const key = reviewStateKey(jobKey, rowKey)
  const existing = state.requests[key]
  if (existing !== undefined) return existing
  const created = reactive(createThreadReviewRequestState())
  state.requests[key] = created
  return created
}

export function readReviewRequest(
  state: ThreadReviewState,
  jobKey: string,
  rowKey: string,
): Readonly<ThreadReviewRequestState> {
  return state.requests[reviewStateKey(jobKey, rowKey)] ?? EMPTY_REQUEST
}

export function ensureReviewJob(state: ThreadReviewState, jobKey: string): ThreadReviewJobState {
  const existing = state.jobs[jobKey]
  if (existing !== undefined) return existing
  const created = reactive(createThreadReviewJobState())
  state.jobs[jobKey] = created
  return created
}

export function readReviewJob(state: ThreadReviewState, jobKey: string): Readonly<ThreadReviewJobState> {
  return state.jobs[jobKey] ?? EMPTY_JOB
}

export interface ApprovalDecisionInput {
  state: ThreadReviewRequestState
  approval: ThreadPendingApprovalDto
  decision: ThreadApprovalDecision
  grant?: ThreadWebTrust
  reviewKey: string
  allowed: boolean
  /** The card's ticking clock, when it has one; the helper also rechecks the real deadline. */
  now?: number
  decide: (id: string, decision: ThreadApprovalDecision, webTrust?: ThreadWebTrust) => Promise<ThreadActionResult>
  /** Clears the card's local trust confirmation when a decision starts. */
  clearConfirmation?: () => void
}

/**
 * Send or retry one runner approval decision, updating the shared per-request state.
 *
 * A `200` means the decision was queued to the runner, not applied: `sent` stays true until the runner's outcome
 * arrives on the thread. A held policy answer stores its request id; a refusal stores the message.
 */
export async function sendApprovalDecision(input: ApprovalDecisionInput): Promise<boolean> {
  const { state, approval } = input
  const deadline = input.now ?? Date.now()
  if (state.pendingId !== '' || state.busy || !input.allowed || state.refreshFailed
    || !(Date.parse(approval.expiresAt) > Date.now()) || !(Date.parse(approval.expiresAt) > deadline)) return false
  state.busy = true
  state.sent = false
  state.errorText = ''
  state.lastDecision = input.decision
  state.lastGrant = input.grant === undefined ? null : { grant: input.grant, key: input.reviewKey }
  input.clearConfirmation?.()
  const previousDelivery = deliveryKeyOf(approval.delivery)
  try {
    const result = input.grant === undefined
      ? await input.decide(approval.requestId, input.decision)
      : await input.decide(approval.requestId, input.decision, input.grant)
    if (result.ok) {
      state.sent = true
      state.refreshFailed = !!result.refreshFailed
      state.supersededDelivery = previousDelivery
    } else if (result.pendingApproval !== undefined) {
      state.pendingDelivery = previousDelivery
      state.pendingId = result.pendingApproval
    } else {
      state.errorText = extractApiError(result.error)
    }
    return result.ok && !result.refreshFailed
  } catch (error) {
    state.errorText = extractApiError(error)
    return false
  } finally {
    state.busy = false
  }
}

export interface ActionDecisionInput {
  state: ThreadReviewRequestState
  action: PendingActionDto
  decision: 'approve' | 'reject'
  allowed: boolean
  now?: number
  decide: (id: string, decision: 'approve' | 'reject') => Promise<unknown>
  onError?: (error: unknown) => void
}

/** Send one pending action decision, updating its shared request state; errors go to the caller's toast. */
export async function sendActionDecision(input: ActionDecisionInput): Promise<boolean> {
  const { state, action } = input
  const deadline = input.now ?? Date.now()
  if (!input.allowed || state.busy || state.completed
    || !(Date.parse(action.expiresAt) > Date.now()) || !(Date.parse(action.expiresAt) > deadline)) return false
  state.busy = true
  try {
    await input.decide(action.id, input.decision)
    state.completed = true
    return true
  } catch (error) {
    input.onError?.(error)
    return false
  } finally {
    state.busy = false
  }
}
