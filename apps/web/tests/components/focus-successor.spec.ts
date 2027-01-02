import { afterEach, describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { computed, nextTick, ref, watch } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode } from '../helpers/mount-sfc'
import { enI18n, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import * as apiModule from '../../composables/useApi'
import type { ApprovalRequestDetail, ApprovalRequestSummary } from '../../lib/approval-requests'
import type { ChatMessageDto, ThreadDetailDto } from '../../lib/thread-types'
import type { FleetJobDto } from '../../lib/fleet-types'
import type { LiveApprovalRequestEvent, ProjectEventHandlers } from '../../lib/project-event-stream'

/**
 * web-ux-p2-fixes US-004: focus successors after an intentional control removal.
 *
 * Every AC enters through the click a person makes — the Latest control, the pager, a decision, Clear
 * filters, the confirm/Dismiss pair, the enroll submit — and asserts on the successor the surface
 * names. The two regression guards (AC-2, AC-4) prove the opposite: a background arrival or refresh
 * never moves focus.
 *
 * `~/lib/focus-target` is aliased to spies, so a call records the target id without needing a DOM
 * (`focus-successor` covers ids; `tests/lib/focus-target.spec.ts` covers the helper itself). The
 * thread transcript is the one surface that focuses an element it holds a ref to, so AC-1 puts a
 * focus spy on the fake viewport node instead.
 */

const T = enI18n()
const NOW = new Date('2026-11-01T00:00:00.000Z')

afterEach(() => {
  jest.useRealTimers()
  jest.restoreAllMocks()
})

const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((resolve) => { setImmediate(resolve) })
    await Vue.nextTick()
  }
}

// ── ThreadTimeline ──────────────────────────────────────────────────────────────────────────

const threadDetail = (over: Record<string, unknown> = {}): ThreadDetailDto => ({
  id: 'th1',
  kind: 'REPO',
  repoId: 'r1',
  baseRef: 'main',
  feature: 'add-auth',
  title: 'Auth spec',
  createdById: 'u1',
  runnerId: 'r1',
  backend: { kind: 'native', model: 'gpt-5' },
  status: 'ACTIVE',
  archivedAt: null,
  skills: [],
  maxCostUsd: '5',
  costUsd: '0',
  tokens: { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0 },
  specPath: '.nax/features/add-auth/prd.json',
  pendingQuestion: null,
  session: null,
  lastActivityAt: '2026-10-14T00:00:00.000Z',
  createdAt: '2026-10-14T00:00:00.000Z',
  activeJob: null,
  sendRefusal: null,
  handoff: { plan: null, run: null },
  ...over,
})

const chatMessage = (over: Record<string, unknown> = {}): ChatMessageDto => ({
  id: 'm1',
  seq: 1,
  jobId: 'j1',
  turnId: 't1',
  role: 'assistant',
  authorUserId: null,
  clientMessageId: null,
  content: 'hello',
  toolSummary: null,
  status: 'complete',
  errorReason: null,
  usage: null,
  costUsd: null,
  costSource: null,
  createdAt: '2026-10-14T00:00:00.000Z',
  ...over,
})

function mountTimeline(messages: ChatMessageDto[] = []) {
  return mountSfc(webFile('components', 'fleet', 'threads', 'ThreadTimeline.vue'), {
    props: {
      thread: threadDetail(),
      messages,
      isCreator: true,
      canAnswer: true,
      slug: 'web',
      discardAuthority: { userId: 'u1', anyRow: true, ownRow: true },
    },
    components: uiStubs,
    alias: { '~/composables/useApprovalCountdown': { useApprovalCountdown: () => ({ now: ref(NOW) }) } },
    globals: { useI18n: () => T },
  })
}

describe('US-004 — ThreadTimeline Latest', () => {
  test('AC-1: activating Latest focuses the transcript viewport, which is labelled fleet.threads.timeline.transcriptLabel', async () => {
    const app = mountTimeline()
    const viewport = app.one('[data-testid="thread-timeline"]')
    if (!viewport) throw new Error('the transcript viewport is not rendered')
    const focus = jest.fn()
    viewport.focus = focus

    // The harness's fake viewport starts at zero geometry, which reads as "at the bottom"; give the
    // reader a scroll position more than 48 px above it so trackPosition records them as away.
    viewport.scrollHeight = 1000
    viewport.clientHeight = 500
    viewport.scrollTop = 0

    // Scrolling up reveals the Latest control; clicking it is the deliberate return to the end.
    ;(viewport.props.onScroll as () => void)()
    await Vue.nextTick()
    const latest = app.one('[data-testid="thread-latest"]')
    if (!latest) throw new Error('the Latest control is not rendered after scrolling away')
    ;(latest.props.onClick as () => void)()
    await Vue.nextTick()

    expect(viewport.props.tabindex).toBe('0')
    expect(viewport.props['aria-label']).toBe(T.t('fleet.threads.timeline.transcriptLabel'))
    expect(viewport.props['aria-label']).toBe('Conversation transcript')
    expect(focus).toHaveBeenCalled()
    app.unmount()
  })

  test('AC-2: content arriving while the composer is focused does not focus the viewport', async () => {
    // The timeline's follow path needs an observer and a location hash; the node environment has neither.
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: { hash: '' } } })
    let resized: (() => void) | undefined
    const disconnect = jest.fn()
    Object.defineProperty(globalThis, 'ResizeObserver', {
      configurable: true,
      value: class {
        constructor(callback: () => void) { resized = callback }
        observe(): void { /* the test fires the callback itself */ }
        disconnect(): void { disconnect() }
      },
    })
    try {
      const app = mountTimeline([chatMessage({ id: 'm1', content: 'first' })])
      await Vue.nextTick()
      const viewport = app.one('[data-testid="thread-timeline"]')
      if (!viewport) throw new Error('the transcript viewport is not rendered')
      const focus = jest.fn()
      viewport.focus = focus
      expect(resized).toBeDefined()

      // A streamed reply lands: the transcript is patched and its height moves.
      app.setProps({ messages: [chatMessage({ id: 'm1', content: 'first' }), chatMessage({ id: 'm2', seq: 2, content: 'answer' })] })
      resized?.()
      await Vue.nextTick()
      await Vue.nextTick()

      expect(focus).not.toHaveBeenCalled()

      // Control: the same spy does see the intentional return from Latest, so the guard above has teeth
      // and a reader's own scroll never moves focus either.
      viewport.scrollHeight = 1000
      viewport.clientHeight = 500
      viewport.scrollTop = 0
      ;(viewport.props.onScroll as () => void)()
      await Vue.nextTick()
      const latest = app.one('[data-testid="thread-latest"]')
      if (!latest) throw new Error('the Latest control is not rendered after scrolling away')
      ;(latest.props.onClick as () => void)()
      await Vue.nextTick()
      expect(focus).toHaveBeenCalledTimes(1)
      app.unmount()
    }
    finally {
      if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
      else Reflect.deleteProperty(globalThis, 'window')
      Reflect.deleteProperty(globalThis, 'ResizeObserver')
    }
  })
})

// ── ApprovalRequestInbox ─────────────────────────────────────────────────────────────────────

const inboxFile = webFile('components', 'approvals', 'ApprovalRequestInbox.vue')

const markdownStub = {
  renderMarkdownWithoutImages: (markdown: string) => `<p>${markdown}</p>`,
  sanitizeHtmlFragment: (html: string) => html,
}

const inboxRow = (id: string, over: Partial<ApprovalRequestSummary> = {}): ApprovalRequestSummary => ({
  id,
  permissionKey: 'label.create',
  projectId: 'p1',
  actorType: 'USER',
  actorId: 'u1',
  onBehalfOfType: null,
  onBehalfOfId: null,
  origin: 'fleet',
  redeem: false,
  requiredMode: 'human',
  status: 'pending',
  satisfiedBy: null,
  approverType: null,
  approverId: null,
  expiresAt: '2026-11-01T00:10:00.000Z',
  decidedAt: null,
  settledAt: null,
  createdAt: '2026-10-31T23:59:00.000Z',
  ...over,
})

const inboxDetail = (summary: ApprovalRequestSummary): ApprovalRequestDetail => ({
  ...summary,
  input: null,
  result: null,
  details: null,
  decisions: [],
})

const inboxPage = (records: ApprovalRequestSummary[], over: Record<string, unknown> = {}) => ({
  total: records.length,
  current: 1,
  size: 100,
  hasNext: false,
  hasPrev: false,
  records,
  ...over,
})

const liveEvent = (id: string): LiveApprovalRequestEvent =>
  ({ id, type: 'approval_request', projectId: 'p1', requestId: 'r1', status: 'pending', at: '2026-11-01T00:00:00.000Z' })

/**
 * The panel the inbox renders in an open row, reduced to the one decision this story needs: the
 * inbox's own decide path runs, without mounting the whole review card.
 */
const decisionPanelStub = {
  name: 'StubApprovalRequestPanel',
  emits: ['decide', 'cancel', 'expired'],
  setup(_props: unknown, { emit }: { emit: (event: string, ...args: unknown[]) => void }) {
    return () => Vue.h('button', {
      'data-testid': 'approval-panel-decide',
      onClick: () => emit('decide', { decision: 'approve' }),
    })
  },
}

function mountInbox(options: { get: jest.Mock; post?: jest.Mock; base?: Record<string, unknown>; query?: Record<string, string> }) {
  const api = { get: options.get, post: options.post ?? jest.fn(async () => ({})) }
  const toast = toastRecorder()
  const replace = jest.fn()
  const start = jest.fn()
  const stop = jest.fn()
  const focusById = jest.fn(() => true)
  let pollTask: () => Promise<void> = async () => undefined
  let live: ProjectEventHandlers | null = null
  const alias = {
    '~/composables/useApi': apiModule,
    '~/composables/useApprovalCountdown': { useApprovalCountdown: () => ({ now: ref(NOW) }) },
    '~/lib/markdown': markdownStub,
    '~/lib/focus-target': { focusById, focusFirstInvalid: () => false },
  }
  const app = mountSfc(inboxFile, {
    components: { ...uiStubs, ApprovalsApprovalRequestPanel: decisionPanelStub },
    alias,
    props: { base: options.base ?? { kind: 'project', slug: 'sandbox', projectId: 'p1' } },
    globals: {
      ref, computed, watch, nextTick,
      onMounted: Vue.onMounted,
      onBeforeUnmount: Vue.onBeforeUnmount,
      useI18n: () => T,
      useAuth: () => ({ user: ref({ id: 'u2' }) }),
      useAppToast: () => toast,
      useApi: () => ({ $api: api }),
      useRoute: () => ({ query: options.query ?? {} }),
      useRouter: () => ({ replace }),
      useVisiblePolling: (task: () => Promise<void>) => {
        pollTask = task
        return { start, stop, runNow: async () => { await task() }, isActive: () => true }
      },
      useProjectEvents: (_slug: string, handlers: ProjectEventHandlers) => { live = handlers },
    },
  })
  const byId = (id: string) => app.find(`[data-testid="${id}"]`)
  const rowEl = (id: string) => byId(`approval-request-row-${id}`)[0]
  const toggle = async (id: string) => {
    const button = app.find('[data-testid="approval-request-toggle"]', rowEl(id))[0]
    ;(button.props.onClick as () => void)()
    await settle()
  }
  /** The deliberate decision: the open row's panel emits `decide`, then the 300 ms live reload lands. */
  const decide = async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
    ;(byId('approval-panel-decide')[0].props.onClick as () => void)()
    await settle()
    jest.advanceTimersByTime(300)
    jest.useRealTimers()
    await settle()
  }
  return { app, api, toast, replace, focusById, settle, byId, rowEl, toggle, decide, poll: () => pollTask(), live: () => live }
}

describe('US-004 — ApprovalRequestInbox paging', () => {
  test('AC-3: activating Next page focuses the results heading, an h2 with tabindex -1', async () => {
    const get = jest.fn(async () => inboxPage([inboxRow('r1')], { hasNext: true, size: 20 }))
    const m = mountInbox({ get, base: { kind: 'all' } })
    await m.settle()
    m.focusById.mockClear()
    ;(m.byId('approvals-inbox-next')[0].props.onClick as () => void)()
    await m.settle()

    expect(m.focusById).toHaveBeenCalledWith('approval-inbox-results-heading')
    const heading = m.app.one('[id="approval-inbox-results-heading"]')
    expect(heading?.tag).toBe('h2')
    expect(heading?.props.tabindex).toBe('-1')
    expect(m.app.textOf(heading as FakeNode)).toBe(T.t('approvals.inbox.resultsHeading'))
    m.app.unmount()
  })

  test('AC-3 (failure): a pager reload that fails still lands on the results heading the failure state renders', async () => {
    let calls = 0
    const get = jest.fn(async () => {
      calls += 1
      if (calls === 1) return inboxPage([inboxRow('r1')], { hasNext: true, size: 20 })
      throw new Error('offline')
    })
    const m = mountInbox({ get, base: { kind: 'all' } })
    await m.settle()
    m.focusById.mockClear()
    ;(m.byId('approvals-inbox-next')[0].props.onClick as () => void)()
    await m.settle()

    // The reload failed, so the failure state is what the reader is left with: the target the intent
    // names has to be on screen there, or the focus call finds nothing.
    expect(m.byId('approvals-inbox-load-failed')).toHaveLength(1)
    expect(m.focusById).toHaveBeenCalledWith('approval-inbox-results-heading')
    const heading = m.app.one('[id="approval-inbox-results-heading"]')
    expect(heading).toBeDefined()
    expect(heading?.tag).toBe('h2')
    expect(heading?.props.tabindex).toBe('-1')
    expect(m.app.textOf(heading as FakeNode)).toBe(T.t('approvals.inbox.resultsHeading'))
    m.app.unmount()
  })

  test('AC-4: a background refresh of the inbox never calls focusById', async () => {
    const get = jest.fn(async () => inboxPage([inboxRow('r1')], { hasNext: true, size: 20 }))
    const m = mountInbox({ get })
    await m.settle()

    // A visible-tab poll and a live approval event both refresh the list behind the reader.
    await m.poll()
    await m.settle()
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
    m.live()?.onApprovalRequest?.(liveEvent('e1'))
    jest.advanceTimersByTime(300)
    jest.useRealTimers()
    await m.settle()

    expect(get.mock.calls.length).toBeGreaterThan(1)
    expect(m.focusById).not.toHaveBeenCalled()

    // Control: the same spy records the pager's deliberate move, so the guard above can fail.
    ;(m.byId('approvals-inbox-next')[0].props.onClick as () => void)()
    await m.settle()
    expect(m.focusById).toHaveBeenCalledWith('approval-inbox-results-heading')
    m.app.unmount()
  })
})

describe('US-004 — ApprovalRequestInbox decision', () => {
  test('AC-5: on the All tab, a decision leaves the row listed and focus moves to that row’s toggle', async () => {
    const pending = inboxRow('r1')
    const settled = inboxRow('r1', { status: 'executed' })
    let listed: ApprovalRequestSummary[] = [pending]
    const get = jest.fn(async (path: string) => (path === '/approvals' ? inboxPage(listed) : inboxDetail(listed[0] ?? settled)))
    const post = jest.fn(async () => ({ ...inboxDetail(settled), details: null }))
    const m = mountInbox({ get, post })
    await m.settle()
    ;(m.byId('approvals-inbox-tab-all')[0].props.onClick as () => void)()
    await m.settle()
    await m.toggle('r1')

    // The All tab keeps a decided request, so the row survives the reload under its new status.
    listed = [settled]
    m.focusById.mockClear()
    await m.decide()

    expect(post).toHaveBeenCalledWith('/approvals/r1/decisions', { decision: 'approve' })
    expect(m.focusById).toHaveBeenCalledWith('approval-request-summary-r1')
    const toggle = m.app.one('[id="approval-request-summary-r1"]')
    expect(toggle?.props['data-testid']).toBe('approval-request-toggle')
    m.app.unmount()
  })

  test('AC-6: on the Pending tab, a decision whose reload no longer lists the row focuses the results heading', async () => {
    const pending = inboxRow('r1')
    const settled = inboxRow('r1', { status: 'executed' })
    let listed: ApprovalRequestSummary[] = [pending]
    const get = jest.fn(async (path: string) => (path === '/approvals' ? inboxPage(listed) : inboxDetail(listed[0] ?? settled)))
    const post = jest.fn(async () => ({ ...inboxDetail(settled), details: null }))
    // The route names the row, so the detail of r1 is already open — and still shown after the decision.
    const m = mountInbox({ get, post, query: { id: 'r1' } })
    await m.settle()
    expect(m.byId('approval-panel-decide')).toHaveLength(1)

    listed = []
    m.focusById.mockClear()
    await m.decide()

    expect(post).toHaveBeenCalledWith('/approvals/r1/decisions', { decision: 'approve' })
    expect(m.focusById).toHaveBeenCalledWith('approval-inbox-results-heading')
    expect(m.focusById).not.toHaveBeenCalledWith('approval-request-summary-r1')
    m.app.unmount()
  })
})

// ── Ticket board Clear filters ───────────────────────────────────────────────────────────────

describe('US-004 — ticket board Clear filters', () => {
  test('AC-7: activating Clear filters focuses the board search input', async () => {
    const focusById = jest.fn(() => true)
    const page = mountSfc(webFile('pages', '[project]', 'index.vue'), {
      alias: {
        '~/composables/useVisiblePolling': { useVisiblePolling: () => ({ start: () => undefined, stop: () => undefined }) },
        '~/components/ProjectSetupChecklist.vue': { __esModule: true, default: { inheritAttrs: false, render: () => null } },
        '~/composables/useProjectRef': { useProjectRef: () => ({ name: ref(null), id: ref(null), load: async () => null }) },
        '~/lib/focus-target': { focusById, focusFirstInvalid: () => false },
      },
      components: {
        ...uiStubs,
        TicketBoard: { inheritAttrs: false, render: () => null },
        CreateTicketDialog: { inheritAttrs: false, render: () => null },
        ImportIssueDialog: { inheritAttrs: false, render: () => null },
      },
      globals: {
        useRoute: () => ({ params: { project: 'demo' } }),
        useRouter: () => ({ push: jest.fn() }),
        useI18n: () => T,
        useAppToast: () => toastRecorder(),
        useApi: () => ({ $api: { get: jest.fn(async () => ({ records: [], total: 0, current: 1, size: 100, hasNext: false, hasPrev: false })) } }),
        useAsyncData: () => ({
          data: ref({ records: [{ id: 't1', ref: 'KOD-1', title: 'First', type: 'BUG', priority: 'HIGH' }], total: 1, current: 1, size: 100, hasNext: false, hasPrev: false }),
          pending: ref(false),
          error: ref(null),
          refresh: jest.fn(async () => undefined),
        }),
        useProjectEvents: () => undefined,
      },
    })
    try {
      await settle()
      // Filtering is what puts the Clear filters control on screen.
      const typeFilter = page.one('[id="board-filter-type"]')
      if (!typeFilter) throw new Error('the board type filter is not rendered')
      ;(typeFilter.props['onUpdate:modelValue'] as (value: string) => void)('BUG')
      await settle()
      const clear = page.find('[data-stub="button"]').find((node) => page.textOf(node) === T.t('tickets.filter.clear'))
      if (!clear) throw new Error('Clear filters is not rendered under an active filter')
      focusById.mockClear()
      ;(clear.props.onClick as () => void)()
      await settle()

      expect(focusById).toHaveBeenCalledWith('board-search')
      expect(page.one('[id="board-search"]')?.props.id).toBe('board-search')
    }
    finally {
      page.unmount()
    }
  })
})

// ── Run history ──────────────────────────────────────────────────────────────────────────────

const jobsFile = webFile('pages', '[project]', 'fleet', 'index.vue')

const jobFixture = (over: Partial<FleetJobDto> = {}): FleetJobDto => ({
  id: 'j1', projectId: 'p1', repoId: 'r1', ref: 'main', command: 'RUN', feature: 'login', planFrom: null, profiles: [], maxCostUsd: '1',
  bashMode: 'raw', approvalTimeoutSec: 600, pendingApprovals: 0, selectorLabels: [], pinnedRunnerId: null,
  runnerId: null, leaseEpoch: 1, state: 'QUEUED', stateReason: null, requestedById: 'u1', requesterName: null, threadTitle: null,
  queuedAt: '2026-10-01T00:00:00Z', assignedAt: null, startedAt: null, finishedAt: null, cancelRequestedAt: null, naxRunId: null,
  naxLogRunId: null, naxCostRunId: null, progress: null, currentStoryId: null, currentPhase: null, costSpentUsd: '0',
  lastHeartbeatAt: null, finishResult: null, escalationReason: null, exitCode: null, resultBranch: null, resultSha: null,
  resultPrUrl: null, wipPush: null, stories: null, storiesTruncated: false, postRun: null, scheduleId: null, coalescedCount: 0,
  configEdit: null, workflow: null, ...over,
})

function mountJobsPage() {
  const noop = async (): Promise<void> => undefined
  const focusById = jest.fn(() => true)
  const load = jest.fn(async () => true)
  const app = mountSfc(jobsFile, {
    alias: { '~/lib/focus-target': { focusById, focusFirstInvalid: () => false } },
    components: { ...uiStubs, RepoConfigList: { render: () => null } },
    globals: {
      useRoute: () => ({ params: { project: 'demo' } }),
      useI18n: () => T,
      useAppToast: () => toastRecorder(),
      useFleetJobs: () => ({ jobs: ref([jobFixture()]), total: ref(1), hasNext: ref(true), load }),
      useFleetDispatchOptions: () => ({ repos: ref([]), runners: ref([]), repoName: () => 'repo', runnerName: () => null, load: noop }),
      useProjectMemberNames: () => ({ members: ref([]), nameOf: () => null, load: noop }),
      useProjectPermissions: () => ({ permissions: ref({ has: () => true }) }),
      useProjectEvents: noop,
    },
  })
  return { app, focusById, load }
}

describe('US-004 — run history', () => {
  test('AC-8: activating Clear filters focuses the results heading, an h2 with tabindex -1', async () => {
    const { app, focusById } = mountJobsPage()
    try {
      await settle()
      ;(app.one('[data-testid="fleet-filter-chip-FAILED"]')?.props.onClick as () => void)()
      await settle()
      focusById.mockClear()
      ;(app.one('[data-testid="fleet-clear"]')?.props.onClick as () => void)()
      await settle()

      expect(focusById).toHaveBeenCalledWith('fleet-jobs-results-heading')
      const heading = app.one('[id="fleet-jobs-results-heading"]')
      expect(heading?.tag).toBe('h2')
      expect(heading?.props.tabindex).toBe('-1')
      expect(app.textOf(heading as FakeNode)).toBe(T.t('fleet.jobs.resultsHeading'))
    }
    finally {
      app.unmount()
    }
  })

  test('AC-9: activating Next page focuses the results heading', async () => {
    const { app, focusById } = mountJobsPage()
    try {
      await settle()
      const next = app.find('[data-stub="button"]').find((node) => app.textOf(node) === T.t('fleet.jobs.next'))
      if (!next) throw new Error('the run history pager is not rendered')
      focusById.mockClear()
      ;(next.props.onClick as () => void)()
      await settle()

      expect(focusById).toHaveBeenCalledWith('fleet-jobs-results-heading')
    }
    finally {
      app.unmount()
    }
  })
})

// ── Run inspector confirmation ────────────────────────────────────────────────────────────────

describe('US-004 — FleetRunInspector cancel confirmation', () => {
  test('AC-10: opening the confirmation focuses Go back; dismissing it focuses the Cancel trigger', async () => {
    const focusById = jest.fn(() => true)
    const detail = { id: 'job', command: 'RUN', state: 'RUNNING', requestedById: 'me', repoId: 'r1', cancelRequestedAt: null }
    const app = mountSfc(webFile('components', 'fleet', 'FleetRunInspector.vue'), {
      alias: {
        '~/composables/useApprovalInbox': { useApprovalInbox: () => ({ get: async (id: string) => ({ id, status: 'pending' }) }) },
        '~/lib/focus-target': { focusById, focusFirstInvalid: () => false },
      },
      components: uiStubs,
      props: { slug: 'web', summary: detail },
      globals: {
        useAuth: () => ({ user: ref({ id: 'me' }) }),
        useI18n: () => T,
        useAppToast: () => toastRecorder(),
        useProjectPermissions: () => ({ permissions: ref(new Set(['fleet.job.cancel'])) }),
        useFleetJobs: () => ({ get: async () => detail, cancel: async () => ({}), requeue: async () => ({}) }),
      },
    })
    const find = (id: string) => app.one(`[data-testid="${id}"]`)
    const click = async (id: string) => {
      await (find(id)?.props.onClick as () => unknown)()
      await settle()
    }
    try {
      await settle()
      focusById.mockClear()
      await click('run-cancel')

      expect(focusById).toHaveBeenCalledWith('fleet-run-inspector-keep-running')
      const keepRunning = app.one('[id="fleet-run-inspector-keep-running"]')
      expect(app.textOf(keepRunning as FakeNode)).toBe(T.t('fleet.jobs.history.back'))

      focusById.mockClear()
      ;(keepRunning?.props.onClick as () => void)()
      await settle()

      expect(focusById).toHaveBeenCalledWith('fleet-run-inspector-cancel')
      const cancel = app.one('[id="fleet-run-inspector-cancel"]')
      expect(cancel?.props['data-testid']).toBe('run-cancel')
    }
    finally {
      app.unmount()
    }
  })
})

// ── Enrollment token result ───────────────────────────────────────────────────────────────────

describe('US-004 — EnrollmentTokenDialog result', () => {
  test('AC-11: showing a created token focuses the result heading, and the token is never in an aria-live region', async () => {
    const focusById = jest.fn(() => true)
    const api = {
      get: jest.fn(async () => ({ records: [], total: 0, current: 1, size: 100, hasNext: false, hasPrev: false })),
      post: jest.fn(async () => ({ id: 'e1', labels: [], expiresAt: '2026-11-02T00:00:00Z', usedAt: null, runnerId: null, createdById: 'u1', createdAt: '2026-11-01T00:00:00Z', token: 'ke_secret' })),
    }
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
    const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: { origin: 'https://koda.example.com' } } })
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: jest.fn(async () => undefined) } } })
    const app = mountSfc(webFile('components', 'fleet', 'EnrollmentTokenDialog.vue'), {
      alias: {
        '~/composables/useApi': apiModule,
        '~/lib/focus-target': { focusById, focusFirstInvalid: () => false },
      },
      components: uiStubs,
      props: { open: true },
      globals: {
        ref, computed, watch, nextTick,
        onMounted: Vue.onMounted,
        onBeforeUnmount: Vue.onBeforeUnmount,
        useI18n: () => T,
        useAppToast: () => toastRecorder(),
        useApi: () => ({ $api: api }),
        useFleetRunners: () => ({ createEnrollment: async (labels: string[]) => ({ id: 'e1', labels, expiresAt: '2026-11-02T00:00:00Z', usedAt: null, runnerId: null, createdById: 'u1', createdAt: '2026-11-01T00:00:00Z', token: 'ke_secret' }) }),
      },
    })
    try {
      await settle()
      const form = app.one('form')
      if (!form) throw new Error('the enrollment form is not rendered')
      focusById.mockClear()
      await (form.props.onSubmit as () => Promise<void>)()
      await settle()

      expect(app.text()).toContain('ke_secret')
      expect(focusById).toHaveBeenCalledWith('enrollment-token-result-heading')
      const heading = app.one('[id="enrollment-token-result-heading"]')
      expect(heading?.tag).toBe('h3')
      expect(heading?.props.tabindex).toBe('-1')
      expect(app.textOf(heading as FakeNode)).toBe(T.t('fleet.runners.enrollment.resultHeading'))

      // The one-time token is not announced by a live region: no ancestor of it is live.
      const token = app.one('[data-testid="enrollment-token"]')
      if (!token) throw new Error('the token field is not rendered')
      const ancestors: FakeNode[] = []
      for (let node: FakeNode | null = token.parent; node !== null; node = node.parent) ancestors.push(node)
      expect(ancestors.filter((node) => node.props['aria-live'] !== undefined)).toEqual([])
      const liveNodes: FakeNode[] = []
      const walk = (node: FakeNode): void => {
        if (node.props['aria-live'] !== undefined) liveNodes.push(node)
        node.children.forEach(walk)
      }
      walk(app.root)
      expect(liveNodes).toEqual([])
    }
    finally {
      app.unmount()
      if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
      else Reflect.deleteProperty(globalThis, 'window')
      if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator)
      else Reflect.deleteProperty(globalThis, 'navigator')
    }
  })
})
