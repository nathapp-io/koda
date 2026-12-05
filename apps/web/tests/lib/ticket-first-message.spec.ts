import { describe, expect, test } from '@jest/globals'
import * as ticketThreadStart from '~/lib/ticket-thread-start'

const url = 'https://koda.test/web/tickets/WEB-3'
const copy = { link: (value: string) => `Ticket: ${value}`, shortened: 'SHORT' }
const ticket = (description?: string | null) => ({ ref: 'WEB-3', title: 'Add CSV export', description })
const ticketFirstMessage = (ticketThreadStart as unknown as {
  ticketFirstMessage: (ticket: { ref: string; title: string; description?: string | null }, url: string, copy: typeof copy) => string
}).ticketFirstMessage
const message = (description?: string | null, ticketUrl = url, copyValue = copy) =>
  ticketFirstMessage(ticket(description), ticketUrl, copyValue)
const bytes = (value: string) => new TextEncoder().encode(value).byteLength

function expectNoUnpairedSurrogates(value: string): void {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      expect(index + 1).toBeLessThan(value.length)
      const next = value.charCodeAt(index + 1)
      expect(next >= 0xdc00 && next <= 0xdfff).toBe(true)
      index++
    }
    else expect(code < 0xdc00 || code > 0xdfff).toBe(true)
  }
}

describe('ticketFirstMessage', () => {
  test('AC-1: includes the trimmed description between the header and ticket link', () => {
    expect(message('Export rows')).toBe(`${ticketThreadStart.ticketThreadTitle('WEB-3', 'Add CSV export')}\n\nExport rows\n\nTicket: ${url}`)
  })

  test('AC-2: omits a null description', () => {
    expect(message(null)).toBe(`WEB-3: Add CSV export\n\nTicket: ${url}`)
  })

  test('AC-3: omits a whitespace-only description', () => {
    expect(message('  \n ')).toBe(`WEB-3: Add CSV export\n\nTicket: ${url}`)
  })

  test('AC-4: trims leading and trailing description whitespace', () => {
    expect(message('\n  Export rows  \n')).toBe(`WEB-3: Add CSV export\n\nExport rows\n\nTicket: ${url}`)
  })

  test('AC-5: bounds long descriptions to exactly the UTF-8 byte limit', () => {
    expect(bytes(message('a'.repeat(40000)))).toBe(32768)
  })

  test('AC-6: marks a shortened description before the ticket link', () => {
    expect(message('a'.repeat(40000)).endsWith(`\n\nSHORT\n\nTicket: ${url}`)).toBe(true)
  })

  test('AC-7: preserves a full description exactly at the byte limit', () => {
    const header = 'WEB-3: Add CSV export'
    const description = 'a'.repeat(32768 - bytes(`${header}\n\n\n\nTicket: ${url}`))
    expect(bytes(`${header}\n\n${description}\n\nTicket: ${url}`)).toBe(32768)
    expect(message(description)).toBe(`${header}\n\n${description}\n\nTicket: ${url}`)
  })

  test('AC-8: uses the bounded ticket title as its first line', () => {
    const longTicket = { ref: 'WEB-3', title: 'a'.repeat(300) }
    const result = (ticketThreadStart as unknown as { ticketFirstMessage: (ticket: typeof longTicket, url: string, copy: typeof copy) => string })
      .ticketFirstMessage(longTicket, url, copy)
    expect(result.split('\n', 1)[0]).toBe(ticketThreadStart.ticketThreadTitle('WEB-3', longTicket.title))
  })

  test('AC-9: bounds an emoji description by UTF-8 bytes', () => {
    expect(bytes(message('😀'.repeat(10000)))).toBeGreaterThanOrEqual(32765)
    expect(bytes(message('😀'.repeat(10000)))).toBeLessThanOrEqual(32768)
  })

  test('AC-10: never splits a surrogate pair when shortening', () => {
    expectNoUnpairedSurrogates(message('😀'.repeat(10000)))
  })

  test('AC-11: trims trailing whitespace after limiting the description prefix', () => {
    const description = `${'a'.repeat(32680)}${' '.repeat(40)}${'b'.repeat(20)}`
    expect(message(description)).toBe(`WEB-3: Add CSV export\n\n${'a'.repeat(32680)}\n\nSHORT\n\nTicket: ${url}`)
  })

  test('AC-12: omits an empty description when fixed text leaves no room for it', () => {
    const prefix = 'WEB-3: Add CSV export\n\nSHORT\n\nTicket: '
    const longUrl = 'x'.repeat(32767 - bytes(prefix))
    expect(message('😀'.repeat(10), longUrl)).toBe(`${prefix}${longUrl}`)
  })

  test('AC-13: falls back to header and link when fixed shortened copy exceeds the limit', () => {
    const longUrl = 'x'.repeat(40000)
    expect(message(`Export rows${'a'.repeat(40000)}`, longUrl)).toBe(`WEB-3: Add CSV export\n\nTicket: ${longUrl}`)
  })
})
