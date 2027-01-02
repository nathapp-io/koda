import { describe, expect, test } from '@jest/globals'
import { readyPlan, stepForStatus, ticketWorkAction, ticketFixHref, ticketNextStep, ticketNextStepHref } from '../../lib/ticket-next-step'
import type { TicketFleetJobDto } from '../../lib/fleet-types'

const job = (over: Partial<TicketFleetJobDto> & Pick<TicketFleetJobDto, 'id' | 'command' | 'state' | 'queuedAt'>): TicketFleetJobDto => ({
  id: over.id,
  command: over.command,
  feature: 'web-3-login',
  state: over.state,
  stateReason: null,
  escalationReason: null,
  resultBranch: null,
  resultSha: null,
  resultPrUrl: null,
  costUsd: '0',
  queuedAt: over.queuedAt,
  finishedAt: null,
  repoId: 'r1',
  threadId: null,
  ...over,
})
const completedPlan = (over: Partial<TicketFleetJobDto> = {}) => job({ id: 'plan', command: 'PLAN', state: 'COMPLETED', queuedAt: '2025-01-01T00:00:00Z', ...over })
const completedRun = (over: Partial<TicketFleetJobDto> = {}) => job({ id: 'run', command: 'RUN', state: 'COMPLETED', queuedAt: '2025-01-02T00:00:00Z', resultPrUrl: 'https://example.test/pr/42', ...over })
const input = (runs: TicketFleetJobDto[], thread: { id: string; status: string } | null = null, links: Array<{ url: string; prState?: string | null; prNumber?: number | null }> = []) => ({ runs, thread, links })

describe('ticketNextStep', () => {
  test('#849: a flow runs its own plan, so the ticket never offers to implement it', () => {
    const plan = completedPlan({ flowId: 'f1' })
    expect(readyPlan([plan])).toBeNull()
    expect(ticketWorkAction([plan], [], [])).toEqual({ kind: 'writeSpec' })
    expect(ticketWorkAction([plan, completedPlan({ id: 'own', flowId: null })], [], [])).toMatchObject({ kind: 'implement', plan: { id: 'own' } })
  })

  test('AC-1: an active RUN suppresses a completed PLAN', () => {
    expect(ticketNextStep(input([completedPlan(), job({ id: 'active', command: 'RUN', state: 'RUNNING', queuedAt: '2025-01-03T00:00:00Z' })]))).toBeNull()
  })

  test('AC-2: an open RUN PR becomes a review step', () => {
    expect(ticketNextStep(input([completedRun()], null, [{ url: 'https://example.test/pr/42', prState: 'open', prNumber: 42 }]))).toEqual({ kind: 'review', repoId: 'r1', prNumber: 42 })
  })

  test('AC-3: a RUN PR with unknown state becomes a review step', () => {
    expect(ticketNextStep(input([completedRun()], null, [{ url: 'https://example.test/pr/42', prState: null, prNumber: 42 }]))).toEqual({ kind: 'review', repoId: 'r1', prNumber: 42 })
  })

  test('AC-4: a merged RUN PR yields no next step', () => {
    expect(ticketNextStep(input([completedRun()], null, [{ url: 'https://example.test/pr/42', prState: 'merged', prNumber: 42 }]))).toBeNull()
  })

  test('AC-5: only the newest completed RUN determines PR review state', () => {
    const oldUrl = 'https://example.test/pr/41'
    const newestUrl = 'https://example.test/pr/42'
    const old = completedRun({ id: 'old', queuedAt: '2025-01-01T00:00:00Z', resultPrUrl: oldUrl })
    const newest = completedRun({ id: 'new', queuedAt: '2025-01-02T00:00:00Z', resultPrUrl: newestUrl })
    const runs = [newest, old]
    expect(ticketNextStep(input(runs, null, [
      { url: oldUrl, prState: 'open', prNumber: 41 },
      { url: newestUrl, prState: 'merged', prNumber: 42 },
    ]))).toBeNull()
    expect(runs).toEqual([newest, old])
  })

  test('AC-6: a completed PLAN without a RUN becomes implement', () => {
    const plan = completedPlan()
    expect(ticketNextStep(input([plan]))).toEqual({ kind: 'implement', plan, threadId: null })
  })

  test('AC-7: a later failed RUN does not supersede a completed PLAN', () => {
    const plan = completedPlan()
    expect(ticketNextStep(input([job({ id: 'failed', command: 'RUN', state: 'FAILED', queuedAt: '2025-01-03T00:00:00Z' }), plan]))).toEqual({ kind: 'implement', plan, threadId: null })
  })

  test('AC-8: a later closed-PR RUN falls through to the active thread', () => {
    const plan = completedPlan()
    const runUrl = 'https://example.test/pr/42'
    const run = completedRun({ resultPrUrl: runUrl })
    expect(ticketNextStep(input([plan, run], { id: 'th1', status: 'ACTIVE' }, [{ url: runUrl, prState: 'closed', prNumber: 42 }]))).toEqual({ kind: 'openThread', threadId: 'th1' })
  })

  test('AC-9: an archived linked thread is not returned for implement', () => {
    const plan = completedPlan({ threadId: 'th1' })
    expect(ticketNextStep(input([plan], { id: 'th1', status: 'ARCHIVED' }))).toEqual({ kind: 'implement', plan, threadId: null })
  })

  test('AC-10: an archived thread with no jobs falls through to writeSpec', () => {
    expect(ticketNextStep(input([], { id: 'th1', status: 'ARCHIVED' }))).toEqual({ kind: 'writeSpec' })
  })

  test('completed PLAN uses only a matching live thread id', () => {
    expect(ticketNextStep(input([completedPlan({ threadId: 'th1' })], { id: 'other', status: 'ACTIVE' }))).toEqual({ kind: 'implement', plan: completedPlan({ threadId: 'th1' }), threadId: null })
  })

  test('draft RUN PR is reviewable and selection skips runs without a numbered matching link', () => {
    const runUrl = 'https://example.test/pr/42'
    const run = completedRun({ resultPrUrl: runUrl })
    const newerNoPr = completedRun({ id: 'newer', queuedAt: '2025-01-03T00:00:00Z', resultPrUrl: null })
    expect(ticketNextStep(input([run], null, [{ url: runUrl, prState: 'draft', prNumber: 42 }]))).toEqual({ kind: 'review', repoId: 'r1', prNumber: 42 })
    expect(ticketNextStep(input([newerNoPr, run], null, [{ url: runUrl, prState: 'open', prNumber: 42 }]))).toEqual({ kind: 'review', repoId: 'r1', prNumber: 42 })
    expect(ticketNextStep(input([run], null, [{ url: 'different-url', prState: 'open', prNumber: 42 }]))).toEqual({ kind: 'writeSpec' })
  })
})

describe('ticketNextStepHref', () => {
  test('AC-11: review and fix links contain exact dispatch query objects', () => {
    const step = { kind: 'review' as const, repoId: 'r1', prNumber: 42 }
    expect(ticketNextStepHref(step, 'web', 'WEB-3')).toEqual({ path: '/web/fleet/dispatch', query: { command: 'REVIEW', repoId: 'r1', prNumber: '42' } })
    expect(ticketFixHref(step, 'web')).toEqual({ path: '/web/fleet/dispatch', query: { command: 'FIX', repoId: 'r1', prNumber: '42' } })
  })

  test('AC-12: implement with a linked thread opens that thread', () => {
    expect(ticketNextStepHref({ kind: 'implement', plan: completedPlan(), threadId: 'th1' }, 'web', 'WEB-3')).toEqual({ path: '/web/threads/th1' })
  })

  test('AC-13: implement without a thread pre-fills RUN from the PLAN and ticket', () => {
    const plan = completedPlan({ repoId: 'r1', feature: 'web-3-login', resultBranch: 'feat/web-3-login' })
    expect(ticketNextStepHref({ kind: 'implement', plan, threadId: null }, 'web', 'WEB-3')).toEqual({ path: '/web/fleet/dispatch', query: { command: 'RUN', repoId: 'r1', feature: 'web-3-login', ref: 'feat/web-3-login', tickets: 'WEB-3' } })
  })

  test('AC-14: writeSpec links to ticket-prefilled thread creation', () => {
    expect(ticketNextStepHref({ kind: 'writeSpec' }, 'web', 'WEB-3')).toEqual({ path: '/web/threads/new', query: { ticket: 'WEB-3' } })
  })

  test('implement omits ref when the PLAN has no result branch', () => {
    const plan = completedPlan({ resultBranch: null })
    expect(ticketNextStepHref({ kind: 'implement', plan, threadId: null }, 'web', 'WEB-3')).toEqual({ path: '/web/fleet/dispatch', query: { command: 'RUN', repoId: 'r1', feature: 'web-3-login', tickets: 'WEB-3' } })
  })
})

describe('readyPlan (US-007)', () => {
  test('AC-1: answers the newest by queuedAt of two completed PLAN jobs', () => {
    const older = completedPlan({ id: 'older', queuedAt: '2025-01-01T00:00:00Z' })
    const newer = completedPlan({ id: 'newer', queuedAt: '2025-01-05T00:00:00Z' })
    expect(readyPlan([older, newer])?.id).toBe('newer')
    expect(readyPlan([newer, older])?.id).toBe('newer')
  })

  test('AC-2: answers null when a completed RUN was queued after the newest completed PLAN', () => {
    const plan = completedPlan({ queuedAt: '2025-01-01T00:00:00Z' })
    const run = completedRun({ queuedAt: '2025-01-02T00:00:00Z' })
    expect(readyPlan([plan, run])).toBeNull()
  })

  test('AC-3: answers the plan when a FAILED RUN was queued after it', () => {
    const plan = completedPlan({ queuedAt: '2025-01-01T00:00:00Z' })
    const failed = job({ id: 'failed', command: 'RUN', state: 'FAILED', queuedAt: '2025-01-02T00:00:00Z' })
    expect(readyPlan([plan, failed])).toEqual(plan)
  })

  test('AC-4: answers null for a PLAN in the state FAILED only', () => {
    expect(readyPlan([completedPlan({ id: 'failed-plan', state: 'FAILED' })])).toBeNull()
    expect(readyPlan([])).toBeNull()
  })
})

describe('ticket work destinations', () => {
  const merged = [{ url: 'https://example.test/pr/42', prNumber: 42, prState: 'merged' }]
  test('the newest active job wins over failures and completed work', () => {
    const runs = [completedRun({ id: 'failed', state: 'FAILED' }), completedPlan({ state: 'RUNNING' })]
    expect(ticketWorkAction(runs, [], [])).toEqual({ kind: 'progress', jobId: 'plan' })
    expect(ticketWorkAction(runs.slice(0, 1), [], [])).toEqual({ kind: 'inspect', jobId: 'failed' })
  })

  test('a merged result remains accessible until a follow-up plan supersedes it', () => {
    expect(ticketWorkAction([completedRun()], merged, [])).toEqual({ kind: 'result', jobId: 'run' })
    const plan = completedPlan({ threadId: 'owner', queuedAt: '2025-01-03T00:00:00Z' })
    const discussions = ['newer', 'owner'].map(id => ({ id, status: 'ACTIVE' }))
    expect(ticketWorkAction([completedRun(), plan], merged, discussions)).toEqual({ kind: 'implement', threadId: 'owner', plan })
  })

  test('only a published live discussion suggests planning', () => {
    const thread = { id: 'discussion', status: 'ACTIVE', worktrees: [{ specPublished: true }] }
    expect(ticketWorkAction([], [], [thread])).toEqual({ kind: 'plan', threadId: thread.id })
    expect(ticketWorkAction([], [], [{ ...thread, status: 'ARCHIVED' }])).toEqual({ kind: 'writeSpec' })
  })
})

describe('stepForStatus: what may be the main button in each status', () => {
  const failed = job({ id: 'bad', command: 'RUN', state: 'FAILED', queuedAt: '2025-01-03T00:00:00Z' })
  const running = job({ id: 'live', command: 'RUN', state: 'RUNNING', queuedAt: '2025-01-04T00:00:00Z' })

  test.each(['VERIFY_FIX', 'CLOSED', 'REJECTED'])('%s never leads with an old run, a plan or a new spec', (status) => {
    for (const runs of [[failed], [completedPlan()], [completedRun()], []]) expect(stepForStatus(status, ticketWorkAction(runs, [], []))).toBeNull()
  })

  test('a running job leads in every status', () => {
    for (const status of ['IN_PROGRESS', 'VERIFY_FIX', 'CLOSED']) expect(stepForStatus(status, ticketWorkAction([running], [], []))).toEqual({ kind: 'progress', jobId: 'live' })
  })

  test('an open PR still leads to its review while the fix is verified', () => {
    const links = [{ url: 'https://example.test/pr/42', prState: 'open', prNumber: 42 }]
    expect(stepForStatus('VERIFY_FIX', ticketWorkAction([completedRun()], links, []))).toMatchObject({ kind: 'review' })
    expect(stepForStatus('CLOSED', ticketWorkAction([completedRun()], links, []))).toBeNull()
  })

  test('a failed run still leads while the ticket is in progress', () => {
    expect(stepForStatus('IN_PROGRESS', ticketWorkAction([failed], [], []))).toEqual({ kind: 'inspect', jobId: 'bad' })
  })
})
