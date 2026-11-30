import { describe, expect, test } from '@jest/globals'
import { groupTimelineEvents } from '~/lib/fleet-timeline'
import type { FleetJobEventDto } from '~/lib/fleet-types'

const ev = (seq: number, type: string, payload: Record<string, unknown> = {}, runnerSeq: number | null = null): FleetJobEventDto => ({
  id: `e${seq}`, seq, leaseEpoch: 1, runnerSeq, type, payload, createdAt: '2026-11-30T00:00:00.000Z',
} as unknown as FleetJobEventDto)

describe('groupTimelineEvents (R3-30)', () => {
  test('consecutive bare status updates fold into one row with a count', () => {
    const groups = groupTimelineEvents([
      ev(1, 'state', { to: 'RUNNING' }),
      ev(2, 'snapshot', {}), ev(3, 'snapshot', {}), ev(4, 'snapshot', {}),
      ev(5, 'lifecycle', { level: 'info', message: 'x' }),
      ev(6, 'snapshot', {}),
    ])
    expect(groups.map((g) => [g.entry.kind, g.count])).toEqual([
      ['transition', 1], ['snapshot', 3], ['lifecycle', 1], ['snapshot', 1],
    ])
  })

  test('a status update that carries what changed is never folded', () => {
    const groups = groupTimelineEvents([
      ev(1, 'snapshot', { currentStoryId: 'US-001' }),
      ev(2, 'snapshot', { currentStoryId: 'US-001' }),
    ])
    expect(groups.map((g) => g.count)).toEqual([1, 1])
  })

  test('runner state events are dropped before grouping, so they do not split a run of status updates', () => {
    const groups = groupTimelineEvents([
      ev(1, 'snapshot', {}),
      ev(2, 'state', { to: 'RUNNING', reason: 'x' }, 7),
      ev(3, 'snapshot', {}),
    ])
    expect(groups).toHaveLength(1)
    expect(groups[0].count).toBe(2)
  })
})

describe('groupTimelineEvents time span and inputs (R3-30 follow-up)', () => {
  const at = (seq: number, createdAt: string, type: string, payload: Record<string, unknown> = {}) =>
    ({ id: `e${seq}`, seq, leaseEpoch: 1, runnerSeq: null, type, payload, createdAt } as unknown as FleetJobEventDto)

  test('a folded row keeps its first timestamp and records the last one, so the row spans the run', () => {
    const groups = groupTimelineEvents([
      at(1, '2026-11-30T10:00:00.000Z', 'snapshot'),
      at(2, '2026-11-30T10:05:00.000Z', 'snapshot'),
      at(3, '2026-11-30T10:09:00.000Z', 'snapshot'),
    ])
    expect(groups).toHaveLength(1)
    expect(groups[0]).toMatchObject({ createdAt: '2026-11-30T10:00:00.000Z', lastAt: '2026-11-30T10:09:00.000Z', count: 3 })
  })

  test('a single row has its own time as its last time', () => {
    const groups = groupTimelineEvents([at(1, '2026-11-30T10:00:00.000Z', 'log', { text: 'x' })])
    expect(groups[0].lastAt).toBe('2026-11-30T10:00:00.000Z')
  })

  test('the input events are not mutated', () => {
    const events = [at(1, '2026-11-30T10:00:00.000Z', 'snapshot'), at(2, '2026-11-30T10:01:00.000Z', 'snapshot')]
    const before = JSON.stringify(events)
    groupTimelineEvents(events)
    expect(JSON.stringify(events)).toBe(before)
  })
})
