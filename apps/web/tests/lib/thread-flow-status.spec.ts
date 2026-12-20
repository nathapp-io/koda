import { elapsedSeconds, threadFlowStatus } from '~/lib/thread-flow-status'
import type { FleetFlowDto } from '~/lib/fleet-flows'

const flow = (id: string, state: string, createdAt: string, overrides: Partial<FleetFlowDto> = {}): FleetFlowDto => ({
  id,
  projectId: 'project-1',
  repoId: `repo-${id}`,
  threadId: 'thread-1',
  entry: 'THREAD',
  createdBy: { type: 'USER', id: 'user-1' },
  branch: 'main',
  specSha: 'sha',
  pinnedRunnerId: null,
  roles: { reviewer: 'reviewer', supervisor: 'supervisor' },
  costCapUsd: '1.00',
  spentUsd: '0.00',
  state,
  approval: null,
  stopReason: null,
  stopDetail: null,
  endedAt: null,
  createdAt,
  features: [],
  url: 'https://example.test/flow',
  ...overrides,
})

const created = (day: number) => `2026-12-${String(day).padStart(2, '0')}T10:00:00.000Z`

describe('threadFlowStatus', () => {
  it('AC-1: returns null for an empty flow list', () => {
    expect(threadFlowStatus([], [])).toBeNull()
  })

  it('AC-2: prefers the newest live flow over a newer completed flow', () => {
    const result = threadFlowStatus([flow('completed', 'COMPLETED', created(20)), flow('running', 'RUNNING', created(19))], [])
    expect(result?.flowId).toBe('running')
  })

  it('AC-3: counts all live flows including the selected flow', () => {
    const result = threadFlowStatus([flow('one', 'RUNNING', created(19)), flow('two', 'RUNNING', created(20))], [])
    expect(result?.liveCount).toBe(2)
  })

  it('AC-4: selects the newest flow when none are live', () => {
    const result = threadFlowStatus([flow('stopped', 'STOPPED', created(19)), flow('completed', 'COMPLETED', created(20))], [])
    expect(result?.flowId).toBe('completed')
  })

  it.each([
    [5, 'RUNNING', 'running'],
    [6, 'APPROVED', 'running'],
    [7, 'WAITING_ANSWER', 'needs'],
    [8, 'WAITING_MERGE', 'waiting_merge'],
    [9, 'STOPPED', 'stopped'],
    [10, 'COMPLETED', 'done'],
    [11, 'SOMETHING_NEW', 'running'],
  ] as const)('AC-%i: state %s yields kind %s', (_ac, state, kind) => {
    expect(threadFlowStatus([flow('flow-1', state, created(20))], [])?.kind).toBe(kind)
  })

  it('AC-12: preserves the stop reason', () => {
    const result = threadFlowStatus([flow('stopped', 'STOPPED', created(20), { stopReason: 'step_failed' })], [])
    expect(result?.stopReason).toBe('step_failed')
  })

  it("AC-13: preserves spentUsd as its original string", () => {
    const result = threadFlowStatus([flow('flow-1', 'RUNNING', created(20), { spentUsd: '0.04' })], [])
    expect(result?.spentUsd).toBe('0.04')
  })
})

describe('elapsedSeconds', () => {
  it('AC-14: returns elapsed whole seconds', () => {
    expect(elapsedSeconds('2026-12-20T10:00:00Z', Date.parse('2026-12-20T10:01:12Z'))).toBe(72)
  })

  it('AC-15: returns null when the start time is absent', () => {
    expect(elapsedSeconds(null, Date.now())).toBeNull()
  })
})
