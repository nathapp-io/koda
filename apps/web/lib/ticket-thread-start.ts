/** The new-thread form's title limit in UTF-16 code units (buildThreadCreateSchema: z.string().max(200)). */
export const THREAD_TITLE_MAX_CHARS = 200
/** The API's message limit, THREAD_LIMITS.messageMaxBytes, in UTF-8 bytes. */
export const THREAD_MESSAGE_MAX_BYTES = 32768

export interface TicketThreadStartLink { path: string; query: { ticket: string } }
export interface TicketMessageCopy { link: (url: string) => string; shortened: string }
export interface TicketForThread { ref: string; title: string; description?: string | null; status?: string }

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

/** The UTF-8 bounded first message for a ticket-started thread. */
export function ticketFirstMessage(ticket: TicketForThread, ticketUrl: string, copy: TicketMessageCopy): string {
  const header = ticketThreadTitle(ticket.ref, ticket.title)
  const link = copy.link(ticketUrl)
  const description = ticket.description?.trim() ?? ''
  const linked = `${header}\n\n${link}`
  if (!description) return linked

  const full = `${header}\n\n${description}\n\n${link}`
  const encoder = new TextEncoder()
  if (encoder.encode(full).byteLength <= THREAD_MESSAGE_MAX_BYTES) return full

  const fixed = `${header}\n\n${copy.shortened}\n\n${link}`
  const fixedBytes = encoder.encode(fixed).byteLength
  if (fixedBytes > THREAD_MESSAGE_MAX_BYTES) return linked

  let budget = THREAD_MESSAGE_MAX_BYTES - fixedBytes - 2
  let prefix = ''
  if (budget > 0) {
    for (const character of description) {
      const characterBytes = encoder.encode(character).byteLength
      if (characterBytes > budget) break
      prefix += character
      budget -= characterBytes
    }
  }
  prefix = prefix.trimEnd()
  return prefix ? `${header}\n\n${prefix}\n\n${copy.shortened}\n\n${link}` : fixed
}
