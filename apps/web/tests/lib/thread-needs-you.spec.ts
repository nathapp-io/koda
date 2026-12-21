import { describe, expect, test } from '@jest/globals'
import { needsYouItems } from '~/lib/thread-needs-you'
import type { ThreadDetailDto } from '~/lib/thread-types'
import type { ThreadFlowStatus } from '~/lib/thread-flow-status'

const thread = (over: Record<string, unknown> = {}): ThreadDetailDto => ({
  id: 't1', kind: 'REPO', repoId: 'r1', baseRef: 'main', feature: 'f', title: 'Thread', createdById: 'u1',
  runnerId: 'r1', backend: { kind: 'native' }, status: 'ACTIVE', archivedAt: null, skills: [], maxCostUsd: '5',
  costUsd: '0', tokens: null, specPath: null, pendingQuestion: null, session: null, lastActivityAt: '', createdAt: '',
  activeJob: null, preApproval: null, sendRefusal: null, handoff: { plan: null, run: null }, ...over,
})
const needsFlow: ThreadFlowStatus = {
  flowId: 'flow-1', repoId: 'r1', feature: 'f', kind: 'needs', stages: [], nextStage: null, currentStep: 'PLAN',
  currentJobId: null, stepStartedAt: null, spentUsd: '0', costCapUsd: '5', stopReason: null, stopDetail: null,
  prNumber: null, questionCount: 2, liveCount: 1,
}
const action = { id: 'a1', approvalId: null, tool: 'write_doc', preview: 'x', projectSlug: 'acme', expiresAt: '', createdAt: '' }
const approval = { requestId: 'p1', tool: 'bash', summary: 'run', expiresAt: '' }

describe('needsYouItems', () => {
  test('AC-1: pending question and pending action return question then review', () => {
    expect(needsYouItems(thread({ pendingQuestion: { requestId: 'q1', text: 'Q?', expiresAt: '' }, pendingActions: [action] }), null)
      .map(item => item.kind)).toEqual(['question', 'review'])
  })
  test('AC-2: one pending action and approval return one review item with count 2', () => {
    expect(needsYouItems(thread({ pendingActions: [action], pendingApprovals: [approval] }), null))
      .toEqual([{ kind: 'review', count: 2 }])
  })
  test('AC-3: needs flow with two questions returns a last flow_questions item with count 2', () => {
    expect(needsYouItems(thread(), needsFlow).at(-1)).toEqual({ kind: 'flow_questions', count: 2, flowId: 'flow-1' })
  })
  test('AC-4: running flow and nothing pending returns empty list', () => {
    expect(needsYouItems(thread(), { ...needsFlow, kind: 'running' })).toEqual([])
  })
  test('US-004 AC-7/AC-8: waiting approval adds the request item but running does not', () => {
    const waiting = { ...needsFlow, kind: 'approval' as const, approvalRequestId: 'ask1' }
    expect(needsYouItems(thread(), waiting)).toEqual([{ kind: 'flow_approval', flowId: 'flow-1', approvalRequestId: 'ask1' }])
    expect(needsYouItems(thread(), { ...needsFlow, kind: 'running', approvalRequestId: null }).some(item => item.kind === 'flow_approval')).toBe(false)
  })
  test('AC-14: null flow status does not add flow questions', () => {
    expect(needsYouItems(thread(), null).some(item => item.kind === 'flow_questions')).toBe(false)
  })
})
