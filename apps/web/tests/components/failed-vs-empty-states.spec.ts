/**
 * US-005 — a failed read, a refused read, a filtered zero result and a true empty answer are four
 * different facts, and each spec below mounts the real component or page that has to tell them apart.
 *
 * AC-1..AC-3: the job page owns the timeline's event read and the timeline renders its failure
 * inline (real `FleetJobTimeline`, real page).
 * AC-4..AC-6: `ProjectMembersPanel` with the real membership, role and permission composables.
 * AC-7: the model-access page's Profiles tab.
 * AC-8..AC-10: the memory page with its composable doubled, so a filter and an empty answer are
 * driven directly.
 * AC-11..AC-12: the run history page after a failed live refresh.
 */
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { computed, defineComponent, h, nextTick, ref, shallowRef, watch } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { Mounted } from '../helpers/mount-sfc'
import { enI18n, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import { allById, byId, call, settle } from '../helpers/roles-dom'
import { fakeAsyncData, globalPermissionsStub, projectPermissionsStub } from '../helpers/permission-nav'
import * as apiModule from '../../composables/useApi'
import { ApiError } from '../../composables/useApi'
import { useProjectMembers } from '../../composables/useProjectMembers'
import { useProjectRoles } from '../../composables/useProjectRoles'
import { useRoleBindings } from '../../composables/useRoleBindings'
import { useProjectPermissions } from '../../composables/usePermissions'
import * as memoryModule from '../../composables/useMemory'
import type { CredentialBoard } from '~/lib/fleet-credential-board'
import type { FleetJobDto } from '../../lib/fleet-types'

const inert = (name: string) => defineComponent({ name, setup: () => () => null })
/** An explicitly imported child component, replaced for the mount (mount-sfc resolves `~/…` imports). */
const esm = (component: unknown): unknown => ({ __esModule: true, default: component })

// ─────────────────────────────────────────────────────────────────────────────
// AC-1 .. AC-3 — the job page's event timeline
// ─────────────────────────────────────────────────────────────────────────────

const jobFixture = (over: Partial<FleetJobDto> = {}): FleetJobDto => ({
  fixReady: null,
  id: 'j1',
  projectId: 'p1',
  repoId: 'r1',
  ref: 'main',
  command: 'RUN',
  feature: 'login',
  planFrom: null,
  profiles: [],
  maxCostUsd: '5.0000',
  bashMode: 'approve',
  approvalTimeoutSec: 600,
  pendingApprovals: 0,
  selectorLabels: [],
  pinnedRunnerId: null,
  runnerId: null,
  leaseEpoch: 1,
  state: 'RUNNING',
  stateReason: null,
  requestedById: 'u1',
  requesterName: null,
  threadTitle: null,
  queuedAt: '2026-10-01T00:00:00.000Z',
  assignedAt: null,
  startedAt: null,
  finishedAt: null,
  cancelRequestedAt: null,
  naxRunId: null,
  naxLogRunId: null,
  naxCostRunId: null,
  progress: null,
  currentStoryId: null,
  currentPhase: null,
  costSpentUsd: '0.0000',
  lastHeartbeatAt: null,
  finishResult: null,
  escalationReason: null,
  exitCode: null,
  resultBranch: null,
  resultSha: null,
  resultPrUrl: null,
  wipPush: null,
  stories: null,
  storiesTruncated: false,
  postRun: null,
  scheduleId: null,
  coalescedCount: 0,
  tickets: null,
  configEdit: null,
  workflow: null,
  ...over,
} as FleetJobDto)

const eventRow = (seq: number) => ({
  id: `e${seq}`, seq, leaseEpoch: 1, runnerSeq: null, type: 'state', payload: { to: 'RUNNING' }, createdAt: '2026-11-30T00:00:00.000Z',
})

const emptyEventPage = { records: [], total: 0, current: 1, size: 50, hasNext: false, hasPrev: false }

/** The real job page with the real `FleetJobTimeline`; only the event read (`jobsApi.events`) is under test. */
function mountJobPage(events: jest.Mock) {
  const job = jobFixture()
  const toasts = toastRecorder()
  const get = jest.fn(async () => ({ total: 0, current: 1, size: 100, hasNext: false, hasPrev: false, records: [] }))
  const api = (): { $api: { get: jest.Mock } } => ({ $api: { get } })
  const app = mountSfc(webFile('pages', '[project]', 'fleet', 'jobs', '[id]', 'index.vue'), {
    components: { ...uiStubs, FleetBudgetBanner: inert('budget-banner') },
    alias: {
      '~/composables/useApi': apiModule,
      '~/composables/useApprovalCountdown': { useApprovalCountdown: () => ({ now: ref(new Date('2026-10-03T10:05:00.000Z')) }) },
      '~/composables/useApprovalInbox': { useApprovalInbox: () => ({ listForJob: async () => [], get: async () => null }) },
      '~/composables/useHeldRequests': {
        requestFingerprint: () => 'fp',
        useHeldRequests: () => ({ held: () => null, hold: () => undefined, release: () => undefined }),
      },
      '~/components/fleet/FleetJobProgress.vue': esm(inert('job-progress')),
      '~/components/fleet/FleetJobStateBadge.vue': esm(inert('job-state-badge')),
      '~/components/fleet/FleetJobWorkflow.vue': esm(inert('job-workflow')),
      '~/components/fleet/FleetJobOpenItems.vue': esm(inert('job-open-items')),
      '~/components/fleet/FleetJobAgentResult.vue': esm(inert('job-agent-result')),
      '~/components/fleet/FleetPlacementResult.vue': esm(inert('job-placement-result')),
      '~/components/fleet/story-graph/FleetJobPipeline.vue': esm(inert('job-pipeline')),
      '~/components/fleet/config/ConfigJobPanel.vue': esm(inert('job-config-panel')),
      '~/components/fleet/config/ConfigPrDialog.vue': esm(inert('job-config-pr-dialog')),
      '~/components/fleet/JobApprovals.vue': esm(inert('job-approvals')),
      '~/components/fleet/JobAnalytics.vue': esm(inert('job-analytics')),
    },
    globals: {
      ref, computed, watch, nextTick,
      onMounted: Vue.onMounted,
      onBeforeUnmount: Vue.onBeforeUnmount,
      definePageMeta: () => undefined,
      useRoute: () => ({ params: { project: 'koda', id: job.id }, hash: '' }),
      useI18n: () => enI18n(),
      useAppToast: () => toasts,
      useApi: api,
      useAuth: () => ({ user: ref({ id: 'u2' }) }),
      useProjectPermissions: () => projectPermissionsStub([]),
      navigateTo: jest.fn(async () => undefined),
      useFleetJobs: () => ({
        get: jest.fn(async () => job),
        events,
        cancel: jest.fn(),
        requeue: jest.fn(),
        downloadBundle: jest.fn(),
      }),
      useFleetDispatchOptions: () => ({
        settled: ref(true),
        load: jest.fn(async () => undefined),
        repoName: (id: string) => id,
        runnerName: (id: string | null) => id,
      }),
      useProjectMemberNames: () => ({ load: jest.fn(async () => undefined), nameOf: () => null }),
      useFleetRepoConfig: () => ({ submitRegenerate: jest.fn() }),
      useFleetJobLogs: () => ({ list: jest.fn(async () => ({ attempts: [] })) }),
      useProjectEvents: () => undefined,
    },
  })
  return { app, events }
}

const timelineText = (app: Mounted): string => {
  const timeline = app.one('[data-testid="fleet-job-timeline"]')
  expect(timeline).toBeDefined()
  return timeline ? app.textOf(timeline) : ''
}

describe('US-005 AC-1..AC-3: the job page reports a failed event read inline', () => {
  test('AC-1: a failed first event read renders an inline error with Retry and no empty copy', async () => {
    const events = jest.fn(async () => { throw new Error('offline') })
    const m = mountJobPage(events)
    try {
      await settle()
      const text = timelineText(m.app)
      expect(text).toContain('Failed to load data')
      expect(text).toContain('Retry')
      expect(allById(m.app, 'fleet-job-timeline-retry')).toHaveLength(1)
      expect(text).not.toContain('No events yet')
    } finally {
      m.app.unmount()
    }
  })

  test('AC-2: Retry repeats the event request once and an empty answer shows the empty copy', async () => {
    const events = jest.fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(emptyEventPage)
    const m = mountJobPage(events)
    try {
      await settle()
      expect(events).toHaveBeenCalledTimes(1)

      call(byId(m.app, 'fleet-job-timeline-retry'), 'onClick')
      await settle()

      expect(events).toHaveBeenCalledTimes(2)
      expect(events.mock.calls.map((args) => args.slice(0, 2))).toEqual([['j1', 1], ['j1', 1]])
      const text = timelineText(m.app)
      expect(text).toContain('No events yet')
      expect(text).not.toContain('Failed to load data')
    } finally {
      m.app.unmount()
    }
  })

  test('AC-3: a failed later page keeps the loaded rows and shows the error with Retry below them', async () => {
    const events = jest.fn()
      .mockResolvedValueOnce({ records: [eventRow(1)], total: 2, current: 1, size: 1, hasNext: true, hasPrev: false })
      .mockRejectedValueOnce(new Error('offline'))
    const m = mountJobPage(events)
    try {
      await settle()
      expect(allById(m.app, 'fleet-job-event')).toHaveLength(1)

      call(byId(m.app, 'fleet-job-events-more'), 'onClick')
      await settle()

      expect(events).toHaveBeenCalledTimes(2)
      expect(events.mock.calls[1]?.slice(0, 2)).toEqual(['j1', 2])
      // The row that was already read is still listed.
      expect(allById(m.app, 'fleet-job-event')).toHaveLength(1)
      const timeline = m.app.one('[data-testid="fleet-job-timeline"]')
      const children = timeline?.children ?? []
      const rowsIndex = children.findIndex((node) => node.tag === 'ol')
      const errorIndex = children.findIndex((node) => node.props['data-testid'] === 'fleet-job-timeline-error')
      expect(rowsIndex).toBeGreaterThan(-1)
      expect(errorIndex).toBeGreaterThan(rowsIndex)
      expect(timelineText(m.app)).toContain('Failed to load data')
      expect(allById(m.app, 'fleet-job-timeline-retry')).toHaveLength(1)
      expect(timelineText(m.app)).not.toContain('No events yet')
    } finally {
      m.app.unmount()
    }
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// AC-4 .. AC-6 — the project members panel
// ─────────────────────────────────────────────────────────────────────────────

const ROLES = [
  { id: 'r1', key: 'project-admin', name: 'Project Admin', description: '', system: true },
  { id: 'r2', key: 'developer', name: 'Developer', description: '', system: true },
]

const userRow = () => ({
  principalType: 'USER' as const,
  principalId: 'u1',
  userId: 'u1',
  email: 'u1@example.test',
  agentSlug: null,
  name: 'User One',
  disabled: false,
  joinedAt: '2026-01-01T00:00:00Z',
  bindings: [{ id: 'b1', roleKey: 'developer', roleName: 'Developer' }],
})

const agentRow = () => ({
  principalType: 'AGENT' as const,
  principalId: 'a1',
  userId: null,
  email: null,
  agentSlug: 'listed-bot',
  name: 'Listed Bot',
  disabled: false,
  joinedAt: '2026-02-01T00:00:00Z',
  bindings: [{ id: 'ag1', roleKey: 'developer', roleName: 'Developer' }],
})

interface PanelOptions {
  /** The caller's project key set, so the panel is in its full (writable) mode. */
  keys?: readonly string[]
  rows?: Array<ReturnType<typeof userRow> | ReturnType<typeof agentRow>>
  agents?: Array<{ id: string; slug: string; name: string }>
  /** The membership route answers 403. */
  refuseMembers?: boolean
  /** The roles route answers 403 too (the audit's refused case). */
  refuseRoles?: boolean
}

async function mountPanel(options: PanelOptions = {}) {
  const keys = options.keys ?? ['member.add', 'role.binding.manage']
  const rows = options.rows ?? [userRow()]
  const agents = options.agents ?? []
  const get = jest.fn(async (path: string) => {
    if (path === '/me/permissions') return { scope: 'project', projectSlug: 'web', keys: [...keys] }
    if (path === '/projects/web/members') {
      if (options.refuseMembers === true) throw new ApiError(403, 'Missing member.read')
      return { records: rows, total: rows.length, current: 1, size: 20, hasNext: false, hasPrev: false }
    }
    if (path === '/projects/web/roles') {
      if (options.refuseRoles === true) throw new ApiError(403, 'Missing role.read')
      return ROLES
    }
    if (path === '/agents') return agents
    throw new Error(`unexpected GET ${path}`)
  })
  const toast = { success: jest.fn(), error: jest.fn() }
  const api = () => ({ $api: { get, post: jest.fn(), delete: jest.fn() } })
  const host = globalThis as Record<string, unknown>
  host.useAsyncData = fakeAsyncData
  host.useApi = api
  const app = mountSfc(webFile('components', 'ProjectMembersPanel.vue'), {
    props: { slug: 'web', projectId: 'p1' },
    components: uiStubs,
    globals: {
      useApi: api,
      useI18n: () => enI18n(),
      useAppToast: () => toast,
      useProjectPermissions,
      useGlobalPermissions: () => globalPermissionsStub(['user.read']),
      useProjectMembers,
      useProjectRoles,
      useRoleBindings,
      useAuth: () => ({ user: ref({ id: 'me' }) }),
    },
  })
  await settle()
  return { app, get, toast }
}

beforeEach(() => {
  const host = globalThis as Record<string, unknown>
  host.useApi = undefined
  host.useAsyncData = undefined
})

afterEach(() => {
  const host = globalThis as Record<string, unknown>
  delete host.useApi
  delete host.useAsyncData
})

/**
 * Vue's `v-model` directive compares a native element's root node against `Document` and
 * `ShadowRoot`, which the node test environment does not define. The memory page is the one mount
 * here whose `v-model` controls change value (AC-9 clears them), so the two constructors stand in
 * for the DOM: a fake node's `getRootNode()` is `undefined`, which is neither.
 */
function defineDomConstructors(): void {
  const host = globalThis as Record<string, unknown>
  host.Document = class Document {}
  host.ShadowRoot = class ShadowRoot {}
}

function clearDomConstructors(): void {
  const host = globalThis as Record<string, unknown>
  delete host.Document
  delete host.ShadowRoot
}

describe('US-005 AC-4..AC-6: a refused membership read and an agent catalog are not empty lists', () => {
  test('AC-4: a refused member read says so and claims neither a count nor "No members yet"', async () => {
    const m = await mountPanel({ refuseMembers: true, refuseRoles: true })
    try {
      const text = m.app.text()
      expect(text).toContain('Membership could not be loaded')
      expect(text).not.toContain('No members yet')
      expect(allById(m.app, 'members-count')).toHaveLength(0)
      expect(m.app.textOf(byId(m.app, 'members-retry'))).toBe('Retry')
    } finally {
      m.app.unmount()
    }
  })

  test('AC-5: an empty agent catalog says no agents exist rather than that all are members', async () => {
    const m = await mountPanel({ agents: [] })
    try {
      const text = m.app.text()
      expect(text).toContain('No agents exist yet')
      expect(text).not.toContain('Every agent is already a member of this project.')
    } finally {
      m.app.unmount()
    }
  })

  test('AC-6: an agent catalog whose agents are all members keeps the all-assigned copy', async () => {
    const m = await mountPanel({ rows: [userRow(), agentRow()], agents: [{ id: 'a1', slug: 'listed-bot', name: 'Listed Bot' }] })
    try {
      const text = m.app.text()
      expect(text).toContain('Every agent is already a member of this project.')
      expect(text).not.toContain('No agents exist yet')
    } finally {
      m.app.unmount()
    }
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// AC-7 — the model-access Profiles tab
// ─────────────────────────────────────────────────────────────────────────────

const EMPTY_BOARD: CredentialBoard = {
  generatedAt: '2026-10-07T00:00:00.000Z',
  warnDays: 7,
  kodaKeys: [],
  runners: [],
  providers: [],
  profiles: [],
}

function mountModelAccess(get: jest.Mock, query: Record<string, unknown> = {}) {
  const replace = jest.fn(async () => undefined)
  const app = mountSfc(webFile('pages', 'admin', 'fleet', 'model-access.vue'), {
    components: {
      ...uiStubs,
      FleetCredentialsStoredKeys: inert('stored-keys'),
      Tabs: {
        inheritAttrs: false,
        props: ['modelValue'],
        setup(props: { modelValue?: string }, { slots, attrs }: { slots: Record<string, (() => unknown) | undefined>; attrs: Record<string, unknown> }) {
          return () => h('x-tabs', { ...attrs, 'data-model-value': props.modelValue }, [slots.default?.()])
        },
      },
    },
    alias: { '~/composables/useApi': apiModule },
    globals: {
      ref, computed, shallowRef, onMounted: Vue.onMounted,
      useI18n: () => enI18n(),
      useAppToast: () => toastRecorder(),
      useConfirm: () => ({ confirm: async () => true }),
      useGlobalPermissions: () => ({ permissions: ref({ has: () => true }) }),
      useApi: () => ({ $api: { get } }),
      useRoute: () => ({ query }),
      useRouter: () => ({ replace }),
      definePageMeta: () => undefined,
    },
  })
  return { app, replace }
}

/** The Profiles tab's own content, so an assertion cannot be satisfied by the Access tab. */
const profilesTab = (app: Mounted) =>
  app.find('[data-stub="tabs-content"]').find((node) => node.props.value === 'profiles')

const emptyMessages = (app: Mounted, scope?: ReturnType<typeof profilesTab>): string[] =>
  app.find('[data-stub="empty-state"]', scope).map((node) => String(node.props.message))

describe('US-005 AC-7: the Profiles tab explains an empty inventory and keeps the error state', () => {
  test('AC-7: a successful empty inventory shows the profiles empty copy', async () => {
    const m = mountModelAccess(jest.fn(async () => EMPTY_BOARD), { tab: 'profiles' })
    try {
      await settle()
      const tab = profilesTab(m.app)
      expect(tab).toBeDefined()
      expect(emptyMessages(m.app, tab)).toEqual(['No profiles yet: enroll a runner or add a provider key'])
    } finally {
      m.app.unmount()
    }
  })

  test('AC-7: a failed load keeps the error state and never claims there are no profiles', async () => {
    const m = mountModelAccess(jest.fn(async () => { throw new Error('network') }), { tab: 'profiles' })
    try {
      await settle()
      expect(m.app.find('[data-stub="error-state"]').length).toBeGreaterThan(0)
      expect(emptyMessages(m.app)).toEqual([])
    } finally {
      m.app.unmount()
    }
  })

  test('AC-7: a failed refresh over an empty board shows the error state, not the empty copy', async () => {
    const get = jest.fn(async () => EMPTY_BOARD)
    const m = mountModelAccess(get, { tab: 'profiles' })
    try {
      await settle()
      expect(emptyMessages(m.app, profilesTab(m.app))).toEqual(['No profiles yet: enroll a runner or add a provider key'])

      get.mockImplementation(async () => { throw new Error('offline') })
      call(byId(m.app, 'fleet-credentials-refresh'), 'onClick')
      await settle()

      const tab = profilesTab(m.app)
      expect(emptyMessages(m.app, tab)).toEqual([])
      expect(m.app.find('[data-stub="error-state"]', tab)).toHaveLength(1)
    } finally {
      m.app.unmount()
    }
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// AC-8 .. AC-10 — the memory page
// ─────────────────────────────────────────────────────────────────────────────

interface MemoryOptions {
  textFilter?: string
  kindFilter?: string
  items?: unknown[]
  /** Uses the real 300 ms debounce, so a clear that also schedules it is observable. */
  realDebounce?: boolean
}

function mountMemory(options: MemoryOptions = {}) {
  const applyFilters = jest.fn(async () => undefined)
  const memory = {
    items: ref(options.items ?? []),
    isLoading: ref(false),
    error: ref<unknown>(null),
    hasMore: ref(false),
    kindFilter: ref(options.kindFilter ?? ''),
    statusFilter: ref(''),
    textFilter: ref(options.textFilter ?? ''),
    showStatusMirrors: ref(false),
    loadMemory: jest.fn(async () => undefined),
    applyFilters,
    loadMore: jest.fn(async () => undefined),
  }
  const app = mountSfc(webFile('pages', '[project]', 'memory.vue'), {
    globals: {
      useRoute: () => ({ params: { project: 'acme' } }),
      useI18n: () => enI18n(),
      useAppToast: () => ({ error: jest.fn(), success: jest.fn() }),
      useProjectPermissions: () => projectPermissionsStub([]),
      useProjectAgentNames: () => ({ nameOf: () => null, load: jest.fn(async () => undefined) }),
    },
    alias: {
      '~/composables/useMemory': {
        useMemory: () => memory,
        watchDebouncedMemorySearch: options.realDebounce === true
          ? memoryModule.watchDebouncedMemorySearch
          : () => () => undefined,
      },
      '~/composables/useProjectRef': { useProjectRef: () => ({ load: async () => null }) },
      '~/composables/useApi': { extractApiError: (error: unknown) => String(error) },
    },
    components: { ...uiStubs, MemoryRetireDialog: inert('memory-retire-dialog') },
  })
  return { app, memory, applyFilters }
}

describe('US-005 AC-8..AC-10: a filtered zero result is not an empty project', () => {
  test('AC-8: an active text filter with an empty answer shows the filtered copy and clear action', () => {
    const m = mountMemory({ textFilter: 'restoreSession' })
    try {
      const text = m.app.text()
      expect(text).toContain('Nothing matches these filters')
      expect(text).not.toContain('No memory items yet.')
      expect(m.app.textOf(byId(m.app, 'memory-clear-filters'))).toBe('Clear filters')
    } finally {
      m.app.unmount()
    }
  })

  test('AC-9: Clear filters resets the text filter and reloads', async () => {
    defineDomConstructors()
    const m = mountMemory({ textFilter: 'restoreSession', kindFilter: 'FACT' })
    try {
      expect(m.applyFilters).not.toHaveBeenCalled()
      call(byId(m.app, 'memory-clear-filters'), 'onClick')
      await nextTick()

      expect(m.memory.textFilter.value).toBe('')
      expect(m.memory.kindFilter.value).toBe('')
      expect(m.applyFilters).toHaveBeenCalledTimes(1)
    } finally {
      m.app.unmount()
      clearDomConstructors()
    }
  })

  test('M1: clearing a non-empty text filter reads once, not twice, with the real debounce', async () => {
    defineDomConstructors()
    const m = mountMemory({ textFilter: 'restoreSession', kindFilter: 'FACT', realDebounce: true })
    try {
      call(byId(m.app, 'memory-clear-filters'), 'onClick')
      await nextTick()
      expect(m.applyFilters).toHaveBeenCalledTimes(1)

      // Wait past the debounce the emptied text field would have scheduled.
      await new Promise((resolve) => { setTimeout(resolve, 450) })
      await nextTick()
      expect(m.memory.textFilter.value).toBe('')
      expect(m.applyFilters).toHaveBeenCalledTimes(1)
    } finally {
      m.app.unmount()
      clearDomConstructors()
    }
  })

  test('AC-10: with no filters an empty answer keeps the empty-project copy', () => {
    const m = mountMemory()
    try {
      const text = m.app.text()
      expect(text).toContain('No memory items yet.')
      expect(text).not.toContain('Nothing matches these filters')
    } finally {
      m.app.unmount()
    }
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// AC-11 .. AC-12 — run history after a failed background refresh
// ─────────────────────────────────────────────────────────────────────────────

function mountRunHistory(load: jest.Mock, hasNext = false) {
  const jobs = ref<FleetJobDto[]>([jobFixture({ id: 'j1', feature: 'login' })])
  const focusById = jest.fn(() => false)
  let live: Record<string, (() => void) | undefined> | null = null
  const noop = async (): Promise<void> => undefined
  const app = mountSfc(webFile('pages', '[project]', 'fleet', 'index.vue'), {
    globals: {
      useRoute: () => ({ params: { project: 'demo' } }),
      useI18n: () => enI18n(),
      useAppToast: () => toastRecorder(),
      useFleetJobs: () => ({ jobs, total: ref(jobs.value.length), hasNext: ref(hasNext), load }),
      useFleetDispatchOptions: () => ({
        repos: ref([]), runners: ref([]), repoName: () => 'repo', runnerName: () => null, load: noop,
      }),
      useProjectMemberNames: () => ({ members: ref([]), nameOf: () => null, load: noop }),
      useProjectPermissions: () => projectPermissionsStub([]),
      useProjectEvents: (_slug: string, handlers: Record<string, (() => void) | undefined>) => { live = handlers },
    },
    alias: { '~/lib/focus-target': { focusById } },
    components: {
      ...uiStubs,
      // The page holds it by `ref` and refreshes it beside the list.
      FleetBudgetBanner: defineComponent({
        name: 'StubBudgetBanner',
        setup(_props, { expose }) {
          expose({ refresh: async (): Promise<void> => undefined })
          return () => h('x-budget-banner', { 'data-stub': 'fleet-budget-banner' })
        },
      }),
    },
  })
  return { app, focusById, live: () => live }
}

describe('US-005 AC-11..AC-12: run history keeps its rows and names how stale they are', () => {
  test('AC-11: a failed background refresh keeps the rows and offers a stale notice with Retry', async () => {
    const load = jest.fn()
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(true)
    const m = mountRunHistory(load)
    try {
      await settle()
      expect(allById(m.app, 'fleet-job-row-j1')).toHaveLength(1)

      jest.useFakeTimers()
      m.live()?.onFleetJob?.()
      jest.advanceTimersByTime(300)
      jest.useRealTimers()
      await settle()

      expect(load).toHaveBeenCalledTimes(2)
      expect(allById(m.app, 'fleet-job-row-j1')).toHaveLength(1)
      const stale = byId(m.app, 'fleet-jobs-stale')
      expect(m.app.textOf(stale)).toContain('Last updated')
      expect(m.app.textOf(byId(m.app, 'fleet-jobs-stale-retry'))).toBe('Retry')
      expect(m.app.find('[data-stub="error-state"]')).toHaveLength(0)
    } finally {
      m.app.unmount()
    }
  })

  test('AC-12: a successful retry removes the notice and moves no focus', async () => {
    const load = jest.fn()
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(true)
    // `hasNext` gives the mount a paging control, which is the positive control at the end: paging
    // does focus the results heading, so an empty spy means something.
    const m = mountRunHistory(load, true)
    try {
      await settle()
      jest.useFakeTimers()
      m.live()?.onFleetJob?.()
      jest.advanceTimersByTime(300)
      jest.useRealTimers()
      await settle()
      expect(allById(m.app, 'fleet-jobs-stale')).toHaveLength(1)

      call(byId(m.app, 'fleet-jobs-stale-retry'), 'onClick')
      await settle()

      expect(load).toHaveBeenCalledTimes(3)
      expect(allById(m.app, 'fleet-jobs-stale')).toHaveLength(0)
      expect(allById(m.app, 'fleet-job-row-j1')).toHaveLength(1)
      expect(m.focusById).not.toHaveBeenCalled()

      const next = m.app.find('[data-stub="button"]').find((node) => m.app.textOf(node).trim() === 'Next')
      expect(next).toBeDefined()
      call(next as NonNullable<typeof next>, 'onClick')
      await settle()
      expect(m.focusById).toHaveBeenCalledWith('fleet-jobs-results-heading')
    } finally {
      m.app.unmount()
    }
  })
})
