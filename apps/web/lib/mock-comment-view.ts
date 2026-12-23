/** What the viewer derives from a mock's comments. Every string here is untrusted and is shown as text only. */
import type { MockAnchor, MockCommentDto } from './mock-comment-types'

export const COMMENT_BODY_MAX = 4000

/** The open top-level comments the next send carries. */
export function unsentOf(comments: MockCommentDto[]): MockCommentDto[] {
  return comments.filter(entry =>
    entry.parentId === null && !entry.deleted && entry.resolvedAt === null && entry.sentAt === null)
}

/** The element's name (its `data-mock-id`, else the last tag of its selector) and its text. The caller quotes the whole: it all comes from the mock. */
export function anchorLabel(anchor: MockAnchor): string {
  const last = anchor.selector.split(' > ').at(-1) ?? anchor.selector
  const name = anchor.mockElementId ?? last.replace(/:nth-of-type\(\d+\)$/, '')
  return anchor.text ? `${name}: ${anchor.text}` : name
}
