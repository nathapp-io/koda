import type {
  PendingActionDto, ThreadApprovalDecision, ThreadApprovalDelivery, ThreadPendingApprovalDto, ThreadWebTrust,
} from './thread-types'

/**
 * Whole-branch review B3/B13: the shared review model.
 *
 * The review panel used to keep its queued/held/completed sets and each card's delivery, retry and sending state in
 * component refs, and `Approve all` called captured card instances. Paging or switching the Needs you placement then
 * unmounted the review and destroyed that state, while an unmounted card could still be asked to approve a request
 * its props no longer described. These types and pure helpers are the single vocabulary the page-owned state and
 * the components share, so a frozen batch is always checked against the live rows.
 */

/** One request's delivery, retry and sending state, keyed by active job + request row. */
export interface ThreadReviewRequestState {
  /** The API accepted a decision and the runner has not refused it (queued / awaiting acknowledgement). */
  sent: boolean
  /** The acknowledgement that was already on the request when the last accepted attempt started. */
  supersededDelivery: string
  /** The approval request id when a 202 answered instead of queueing (held policy request). */
  pendingId: string
  /** Delivery at submission of the held decision. Only supersede it if the policy executes. */
  pendingDelivery: string
  /** The decision a dropped or rejected acknowledgement can retry. */
  lastDecision: ThreadApprovalDecision | null
  /** The grant and the review key it was made for, so Retry resends it only while unchanged. */
  lastGrant: { grant: ThreadWebTrust; key: string } | null
  /** One send for this request is in flight. */
  busy: boolean
  /** The immediate API refusal shown next to the runner's own rejection. */
  errorText: string
  /** The API accepted but reloading the thread failed. */
  refreshFailed: boolean
  /** An action card's decision landed (hidden from the review list). */
  completed: boolean
}

/** The review's own per-active-job state: selection, batch lock and frozen confirmation. */
export interface ThreadReviewJobState {
  sending: boolean
  failed: boolean
  selected: string
  confirmation: string[] | null
}

export type ReviewRow =
  | { kind: 'action'; key: string; item: PendingActionDto; title: string; allowed: boolean }
  | { kind: 'runner'; key: string; item: ThreadPendingApprovalDto; title: string; allowed: boolean }

export interface ReviewRowsOptions {
  isCreator: boolean
  canAnswer: boolean
  /** True for a row already decided or completed in an earlier mount of the same job. */
  isCompleted?: (rowKey: string) => boolean
}

export function emptyReviewRequestState(): ThreadReviewRequestState {
  return {
    sent: false,
    supersededDelivery: '',
    pendingId: '',
    pendingDelivery: '',
    lastDecision: null,
    lastGrant: null,
    busy: false,
    errorText: '',
    refreshFailed: false,
    completed: false,
  }
}

export function emptyReviewJobState(): ThreadReviewJobState {
  return { sending: false, failed: false, selected: '', confirmation: null }
}

/** Build the review rows from the live thread fields. The key doubles as the list key and state key suffix. */
export function reviewRows(
  actions: readonly PendingActionDto[],
  approvals: readonly ThreadPendingApprovalDto[],
  options: ReviewRowsOptions,
): ReviewRow[] {
  const rows: ReviewRow[] = [
    ...actions.map(action => ({
      kind: 'action' as const,
      key: 'action:' + action.id,
      item: action,
      title: action.projectSlug + ' · ' + action.tool,
      allowed: options.isCreator && action.approvalId !== null,
    })),
    ...approvals.map(approval => ({
      kind: 'runner' as const,
      key: 'runner:' + approval.requestId,
      item: approval,
      title: approval.tool,
      allowed: options.canAnswer && !approval.delivery,
    })),
  ]
  const isCompleted = options.isCompleted
  return isCompleted === undefined ? rows : rows.filter(row => !isCompleted(row.key))
}

/** The frozen value a bulk confirmation compares: the row key and the whole request item as the reader saw it. */
export function reviewSnapshotEntry(row: ReviewRow): string {
  return JSON.stringify([row.key, row.item])
}

/** The row key a frozen snapshot entry names, or null when the entry is not one this module produced. */
export function reviewRowKeyOf(snapshotEntry: string): string | null {
  try {
    const parsed: unknown = JSON.parse(snapshotEntry)
    if (!Array.isArray(parsed) || typeof parsed[0] !== 'string') return null
    return parsed[0]
  } catch {
    return null
  }
}

/** Identifies one acknowledgement, so a reloaded copy of the same outcome is not mistaken for a new one. */
export function deliveryKeyOf(delivery: ThreadApprovalDelivery | undefined): string {
  return delivery === undefined ? '' : `${delivery.decision}|${delivery.result}|${delivery.detail ?? ''}|${delivery.at}`
}

/** The runner's rejection of the last attempt, or null when there is none to show. */
export function approvalRejection(
  approval: ThreadPendingApprovalDto,
  state: Pick<ThreadReviewRequestState, 'supersededDelivery'>,
): ThreadApprovalDelivery | null {
  const delivery = approval.delivery
  if (delivery === undefined || delivery.result !== 'rejected') return null
  return deliveryKeyOf(delivery) === state.supersededDelivery ? null : delivery
}

/** Queued: the API took the decision and the runner has not refused it. */
export function approvalQueued(
  approval: ThreadPendingApprovalDto,
  state: Pick<ThreadReviewRequestState, 'supersededDelivery' | 'sent'>,
): boolean {
  return approval.delivery?.result === 'ok' || (state.sent && approvalRejection(approval, state) === null)
}

/** The review key a Trust grant is bound to; also what lastGrant compares against on Retry. */
export function approvalReviewKey(approval: Pick<ThreadPendingApprovalDto, 'requestId' | 'webReview'>): string {
  return JSON.stringify([approval.requestId, approval.webReview ?? null])
}

/** Whether a row may be included in a batch right now (permissions, completion, held/queued, expiry). */
export function reviewRowEligible(
  row: ReviewRow,
  state: Pick<ThreadReviewRequestState, 'sent' | 'supersededDelivery' | 'pendingId' | 'completed'>,
  now: number,
): boolean {
  if (!row.allowed || state.completed || state.pendingId !== '') return false
  if (row.kind === 'runner' && approvalQueued(row.item, state)) return false
  return Date.parse(row.item.expiresAt) > now
}
