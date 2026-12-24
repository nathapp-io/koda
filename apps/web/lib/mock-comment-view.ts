/** What the viewer derives from a mock's comments. Every string here is untrusted and is shown as text only. */
import type { MockAnchor, MockCommentDto, MockCommentPrincipalDto } from './mock-comment-types'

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

/**
 * A sent comment the agent has not answered while the thread has an open turn. The assistant answers for the agent
 * too, so only a person's reply does not count.
 */
export function isAgentWorkingOn(comment: MockCommentDto, turnOpen: boolean): boolean {
  const { sentAt } = comment
  if (!turnOpen || sentAt === null || comment.parentId !== null || !isOpen(comment)) return false
  return !comment.replies.some(reply =>
    reply.author.type !== 'USER' && Date.parse(reply.createdAt) >= Date.parse(sentAt))
}

/** How an author is named wherever a name is shown or read aloud. */
export function authorLabel(author: MockCommentPrincipalDto, t: (key: string, named: Record<string, unknown>) => string): string {
  return author.type === 'ASSISTANT' ? t('fleet.mocks.comments.assistantFor', { name: author.name }) : author.name
}

// The API's `oneLine` and `quotable`, restated from `apps/api/src/fleet/mocks/mock-comment-rules.ts`.
const INVISIBLE =
  /(?!\u200C|\u200D|\uFE0E|\uFE0F)[\p{Default_Ignorable_Code_Point}\p{Bidi_Control}\p{Cs}\uFFF9-\uFFFB]/gu
const BLANK_RUN = /[\s\p{Cc}]+/gu
/** What reads as a double quote. The same list as the API's constant of this name, which a test compares. */
export const QUOTE_LIKE_CHARACTERS =
  '"\u201C\u201D\u201E\u201F\u00AB\u00BB\u300C\u300D\u300E\u300F\uFF02\u301D\u301E\u301F\uFF62\uFF63' +
  '\uFE41\uFE42\uFE43\uFE44\u2033\u2036\u02BA\u02DD\u02EE\u3003\u05F4\u275D\u275E'
const QUOTE_LIKE = new RegExp(`[${QUOTE_LIKE_CHARACTERS}]`, 'u')
// A run of quote-like characters and apostrophes, matched whole so the work stays linear.
const QUOTE_OR_APOSTROPHE_RUN = new RegExp(`['${QUOTE_LIKE_CHARACTERS}]+`, 'gu')

/** One line that cannot close the quotes it is shown between. */
const quotable = (value: string): string => value.replace(INVISIBLE, '').replace(BLANK_RUN, ' ').trim()
  .replace(QUOTE_OR_APOSTROPHE_RUN, run => (QUOTE_LIKE.test(run) ? "'" : run))

/** The element's name (its `data-mock-id`, else the last tag of its selector) and its text. The caller quotes the whole: it all comes from the mock. */
export function anchorLabel(anchor: MockAnchor): string {
  const last = anchor.selector.split(' > ').at(-1) ?? anchor.selector
  // A name that cleaning leaves empty would read as no name at all.
  const name = quotable(anchor.mockElementId ?? last.replace(/:nth-of-type\(\d+\)$/, '')) || quotable(last)
  const text = quotable(anchor.text)
  return text ? `${name}: ${text}` : name
}
