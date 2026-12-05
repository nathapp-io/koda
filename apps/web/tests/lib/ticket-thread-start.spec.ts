import { describe, expect, test } from '@jest/globals'
import {
  THREAD_MESSAGE_MAX_BYTES,
  THREAD_TITLE_MAX_CHARS,
  ticketThreadStartLink,
  ticketThreadTitle,
} from '~/lib/ticket-thread-start'

describe('ticketThreadStartLink', () => {
  test('AC-1: returns the project new-thread URL with the ticket query', () => {
    expect(ticketThreadStartLink('web', 'WEB-3')).toEqual({
      path: '/web/threads/new',
      query: { ticket: 'WEB-3' },
    })
  })
})

describe('ticketThreadTitle', () => {
  test('AC-2: prefixes the ticket ref to its title', () => {
    expect(ticketThreadTitle('WEB-3', 'Add CSV export')).toBe('WEB-3: Add CSV export')
  })

  test('AC-3: truncates long titles to 200 UTF-16 code units', () => {
    const result = ticketThreadTitle('WEB-3', 'a'.repeat(300))
    expect(result).toHaveLength(200)
    expect(result.startsWith('WEB-3: ')).toBe(true)
  })

  test('AC-4: truncates without leaving an unpaired surrogate', () => {
    const result = ticketThreadTitle('WEB-3', '😀'.repeat(150))
    expect(result.length).toBeLessThanOrEqual(200)
    for (let index = 0; index < result.length; index++) {
      const code = result.charCodeAt(index)
      if (code >= 0xd800 && code <= 0xdbff) {
        expect(index + 1).toBeLessThan(result.length)
        const next = result.charCodeAt(index + 1)
        expect(next >= 0xdc00 && next <= 0xdfff).toBe(true)
        index++
      }
      else expect(code < 0xdc00 || code > 0xdfff).toBe(true)
    }
  })

  test('AC-5: replaces control characters with spaces', () => {
    expect(ticketThreadTitle('WEB-3', 'Fix\tlogin\nnow')).toBe('WEB-3: Fix login now')
  })

  test('AC-6: trims trailing whitespace left by the character limit', () => {
    expect(ticketThreadTitle('WEB-3', `${'a'.repeat(192)} bcd`)).toBe(`WEB-3: ${'a'.repeat(192)}`)
  })
})

test('AC-7: exports the mirrored form and API limits', () => {
  expect(THREAD_TITLE_MAX_CHARS).toBe(200)
  expect(THREAD_MESSAGE_MAX_BYTES).toBe(32768)
})
