import { elapsedSeconds, flowStageOf, threadFlowStatus } from '~/lib/thread-flow-status'
import type { FleetFlowFeatureDto, FleetFlowJobDto } from '~/lib/fleet-flows'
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
  approval: null, uiMockGap: null, uiMockGapAcked: false,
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

  it('US-004 AC-1/AC-2: identifies a pending approval and preserves null approval id', () => {
    const waiting = flow('waiting', 'PENDING', created(20), { approval: { mode: 'REQUEST', approverId: null, approvedAt: null, approvalRequestId: 'ask1' } })
    const waitingStatus = threadFlowStatus([waiting], [])
    expect(waitingStatus?.kind).toBe('approval')
    expect(waitingStatus?.approvalRequestId).toBe('ask1')
    const pending = threadFlowStatus([flow('pending', 'PENDING', created(20))], [])
    expect(pending?.kind).toBe('running')
    expect(pending?.approvalRequestId).toBeNull()
  })

  it('US-004 AC-3: pending approval has four pending stages', () => {
    const waiting = flow('waiting', 'PENDING', created(20), { approval: { mode: 'REQUEST', approverId: null, approvedAt: null, approvalRequestId: 'ask1' } })
    const stages = threadFlowStatus([waiting], [])?.stages
    expect(stages).toHaveLength(4)
    expect(stages?.every(stage => stage.state === 'pending')).toBe(true)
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

const feature = (name: string, state: string, currentStep: string | null = null, overrides: Partial<FleetFlowFeatureDto> = {}): FleetFlowFeatureDto => ({
  feature: name,
  specPath: `${name}/spec.md`,
  branch: null,
  dependsOn: [],
  state,
  currentStep,
  prNumber: null,
  questionsJobId: null,
  questions: null,
  answers: null,
  answeredAt: null, mockPaths: [], mockRefsMissing: [],
  ...overrides,
})

const job = (id: string, featureName: string, step: string, queuedAt: string, finishedAt: string | null = null): FleetFlowJobDto => ({
  id, feature: featureName, step, command: 'run', state: 'RUNNING', costUsd: '0', queuedAt, finishedAt,
})

describe('US-002 flow derivation', () => {
  it("AC-1: maps PRD_REVIEW to PLAN", () => expect(flowStageOf('PRD_REVIEW')).toBe('PLAN'))
  it("AC-2: maps FIX to REVIEW", () => expect(flowStageOf('FIX')).toBe('REVIEW'))
  it("AC-3: returns null for an unknown step", () => expect(flowStageOf('UNKNOWN')).toBeNull())

  it('AC-4: derives stage states from the active feature current step', () => {
    const result = threadFlowStatus([flow('f', 'RUNNING', created(20), { features: [feature('A', 'RUNNING', 'PLAN')] })], [])
    expect(result?.stages).toEqual([
      { stage: 'SPEC_REVIEW', state: 'done' }, { stage: 'PLAN', state: 'current' },
      { stage: 'RUN', state: 'pending' }, { stage: 'REVIEW', state: 'pending' },
    ])
  })
  it('AC-5: reports the next stage after PLAN', () => {
    const result = threadFlowStatus([flow('f', 'RUNNING', created(20), { features: [feature('A', 'RUNNING', 'PLAN')] })], [])
    expect(result?.nextStage).toBe('RUN')
  })
  it('AC-6: marks a stopped feature current stage as failed', () => {
    const result = threadFlowStatus([flow('f', 'STOPPED', created(20), { features: [feature('A', 'STOPPED', 'SPEC_REVIEW')] })], [])
    expect(result?.stages).toEqual([
      { stage: 'SPEC_REVIEW', state: 'failed' }, { stage: 'PLAN', state: 'pending' },
      { stage: 'RUN', state: 'pending' }, { stage: 'REVIEW', state: 'pending' },
    ])
  })
  it('AC-7: marks every stage done for a completed flow', () => {
    const result = threadFlowStatus([flow('f', 'COMPLETED', created(20), { features: [feature('A', 'COMPLETED')] })], [])
    expect(result?.stages.every(({ state }) => state === 'done')).toBe(true)
  })
  it('AC-8: marks only REVIEW waiting for merge', () => {
    const result = threadFlowStatus([flow('f', 'WAITING_MERGE', created(20), { features: [feature('A', 'RUNNING')] })], [])
    expect(result?.stages).toEqual([
      { stage: 'SPEC_REVIEW', state: 'done' }, { stage: 'PLAN', state: 'done' },
      { stage: 'RUN', state: 'done' }, { stage: 'REVIEW', state: 'waiting' },
    ])
  })
  it('AC-9: selects the first unfinished feature in list order', () => {
    const result = threadFlowStatus([flow('f', 'RUNNING', created(20), { features: [feature('merged', 'MERGED'), feature('running', 'RUNNING'), feature('pending', 'PENDING')] })], [])
    expect(result?.feature).toBe('running')
  })
  it('AC-10: selects the last feature when all are finished', () => {
    const result = threadFlowStatus([flow('f', 'COMPLETED', created(20), { features: [feature('ready', 'READY'), feature('completed', 'COMPLETED')] })], [])
    expect(result?.feature).toBe('completed')
  })
  it('AC-11: matches jobs by active feature and step, preferring unfinished jobs', () => {
    const result = threadFlowStatus([flow('f', 'RUNNING', created(20), { features: [feature('active', 'RUNNING', 'PLAN'), feature('other', 'RUNNING')] })], [
      job('active-job', 'active', 'PLAN', created(19), null), job('other-job', 'other', 'PLAN', created(21), null),
    ])
    expect(result?.currentJobId).toBe('active-job')
  })
  it('AC-12: uses the matching job queuedAt as stepStartedAt', () => {
    const queuedAt = created(19)
    const result = threadFlowStatus([flow('f', 'RUNNING', created(20), { features: [feature('active', 'RUNNING', 'PLAN')] })], [job('job', 'active', 'PLAN', queuedAt)])
    expect(result?.stepStartedAt).toBe(queuedAt)
  })
  it('AC-13: returns null job id when no job matches the current step', () => {
    const result = threadFlowStatus([flow('f', 'RUNNING', created(20), { features: [feature('active', 'RUNNING', 'PLAN')] })], [job('job', 'active', 'RUN', created(19))])
    expect(result?.currentJobId).toBeNull()
  })
  it('AC-14: counts unanswered questions on the active feature', () => {
    const result = threadFlowStatus([flow('f', 'WAITING_ANSWER', created(20), { features: [feature('active', 'WAITING_ANSWER', 'PLAN', { questions: [{ id: 'q1', question: 'one' }, { id: 'q2', question: 'two' }] })] })], [])
    expect(result?.questionCount).toBe(2)
  })
  it('AC-15: takes the PR number from the last feature of a completed flow', () => {
    const result = threadFlowStatus([flow('f', 'COMPLETED', created(20), { features: [feature('last', 'COMPLETED', null, { prNumber: 8 })] })], [])
    expect(result?.prNumber).toBe(8)
  })
  it('AC-16: leaves every stage pending for an unknown active step', () => {
    const result = threadFlowStatus([flow('f', 'RUNNING', created(20), { features: [feature('active', 'RUNNING', 'UNKNOWN')] })], [])
    expect(result?.stages.every(({ state }) => state === 'pending')).toBe(true)
  })
  it('AC-17: preserves newest live flow selection over newer completed flow', () => {
    const result = threadFlowStatus([flow('completed', 'COMPLETED', created(20)), flow('running', 'RUNNING', created(19))], [])
    expect(result?.flowId).toBe('running')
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
