import { describe, expect, test } from '@jest/globals'
import { emptyLogState, logIsEmpty, logNotices } from '~/lib/fleet-log-view'
import type { FleetJobLogStreamDto } from '~/lib/fleet-log-types'

const summary = (over: Partial<FleetJobLogStreamDto> = {}): FleetJobLogStreamDto => ({
  stream: 'run', sizeBytes: 0, complete: false, truncated: false, source: 'stream', expired: false, updatedAt: 'x', ...over,
})

describe('logIsEmpty (R3-31)', () => {
  test('the fresher page decides; the list row is the fallback', () => {
    expect(logIsEmpty({ size: 0 }, summary({ sizeBytes: 50 }))).toBe(true)
    expect(logIsEmpty({ size: 9 }, summary({ sizeBytes: 0 }))).toBe(false)
    expect(logIsEmpty(null, summary({ sizeBytes: 0 }))).toBe(true)
    expect(logIsEmpty(null, summary({ sizeBytes: 4 }))).toBe(false)
  })

  test('no page and no row says nothing yet, so the filters stay visible while loading', () => {
    expect(logIsEmpty(null, null)).toBe(false)
  })
})

describe('logNotices for an empty log (R3-31)', () => {
  const base = { summary: summary(), legacySampled: false, view: null, jobTerminal: true, expired: false }

  test('an empty incomplete log shows the plain empty state, not "Log incomplete (0 B received)"', () => {
    expect(logNotices(base)).toEqual([])
    expect(logNotices({ ...base, summary: summary({ complete: false, sizeBytes: 0 }) })).toEqual([])
  })
})

describe('emptyLogState (R3-31 follow-up)', () => {
  test('a complete empty log is a plain empty log', () => {
    expect(emptyLogState({ complete: true, jobTerminal: true })).toBe('complete')
    expect(emptyLogState({ complete: true, jobTerminal: false })).toBe('complete')
  })

  test('an incomplete empty log of a finished job means the runner sent nothing (a crash, say)', () => {
    expect(emptyLogState({ complete: false, jobTerminal: true })).toBe('notReceived')
  })

  test('an incomplete empty log of a job still running is still waiting for the runner', () => {
    expect(emptyLogState({ complete: false, jobTerminal: false })).toBe('waiting')
  })
})
