import { afterEach, describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { ref } from 'vue'
import { enI18n, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import { loadSfc, mountSfc, webFile } from '../helpers/mount-sfc'
import type { ApprovalRequestDetail, ApprovalRequestSummary } from '../../lib/approval-requests'
import type { ProjectEventHandlers } from '../../lib/project-event-stream'

// Always tear down, including when an assertion or event handler throws.
const mountedApps: ReturnType<typeof mountSfc>[] = []
afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount()
})

const T = enI18n()
/** The browser moment a countdown renders at: 2026-11-01T00:00:00Z. */
const NOW = new Date('2026-11-01T00:00:00.000Z')
const countdownAlias = {
  '~/composables/useApprovalCountdown': { useApprovalCountdown: () => ({ now: ref(NOW) }) },
}

const panelFile = webFile('components', 'approvals', 'ApprovalRequestPanel.vue')
const bashPanelFile = webFile('components', 'approvals', 'ApprovalRequestBashPanel.vue')
const budgetPanelFile = webFile('components', 'approvals', 'ApprovalRequestBudgetPanel.vue')
const outcomeFile = webFile('components', 'approvals', 'ApprovalRequestOutcome.vue')
const inboxFile = webFile('components', 'approvals', 'ApprovalRequestInbox.vue')

/**
 * The panel mounts its real children: US-004's ACs are about what the whole decide surface renders
 * and which body it sends, so a stubbed child would assert nothing about the code under test.
 *
 * The keys are the names Nuxt auto-imports the files under — the `components/approvals` directory
 * prefix plus the file name — which is what the panel's template resolves them through.
 */
function specializedChildren(): Record<string, unknown> {
  const globals = { useI18n: () => T }
  return {
    ApprovalsApprovalRequestBashPanel: loadSfc(bashPanelFile, globals),
    ApprovalsApprovalRequestBudgetPanel: loadSfc(budgetPanelFile, globals),
    ApprovalsApprovalRequestOutcome: loadSfc(outcomeFile, globals),
  }
}

const BASH_PAYLOAD = {
  command: 'rm -rf build', commandTruncated: false, maskedCount: 1, root: '/repo', stage: 'run',
  storyId: 's1', featureName: 'fleet-ui', reason: 'destructive command', options: ['allow', 'allow-remember', 'deny'],
  rawDetail: null,
}

const BUDGET_INPUT = {
  policyId: 'pol1', scopeType: 'project', scopeId: 'p1', windowKind: 'calendar_month_utc',
  windowStart: '2026-10-01T00:00:00.000Z', spentUsd: '10.0000', amountUsd: '20.0000',
  requestedAt: '2026-10-03T10:00:00.000Z',
}

const detail = (over: Partial<ApprovalRequestDetail> = {}): ApprovalRequestDetail => ({
  id: 'r1', permissionKey: 'label.create', projectId: 'p1', actorType: 'AGENT', actorId: 'agent-1',
  onBehalfOfType: null, onBehalfOfId: null, origin: 'fleet', redeem: false, requiredMode: 'human', status: 'pending',
  satisfiedBy: null, approverType: null, approverId: null, expiresAt: '2026-11-01T00:10:00.000Z', decidedAt: null,
  settledAt: null, createdAt: '2026-10-31T23:59:00.000Z', input: null, result: null, details: null, decisions: [],
  ...over,
})

const bashRequest = (over: Partial<ApprovalRequestDetail> = {}): ApprovalRequestDetail => detail({
  permissionKey: 'fleet.job.shell.escalate',
  input: { jobId: 'j1', leaseEpoch: 3, naxAskId: 'ask-1', payload: BASH_PAYLOAD },
  details: { kind: 'bash', jobId: 'j1', resolvedBy: null, outcome: null },
  ...over,
})

const budgetRequest = (over: Partial<ApprovalRequestDetail> = {}): ApprovalRequestDetail => detail({
  permissionKey: 'fleet.budget.override',
  input: BUDGET_INPUT,
  details: {
    kind: 'budget', policyId: 'pol1', resolvedBy: null, outcome: null,
    requeueCandidates: [
      { jobId: 'j1', projectId: 'p1', feature: 'feat-a', queuedAt: '2026-10-03T09:00:00.000Z' },
      { jobId: 'j2', projectId: 'p1', feature: 'feat-b', queuedAt: '2026-10-03T09:01:00.000Z' },
    ],
    requeueCandidatesTruncated: false,
  },
  ...over,
})

function mountPanel(request: ApprovalRequestDetail, props: Record<string, unknown> = {}) {
  const app = mountSfc(panelFile, {
    props: { request, userId: 'u2', busy: false, projectSlug: null, ...props },
    components: { ...uiStubs, ...specializedChildren() },
    // A fixed clock: the real countdown ticks with setInterval, and the panel owns no timer of its own.
    alias: countdownAlias,
    globals: { ref, useI18n: () => T },
  })
  mountedApps.push(app)
  const byId = (id: string) => app.find(`[data-testid="${id}"]`)
  const one = (id: string) => {
    const found = byId(id)[0]
    if (!found) throw new Error(`expected ${id} to be rendered`)
    return found
  }
  const click = async (id: string) => {
    (one(id).props.onClick as () => void)()
    await Vue.nextTick()
  }
  const change = async (id: string, value = '') => {
    (one(id).props.onChange as (...args: unknown[]) => void)(value)
    await Vue.nextTick()
  }
  const type = async (id: string, value: string) => {
    (one(id).props['onUpdate:modelValue'] as (value: string) => void)(value)
    await Vue.nextTick()
  }
  const decided = () => app.emitted('decide').map(([body]) => body)
  return { app, byId, one, click, change, type, decided }
}

describe('ApprovalRequestPanel — fleet panel selection', () => {
  test('AC-1: an open pending fleet.job.shell.escalate request renders ApprovalRequestBashPanel', () => {
    const m = mountPanel(bashRequest())
    expect(m.byId('approval-request-bash-panel')).toHaveLength(1)
    expect(m.byId('approval-request-budget-panel')).toHaveLength(0)
    // The generic approve/reject form is US-003's, and a fleet key never shows it.
    expect(m.byId('approval-request-approve')).toHaveLength(0)
  })

  test('AC-2: an open pending fleet.budget.override request renders ApprovalRequestBudgetPanel', () => {
    const m = mountPanel(budgetRequest())
    expect(m.byId('approval-request-budget-panel')).toHaveLength(1)
    expect(m.byId('approval-request-bash-panel')).toHaveLength(0)
    expect(m.byId('approval-request-approve')).toHaveLength(0)
  })

  test('a generic key keeps the US-003 form and renders no fleet panel', () => {
    const m = mountPanel(detail({ input: { name: 'urgent' } }))
    expect(m.byId('approval-request-bash-panel')).toHaveLength(0)
    expect(m.byId('approval-request-budget-panel')).toHaveLength(0)
    expect(m.byId('approval-request-approve')).toHaveLength(1)
  })
})

describe('ApprovalRequestBashPanel', () => {
  test('AC-3: shows the command of the frozen input payload', () => {
    const m = mountPanel(bashRequest())
    expect(m.app.textOf(m.one('approval-request-bash-command'))).toBe('rm -rf build')
  })

  test('AC-6/AC-7: reveals a bidi override in the command and warns', () => {
    const m = mountPanel(bashRequest({
      input: { jobId: 'j1', leaseEpoch: 3, naxAskId: 'ask-1', payload: { ...BASH_PAYLOAD, command: 'rm -rf /tmp/\u202Ex' } },
    }))
    expect(m.app.textOf(m.one('approval-request-bash-command'))).toBe('rm -rf /tmp/<U+202E>x')
    expect(m.app.textOf(m.one('approval-request-bash-invisible'))).toBe(
      T.t('approvals.fleet.bash.invisible', { count: 1 }),
    )
  })

  test('AC-8: does not warn when rendered fields contain no invisible characters', () => {
    const m = mountPanel(bashRequest())
    expect(m.byId('approval-request-bash-invisible')).toHaveLength(0)
  })

  test('AC-9: warns for an invisible character in the reason', () => {
    const m = mountPanel(bashRequest({
      input: { jobId: 'j1', leaseEpoch: 3, naxAskId: 'ask-1', payload: { ...BASH_PAYLOAD, reason: 'why\u200Bnow' } },
    }))
    expect(m.byId('approval-request-bash-invisible')).toHaveLength(1)
  })

  test('AC-10: reveals a bidi override in raw detail when the command is empty', () => {
    const m = mountPanel(bashRequest({
      input: { jobId: 'j1', leaseEpoch: 3, naxAskId: 'ask-1', payload: { ...BASH_PAYLOAD, command: '', rawDetail: 'unsafe\u202E' } },
    }))
    expect(m.app.textOf(m.one('approval-request-bash-raw'))).toBe('unsafe<U+202E>')
  })

  test('AC-4: links the job when the project slug is known, and never otherwise', () => {
    const linked = mountPanel(bashRequest(), { projectSlug: 'sandbox' })
    expect(linked.one('approval-request-bash-job').props.to).toBe('/sandbox/fleet/jobs/j1')

    const unknown = mountPanel(bashRequest(), { projectSlug: null })
    expect(unknown.byId('approval-request-bash-job')).toHaveLength(0)
  })

  test('AC-5: a payload whose options are only deny offers the Deny button alone', () => {
    const m = mountPanel(bashRequest({
      input: { jobId: 'j1', leaseEpoch: 3, naxAskId: 'ask-1', payload: { ...BASH_PAYLOAD, options: ['deny'] } },
    }))
    expect(m.byId('approval-request-bash-deny')).toHaveLength(1)
    expect(m.byId('approval-request-bash-allow')).toHaveLength(0)
    expect(m.byId('approval-request-bash-allow_for_job')).toHaveLength(0)
  })

  test('AC-6: Allow posts the approve-with-allow body', async () => {
    const m = mountPanel(bashRequest())
    await m.click('approval-request-bash-allow')
    expect(m.decided()).toEqual([{ decision: 'approve', params: { choice: 'allow' } }])
  })

  test('AC-7: Allow for this job posts the allow_for_job body', async () => {
    const m = mountPanel(bashRequest())
    await m.click('approval-request-bash-allow_for_job')
    expect(m.decided()).toEqual([{ decision: 'approve', params: { choice: 'allow_for_job' } }])
  })

  test('AC-8: Deny posts the reject-with-deny body', async () => {
    const m = mountPanel(bashRequest())
    await m.click('approval-request-bash-deny')
    expect(m.decided()).toEqual([{ decision: 'reject', params: { choice: 'deny' } }])
  })

  test('a trimmed comment rides along, and a comment past the engine cap sends nothing', async () => {
    const m = mountPanel(bashRequest())
    await m.type('approval-request-bash-comment', '  looks safe  ')
    await m.click('approval-request-bash-allow')
    expect(m.decided()).toEqual([{ decision: 'approve', params: { choice: 'allow' }, comment: 'looks safe' }])

    await m.type('approval-request-bash-comment', 'x'.repeat(2001))
    await m.click('approval-request-bash-deny')
    expect(m.decided()).toHaveLength(1)
    expect(m.byId('approval-request-bash-comment-error')).toHaveLength(1)
  })

  test('an unreadable payload is deny-only, and a viewer without the right gets no control', async () => {
    const unreadable = mountPanel(bashRequest({ input: { jobId: 'j1', leaseEpoch: 3, naxAskId: 'ask-1', payload: {} } }))
    expect(unreadable.byId('approval-request-bash-unreadable')).toHaveLength(1)
    expect(unreadable.byId('approval-request-bash-allow')).toHaveLength(0)
    expect(unreadable.byId('approval-request-bash-deny')).toHaveLength(1)

    // An own request in human mode: the API decides, so no button shows and the ask still reads.
    const readOnly = mountPanel(bashRequest({ actorType: 'USER', actorId: 'u2' }), { userId: 'u2' })
    expect(readOnly.byId('approval-request-bash-readonly')).toHaveLength(1)
    expect(readOnly.byId('approval-request-bash-deny')).toHaveLength(0)
    expect(readOnly.byId('approval-request-bash-command')).toHaveLength(1)
  })

  test('busy disables every choice while the decision is in flight', () => {
    const m = mountPanel(bashRequest(), { busy: true })
    for (const id of ['approval-request-bash-allow', 'approval-request-bash-allow_for_job', 'approval-request-bash-deny']) {
      expect(m.one(id).props.disabled).toBe(true)
    }
  })
})

describe('ApprovalRequestBudgetPanel', () => {
  test('AC-9: every requeue candidate is ticked by default', () => {
    const m = mountPanel(budgetRequest())
    expect(m.one('approval-request-candidate-j1').props.checked).toBe(true)
    expect(m.one('approval-request-candidate-j2').props.checked).toBe(true)
  })

  test('AC-9 (edge): a refreshed detail ticks the candidates it added and forgets the ones it dropped', async () => {
    const m = mountPanel(budgetRequest())
    await m.change('approval-request-candidate-j2')
    expect(m.one('approval-request-candidate-j2').props.checked).toBe(false)

    // A detail refresh (a poll, or the reload after a refused decide) offers one more candidate.
    m.app.setProps({ request: budgetRequest({
      details: {
        kind: 'budget', policyId: 'pol1', resolvedBy: null, outcome: null,
        requeueCandidates: [
          { jobId: 'j1', projectId: 'p1', feature: 'feat-a', queuedAt: '2026-10-03T09:00:00.000Z' },
          { jobId: 'j2', projectId: 'p1', feature: 'feat-b', queuedAt: '2026-10-03T09:01:00.000Z' },
          { jobId: 'j3', projectId: 'p1', feature: 'feat-c', queuedAt: '2026-10-03T09:02:00.000Z' },
        ],
        requeueCandidatesTruncated: false,
      },
    }) })
    await Vue.nextTick()
    expect(m.one('approval-request-candidate-j1').props.checked).toBe(true)
    // The decider's unticking survives the refresh: a tick is a choice, not a default.
    expect(m.one('approval-request-candidate-j2').props.checked).toBe(false)
    expect(m.one('approval-request-candidate-j3').props.checked).toBe(true)

    await m.type('approval-request-budget-amount', '50')
    await m.click('approval-request-budget-raise')
    expect(m.decided()).toEqual([{ decision: 'approve', params: { amountUsd: 50, requeueJobIds: ['j1', 'j3'] } }])
  })

  test('AC-9 (edge): a candidate a refresh no longer offers is never submitted', async () => {
    const m = mountPanel(budgetRequest())
    m.app.setProps({ request: budgetRequest({
      details: {
        kind: 'budget', policyId: 'pol1', resolvedBy: null, outcome: null,
        requeueCandidates: [{ jobId: 'j1', projectId: 'p1', feature: 'feat-a', queuedAt: '2026-10-03T09:00:00.000Z' }],
        requeueCandidatesTruncated: false,
      },
    }) })
    await Vue.nextTick()
    expect(m.byId('approval-request-candidate-j2')).toHaveLength(0)

    await m.type('approval-request-budget-amount', '50')
    await m.click('approval-request-budget-raise')
    expect(m.decided()).toEqual([{ decision: 'approve', params: { amountUsd: 50, requeueJobIds: ['j1'] } }])
  })

  test('AC-10: Raise sends the amount and the ticked candidates only', async () => {
    const m = mountPanel(budgetRequest())
    await m.type('approval-request-budget-amount', '50')
    await m.change('approval-request-candidate-j2')
    await m.click('approval-request-budget-raise')
    expect(m.decided()).toEqual([{ decision: 'approve', params: { amountUsd: 50, requeueJobIds: ['j1'] } }])
  })

  test('AC-10 (edge): nothing ticked still sends an empty requeueJobIds', async () => {
    const m = mountPanel(budgetRequest())
    await m.type('approval-request-budget-amount', '50')
    await m.change('approval-request-candidate-j1')
    await m.change('approval-request-candidate-j2')
    await m.click('approval-request-budget-raise')
    expect(m.decided()).toEqual([{ decision: 'approve', params: { amountUsd: 50, requeueJobIds: [] } }])
  })

  test('AC-11: an amount not above the frozen spend sends nothing and says why', async () => {
    const m = mountPanel(budgetRequest())
    await m.type('approval-request-budget-amount', '10')
    await m.click('approval-request-budget-raise')
    expect(m.decided()).toEqual([])
    expect(m.app.textOf(m.one('approval-request-budget-amount-error')))
      .toBe(T.t('approvals.fleet.budget.validation.notAbove', { spent: '$10.00' }))
  })

  test('AC-12: Keep paused posts the bare rejection, needing no amount', async () => {
    const m = mountPanel(budgetRequest())
    expect(m.byId('approval-request-budget-amount-error')).toHaveLength(0)
    await m.click('approval-request-budget-keep')
    expect(m.decided()).toEqual([{ decision: 'reject' }])
  })

  test('Keep paused still refuses a comment past the engine cap', async () => {
    const m = mountPanel(budgetRequest())
    await m.type('approval-request-budget-comment', 'x'.repeat(2001))
    await m.click('approval-request-budget-keep')
    expect(m.decided()).toEqual([])
    expect(m.byId('approval-request-budget-comment-error')).toHaveLength(1)
  })

  test('AC-13: a truncated candidate list says so', () => {
    const truncated = mountPanel(budgetRequest({
      details: { ...(budgetRequest().details as Record<string, unknown>), requeueCandidatesTruncated: true },
    }))
    expect(truncated.app.textOf(truncated.one('approval-request-budget-truncated')))
      .toBe(T.t('approvals.fleet.budget.truncated'))

    const whole = mountPanel(budgetRequest())
    expect(whole.byId('approval-request-budget-truncated')).toHaveLength(0)
  })

  test('the frozen scope, window, spend and amount are shown', () => {
    const m = mountPanel(budgetRequest())
    const text = m.app.textOf(m.one('approval-request-budget-summary'))
    expect(text).toContain('p1')
    expect(text).toContain(T.t('fleet.budgets.window.calendar_month_utc'))
    expect(text).toContain('$10.00')
    expect(text).toContain('$20.00')
  })

  test('a viewer without the right reads the stop and gets no form', () => {
    const m = mountPanel(budgetRequest({ actorType: 'USER', actorId: 'u2' }), { userId: 'u2' })
    expect(m.byId('approval-request-budget-readonly')).toHaveLength(1)
    expect(m.byId('approval-request-budget-raise')).toHaveLength(0)
    expect(m.byId('approval-request-budget-amount')).toHaveLength(0)
    expect(m.byId('approval-request-budget-summary')).toHaveLength(1)
  })
})

/**
 * US-009 (02-01): the expiry guard reaches the two fleet decision surfaces too. The clock is the
 * spec's fixed 2026-11-01T00:00:00Z, so an `expiresAt` before it is a request that has run out of time.
 */
describe('US-009: an expired fleet request', () => {
  const expiredAt = { expiresAt: '2026-10-31T23:59:00.000Z' }

  test('an expired bash ask withholds every choice and says the status is being checked', () => {
    const m = mountPanel(bashRequest(expiredAt))
    expect(m.app.textOf(m.one('approval-request-expiry-checking'))).toBe(T.t('approvals.panel.expiryChecking'))
    // The frozen ask still reads; only the decision is withheld.
    expect(m.byId('approval-request-bash-command')).toHaveLength(1)
    for (const id of [
      'approval-request-bash-allow', 'approval-request-bash-allow_for_job', 'approval-request-bash-deny',
      'approval-request-bash-comment',
    ]) {
      expect(m.byId(id)).toHaveLength(0)
    }
    // Not the read-only copy: this viewer may decide once the status is known.
    expect(m.byId('approval-request-bash-readonly')).toHaveLength(0)
  })

  test('an expired budget stop withholds Raise and Keep', () => {
    const m = mountPanel(budgetRequest(expiredAt))
    expect(m.app.textOf(m.one('approval-request-expiry-checking'))).toBe(T.t('approvals.panel.expiryChecking'))
    expect(m.byId('approval-request-budget-raise')).toHaveLength(0)
    expect(m.byId('approval-request-budget-keep')).toHaveLength(0)
    expect(m.byId('approval-request-budget-amount')).toHaveLength(0)
    expect(m.byId('approval-request-budget-readonly')).toHaveLength(0)
    expect(m.byId('approval-request-budget-summary')).toHaveLength(1)
  })
})

describe('ApprovalRequestOutcome', () => {
  test('AC-14: a settled bash request shows the runner delivered the answer', () => {
    const m = mountPanel(bashRequest({
      status: 'approved',
      details: { kind: 'bash', jobId: 'j1', resolvedBy: 'user', outcome: { delivery: { result: 'ok' } } },
    }))
    expect(m.app.textOf(m.one('approval-request-outcome-delivery')))
      .toBe(T.t('approvals.fleet.delivery.delivered'))
    // Settled: nothing left to answer.
    expect(m.byId('approval-request-bash-allow')).toHaveLength(0)
    expect(m.byId('approval-request-bash-deny')).toHaveLength(0)
  })

  test('a failed delivery names what the runner said', () => {
    const m = mountPanel(bashRequest({
      status: 'approved',
      details: { kind: 'bash', jobId: 'j1', resolvedBy: 'user', outcome: { delivery: { result: 'rejected', detail: 'runner gone' } } },
    }))
    expect(m.app.textOf(m.one('approval-request-outcome-delivery')))
      .toBe(T.t('approvals.fleet.delivery.failed', { detail: 'runner gone' }))
  })

  test('AC-15: an executed budget request explains each re-queue result', () => {
    const m = mountPanel(budgetRequest({
      status: 'executed',
      details: {
        kind: 'budget', policyId: 'pol1', resolvedBy: 'user',
        outcome: { resumedAmountUsd: '50.0000', requeueResults: [{ jobId: 'j2', ok: false, error: '{"code":"fleet.jobState"}' }] },
      },
    }))
    const row = m.one('approval-request-requeue-j2')
    expect(row.props['data-ok']).toBe('false')
    expect(m.app.textOf(row)).toContain(T.t('approvals.fleet.requeueFailure.notCancelled'))
    expect(m.byId('approval-request-budget-raise')).toHaveLength(0)
    expect(m.byId('approval-request-budget-keep')).toHaveLength(0)
  })

  test('an executed budget request with nothing re-queued says so', () => {
    const m = mountPanel(budgetRequest({
      status: 'executed',
      details: { kind: 'budget', policyId: 'pol1', resolvedBy: 'user', outcome: { resumedAmountUsd: '50.0000', requeueResults: [] } },
    }))
    expect(m.app.textOf(m.one('approval-request-requeue-none'))).toBe(T.t('approvals.fleet.requeue.none'))
  })

  test('a settled generic request still shows no outcome block (US-003 behaviour)', () => {
    const m = mountPanel(detail({ status: 'approved' }))
    expect(m.byId('approval-request-outcome')).toHaveLength(0)
    expect(m.byId('approval-request-approve')).toHaveLength(0)
  })
})

/**
 * The end of the wire: the panel's body is what the inbox posts, so one hop through the real inbox
 * proves the fleet body reaches `POST /approvals/:id/decisions` unchanged.
 */
describe('ApprovalRequestInbox — the fleet body on the wire', () => {
  const pageOf = (records: ApprovalRequestSummary[]) =>
    ({ total: records.length, current: 1, size: 100, hasNext: false, hasPrev: false, records })

  function mountInbox(
    request: ApprovalRequestDetail,
    over: { get?: jest.Mock; post?: jest.Mock; base?: Record<string, unknown> } = {},
  ) {
    const api = {
      get: over.get ?? jest.fn(async (path: string) => (path === '/approvals' ? pageOf([request]) : request)),
      post: over.post ?? jest.fn(async () => request),
    }
    let pollTask: () => Promise<void> = async () => undefined
    const app = mountSfc(inboxFile, {
      components: {
        ...uiStubs,
        // Separately loaded children do not inherit mountSfc's module aliases.
        ApprovalsApprovalRequestPanel: loadSfc(panelFile, { useI18n: () => T }, countdownAlias),
        ...specializedChildren(),
      },
      alias: countdownAlias,
      props: { base: over.base ?? { kind: 'project', slug: 'sandbox', projectId: 'p1' } },
      globals: {
        ref, computed: Vue.computed, watch: Vue.watch, nextTick: Vue.nextTick,
        onMounted: Vue.onMounted, onBeforeUnmount: Vue.onBeforeUnmount,
        useI18n: () => T,
        useAuth: () => ({ user: ref({ id: 'u2' }) }),
        useAppToast: () => toastRecorder(),
        useApi: () => ({ $api: api }),
        useRoute: () => ({ query: {} }),
        useRouter: () => ({ replace: jest.fn() }),
        useVisiblePolling: (task: () => Promise<void>) => {
          pollTask = task
          return { start: () => undefined, stop: () => undefined, runNow: task, isActive: () => true }
        },
        useProjectEvents: (_slug: string, _handlers: ProjectEventHandlers) => undefined,
      },
    })
    mountedApps.push(app)
    const settle = async (): Promise<void> => {
      for (let i = 0; i < 6; i += 1) {
        await new Promise((resolve) => { setImmediate(resolve) })
        await Vue.nextTick()
      }
    }
    return { app, api, settle, poll: () => pollTask() }
  }

  async function openRow(m: ReturnType<typeof mountInbox>): Promise<void> {
    await m.settle()
    const toggle = m.app.find('[data-testid="approval-request-toggle"]')[0]
    if (!toggle) throw new Error('the bash row was not listed')
    ;(toggle.props.onClick as () => void)()
    await m.settle()
  }

  test('AC-6 (end to end): Allow posts the fleet approval body to the engine', async () => {
    const m = mountInbox(bashRequest() as ApprovalRequestDetail)
    await openRow(m)
    ;(m.app.find('[data-testid="approval-request-bash-allow"]')[0]?.props.onClick as () => void)()
    await m.settle()
    expect(m.api.post).toHaveBeenCalledWith('/approvals/r1/decisions', { decision: 'approve', params: { choice: 'allow' } })
  })

  test('AC-10 (end to end): Raise posts the raised amount and the ticked ids to the engine', async () => {
    const m = mountInbox(budgetRequest() as ApprovalRequestDetail)
    await openRow(m)
    ;(m.app.find('[data-testid="approval-request-budget-amount"]')[0]?.props['onUpdate:modelValue'] as (v: string) => void)('50')
    ;(m.app.find('[data-testid="approval-request-candidate-j2"]')[0]?.props.onChange as () => void)()
    await Vue.nextTick()
    ;(m.app.find('[data-testid="approval-request-budget-raise"]')[0]?.props.onClick as () => void)()
    await m.settle()
    expect(m.api.post).toHaveBeenCalledWith('/approvals/r1/decisions', { decision: 'approve', params: { amountUsd: 50, requeueJobIds: ['j1'] } })
  })

  test('AC-4 (end to end): the project inbox passes its slug, so the job link resolves', async () => {
    const m = mountInbox(bashRequest() as ApprovalRequestDetail)
    await openRow(m)
    expect(m.app.find('[data-testid="approval-request-bash-job"]')[0]?.props.to).toBe('/sandbox/fleet/jobs/j1')
  })

  test('a raised budget stop shows its re-queue results without being reopened or reloaded', async () => {
    const pending = budgetRequest()
    // `POST /approvals/:id/decisions` answers the request alone: its engine `details` block is read-only
    // enrichment, so the re-queue results arrive on the detail read that follows the decision.
    const decided = budgetRequest({
      status: 'executed',
      details: { kind: 'budget', policyId: 'pol1', resolvedBy: 'user', outcome: { resumedAmountUsd: '50.0000', requeueResults: [] } },
    })
    const settled = budgetRequest({
      status: 'executed',
      details: {
        kind: 'budget', policyId: 'pol1', resolvedBy: 'user',
        outcome: { resumedAmountUsd: '50.0000', requeueResults: [{ jobId: 'j2', ok: false, error: '{"code":"fleet.jobState"}' }] },
      },
    })
    let detailReads = 0
    const get = jest.fn(async (path: string) => {
      if (path === '/approvals') return pageOf([pending])
      detailReads += 1
      return detailReads === 1 ? pending : settled
    })
    const m = mountInbox(pending, { get, post: jest.fn(async () => decided) })
    await openRow(m)
    ;(m.app.find('[data-testid="approval-request-budget-amount"]')[0]?.props['onUpdate:modelValue'] as (v: string) => void)('50')
    await Vue.nextTick()
    ;(m.app.find('[data-testid="approval-request-budget-raise"]')[0]?.props.onClick as () => void)()
    await m.settle()

    // Wire/copy read literally: the decide answer is not what the outcome panel can be built from.
    expect(m.api.post).toHaveBeenCalledWith('/approvals/r1/decisions', { decision: 'approve', params: { amountUsd: 50, requeueJobIds: ['j1', 'j2'] } })
    const row = m.app.find('[data-testid="approval-request-requeue-j2"]')[0]
    expect(row?.props['data-ok']).toBe('false')
    expect(m.app.textOf(row as never)).toContain(T.t('approvals.fleet.requeueFailure.notCancelled'))
    expect(m.app.find('[data-testid="approval-request-budget-raise"]')).toHaveLength(0)
  })

  /**
   * AC-15 assumes the outcome is eventually on screen. The decide answer carries no `details`, and the
   * read that adds them is a second request that can fail on its own — leaving the panel on a settled
   * budget stop with no re-queue results. Nothing about the list announces that miss: the settled
   * request drops off the Pending page, and on All it already carries the settled status. So the miss
   * is remembered and re-read, whatever the list says.
   */
  const settledOutcome = () => budgetRequest({
    status: 'executed',
    details: {
      kind: 'budget', policyId: 'pol1', resolvedBy: 'user',
      outcome: { resumedAmountUsd: '50.0000', requeueResults: [{ jobId: 'j2', ok: false, error: '{"code":"fleet.jobState"}' }] },
    },
  })
  /** The write's own answer: the request, settled, but without the engine's `details` block. */
  const decidedAnswer = () => budgetRequest({ status: 'executed', details: null })

  async function raiseAndSettle(m: ReturnType<typeof mountInbox>): Promise<void> {
    await openRow(m)
    ;(m.app.find('[data-testid="approval-request-budget-amount"]')[0]?.props['onUpdate:modelValue'] as (v: string) => void)('50')
    await Vue.nextTick()
    ;(m.app.find('[data-testid="approval-request-budget-raise"]')[0]?.props.onClick as () => void)()
    await m.settle()
  }

  test('AC-15 (edge): a failed enrichment read is retried on the next poll, so the outcome still arrives', async () => {
    const pending = budgetRequest()
    let listReads = 0
    let detailReads = 0
    const get = jest.fn(async (path: string) => {
      // Pending tab: a settled request is no longer on the page, so the list never mentions it again.
      if (path === '/approvals') {
        listReads += 1
        return pageOf(listReads === 1 ? [pending] : [])
      }
      detailReads += 1
      if (detailReads === 1) return pending
      if (detailReads === 2) throw new Error('read-down')
      return settledOutcome()
    })
    const m = mountInbox(pending, { get, post: jest.fn(async () => decidedAnswer()) })
    await raiseAndSettle(m)
    expect(m.api.post).toHaveBeenCalledTimes(1)
    // The write landed, the enrichment did not: the panel has no re-queue results to show.
    expect(m.app.find('[data-testid="approval-request-requeue-j2"]')).toHaveLength(0)

    await m.poll()
    await m.settle()

    expect(detailReads).toBe(3)
    const row = m.app.find('[data-testid="approval-request-requeue-j2"]')[0]
    expect(row?.props['data-ok']).toBe('false')
    expect(m.app.textOf(row as never)).toContain(T.t('approvals.fleet.requeueFailure.notCancelled'))
  })

  test('AC-15 (edge): the retry does not depend on the row still being listed or its status moving', async () => {
    const pending = budgetRequest()
    let listReads = 0
    let detailReads = 0
    const get = jest.fn(async (path: string) => {
      // All tab: after the decision the row is still listed, with the settled status the write already
      // gave the open detail — so a status comparison alone would never re-read it.
      if (path === '/approvals') {
        listReads += 1
        return pageOf(listReads === 1 ? [pending] : [budgetRequest({ status: 'executed' })])
      }
      detailReads += 1
      if (detailReads === 1) return pending
      if (detailReads === 2) throw new Error('read-down')
      return settledOutcome()
    })
    const m = mountInbox(pending, { get, post: jest.fn(async () => decidedAnswer()), base: { kind: 'all' } })
    await m.settle()
    ;(m.app.find('[data-testid="approvals-inbox-tab-all"]')[0]?.props.onClick as () => void)()
    await m.settle()
    // The All tab is the one that keeps listing a settled row, and it labels the status it carries.
    expect(m.app.find('[data-testid="approval-request-status"]')).toHaveLength(1)
    await raiseAndSettle(m)
    expect(m.app.find('[data-testid="approval-request-requeue-j2"]')).toHaveLength(0)

    await m.poll()
    await m.settle()
    expect(detailReads).toBe(3)
    expect(m.app.find('[data-testid="approval-request-requeue-j2"]')[0]?.props['data-ok']).toBe('false')
  })
})
