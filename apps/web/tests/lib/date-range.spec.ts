import { describe, expect, test } from '@jest/globals'
import { dateRangeError } from '~/lib/date-range'

describe('dateRangeError', () => {
  test('AC-1: rejects a start date after the end date', () => {
    expect(dateRangeError('2026-12-15', '2026-12-10')).toBe('reversed')
  })

  test('AC-2: accepts equal and increasing date ranges', () => {
    expect(dateRangeError('2026-12-10', '2026-12-10')).toBeNull()
    expect(dateRangeError('2026-12-10', '2026-12-15')).toBeNull()
  })

  test('AC-3: accepts a range when either bound is empty', () => {
    expect(dateRangeError('', '2026-12-10')).toBeNull()
    expect(dateRangeError('2026-12-10', '')).toBeNull()
    expect(dateRangeError('', '')).toBeNull()
  })
})
