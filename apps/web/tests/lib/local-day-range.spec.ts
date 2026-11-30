import { describe, expect, test } from '@jest/globals'
import { localDayBound } from '../../lib/local-day-range'

// A calendar day from the date filters is a local day: its start and its last millisecond, as instants.
describe('localDayBound', () => {
  test('a local day starts at its local midnight and ends at its last local millisecond', () => {
    expect(localDayBound('2026-10-01', false)).toBe(new Date(2026, 9, 1, 0, 0, 0, 0).toISOString())
    expect(localDayBound('2026-10-31', true)).toBe(new Date(new Date(2026, 10, 1).getTime() - 1).toISOString())
  })

  test('a value that is not a calendar day is returned unchanged', () => {
    expect(localDayBound('not-a-day', false)).toBe('not-a-day')
  })
})
