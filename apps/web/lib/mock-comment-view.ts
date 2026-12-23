/** What the viewer derives from a mock's comments. Every string here is untrusted and is shown as text only. */
import type { MockAnchor, MockCommentDto } from './mock-comment-types'

export const COMMENT_BODY_MAX = 4000

/**
 * A top-level comment that still waits for an answer, as the API's `openComments` counts it. A deleted one (kept for
 * its replies) does not: nobody can resolve it, so it is listed with the resolved ones.
 */
export function isOpen(comment: MockCommentDto): boolean {
  return !comment.deleted && comment.resolvedAt === null
}

/** The open top-level comments the next send carries. */
export function unsentOf(comments: MockCommentDto[]): MockCommentDto[] {
  return comments.filter(entry =>
    entry.parentId === null && isOpen(entry) && entry.sentAt === null)
}

// The API's `oneLine` and `quotable` (`mock-comment-rules.ts`), with the typographic quotes a reader also takes as closing one.
const INVISIBLE =
  /(?!\u200C|\u200D|\uFE0E|\uFE0F)[\p{Default_Ignorable_Code_Point}\p{Bidi_Control}\p{Cs}\uFFF9-\uFFFB]/gu
const BLANK_RUN = /[\s\p{Cc}]+/gu
const DOUBLE_QUOTE = /["\u00AB\u00BB\u201C-\u201F\u300C-\u300F]/g

/** One line that cannot close the quotes it is shown between. */
const quotable = (value: string): string =>
  value.replace(INVISIBLE, '').replace(BLANK_RUN, ' ').trim().replace(DOUBLE_QUOTE, "'")

/** The element's name (its `data-mock-id`, else the last tag of its selector) and its text. The caller quotes the whole: it all comes from the mock. */
export function anchorLabel(anchor: MockAnchor): string {
  const last = anchor.selector.split(' > ').at(-1) ?? anchor.selector
  const name = anchor.mockElementId ?? last.replace(/:nth-of-type\(\d+\)$/, '')
  const text = quotable(anchor.text)
  return text ? `${quotable(name)}: ${text}` : quotable(name)
}
