/** The new-thread form's title limit in UTF-16 code units (buildThreadCreateSchema: z.string().max(200)). */
export const THREAD_TITLE_MAX_CHARS = 200
/** The API's message limit, THREAD_LIMITS.messageMaxBytes, in UTF-8 bytes. */
export const THREAD_MESSAGE_MAX_BYTES = 32768

export interface TicketThreadStartLink { path: string; query: { ticket: string } }
export interface TicketMessageCopy { link: (url: string) => string; shortened: string }
export interface TicketForThread { ref: string; title: string; description?: string | null }

/** `('web', 'WEB-3')` -> `{ path: '/web/threads/new', query: { ticket: 'WEB-3' } }`. */
export function ticketThreadStartLink(slug: string, ref: string): TicketThreadStartLink {
  return { path: `/${slug}/threads/new`, query: { ticket: ref } }
}

/** `<ref>: <title>` with control characters as spaces, cut to at most 200 UTF-16 code units without splitting a surrogate pair. */
export function ticketThreadTitle(ref: string, title: string): string {
  const cleanTitle = Array.from(title, character => {
    const codePoint = character.codePointAt(0) ?? 0
    return codePoint <= 0x1f || codePoint === 0x7f ? ' ' : character
  }).join('')
  let result = `${ref}: ${cleanTitle}`.slice(0, THREAD_TITLE_MAX_CHARS)
  const last = result.charCodeAt(result.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) result = result.slice(0, -1)
  return result.trimEnd()
}
