import { reactive } from 'vue'

/**
 * web-ux-p2-fixes US-007 (finding 02-02): the unsent comment of each approval request, kept in
 * memory for the browser tab only.
 *
 * A reader collapses a row to look at another one and comes back: what they typed is still there.
 * The store is keyed by request id so one request's comment can never appear on another, and the
 * inbox clears an entry once its request settles (a decision, or a read that reports it settled).
 */
export interface ApprovalCommentDrafts {
  read: (requestId: string) => string
  write: (requestId: string, comment: string) => void
  clear: (requestId: string) => void
}

export function createApprovalCommentDrafts(): ApprovalCommentDrafts {
  const comments = reactive<Record<string, string>>({})
  return {
    read: requestId => comments[requestId] ?? '',
    write: (requestId, comment) => {
      if (comment === '') delete comments[requestId]
      else comments[requestId] = comment
    },
    clear: (requestId) => {
      delete comments[requestId]
    },
  }
}
