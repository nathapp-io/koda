/**
 * US-010: navigation state and repository labels.
 *
 * Run-history filters and page live in the URL (restored on reload and Back/forward), the search
 * source lives in the URL beside `q`, ticket creation keeps every loaded board page, and run rows
 * use the disambiguated repository label the choosers already use.
 */
import { describe, expect, jest, test } from '@jest/globals'
import { h, reactive, ref } from 'vue'
import { mountSfc, loadSourceModule, webFile } from '../helpers/mount-sfc'
import { enI18n, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import type { FleetJobDto } from '../../lib/fleet-types'
import type { FleetJobFilters } from '../../composables/useFleetJobs'
import { buildJobQuery } from '../../composables/useFleetJobs'
import { repoChoices } from '../../lib/fleet-repo-choices'
import { fleetJobsRouteQuery, parseFleetJobsRoute } from '../../lib/fleet-jobs-route'

const settle = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve) })
const noop = async (): Promise<void> => undefined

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

interface RunHistoryOptions {
  query?: Record<string, string>
  jobs?: FleetJobDto[]
  hasNext?: boolean
  repos?: unknown[]
  /** Replaces the stub `useFleetDispatchOptions` — used to mount the real one over a repo list. */
  dispatch?: (slug: string) => unknown
}

/**
 * Stubs for the page's shadcn Select family and FilterBar: attrs are forwarded, so a test can drive
 * `v-model` through the `onUpdate:modelValue` handler the stub carries.
 */
const selectStubs: Record<string, unknown> = Object.fromEntries(
  [['Select', 'select'], ['SelectTrigger', 'select-trigger'], ['SelectValue', 'select-value'], ['SelectContent', 'select-content'], ['SelectItem', 'select-item'], ['FilterBar', 'filter-bar']]
    .map(([name, tag]) => [name, {
      name: `Stub${tag}`,
      inheritAttrs: false,
      setup(_props: unknown, { slots, attrs }: { slots: Record<string, (() => unknown) | undefined>; attrs: Record<string, unknown> }) {
        return () => h('x-stub-stub', { ...attrs, 'data-stub': tag }, (slots.default?.() ?? []) as never)
      },
    }]),
)

/** Runs the real page against a reactive route, so a query write and a Back navigation are observable. */
function mountRunHistory(options: RunHistoryOptions = {}) {
  const route = reactive({ params: { project: 'demo' }, query: { ...(options.query ?? {}) } })
  const replace = jest.fn(async () => undefined)
  const jobs = ref(options.jobs ?? [jobFixture()])
  const hasNext = ref(options.hasNext === true)
  const loads: FleetJobFilters[] = []
  const load = jest.fn(async (filters: FleetJobFilters = {}) => {
    loads.push(filters)
    return true
  })
  const app = mountSfc(webFile('pages', '[project]', 'fleet', 'index.vue'), {
    globals: {
      useRoute: () => route,
      useRouter: () => ({ replace, push: jest.fn() }),
      useI18n: () => enI18n(),
      useAppToast: () => toastRecorder(),
      useFleetJobs: () => ({ jobs, total: ref(jobs.value.length), hasNext, load }),
      useFleetDispatchOptions: options.dispatch ?? (() => ({
        repos: ref(options.repos ?? []), runners: ref([]), repoName: (id: string) => id, runnerName: () => null, load: noop,
      })),
      useProjectMemberNames: () => ({ members: ref([]), nameOf: () => null, load: noop }),
      useProjectPermissions: () => ({ permissions: ref({ has: () => false }) }),
      useProjectEvents: noop,
      navigateTo: () => undefined,
    },
    components: { ...uiStubs, ...selectStubs, RepoConfigList: { template: '<div />' } },
  })
  return { app, route, replace, loads, load }
}

const clickChip = (app: ReturnType<typeof mountRunHistory>['app'], state: string): void => {
  const chip = app.one(`[data-testid="fleet-filter-chip-${state}"]`)
  if (!chip) throw new Error(`chip ${state} missing`)
  ;(chip.props.onClick as () => void)()
}

const buttonByText = (app: ReturnType<typeof mountRunHistory>['app'], label: string) =>
  app.find('[data-stub="button"]').find(button => app.textOf(button) === label)

describe('US-010 run history: the route query the list reads and writes', () => {
  test('reads only the states it offers and never fails on a hand-edited page', () => {
    // The two groups and every API state are readable.
    expect(parseFleetJobsRoute({ state: 'attention' })).toEqual({ state: 'attention', page: 1 })
    expect(parseFleetJobsRoute({ state: 'CRASHED', page: '3' })).toEqual({ state: 'CRASHED', page: 3 })
    // Unknown state, and pages that are not a positive number, fall back to the unfiltered first page.
    expect(parseFleetJobsRoute({ state: 'nope' })).toEqual({ state: undefined, page: 1 })
    // An unknown state drops the page it was paired with: that page belongs to a filter that is gone.
    expect(parseFleetJobsRoute({ state: 'nope', page: '2' })).toEqual({ state: undefined, page: 1 })
    // No state at all is not an invalid state: paging the unfiltered list keeps its page.
    expect(parseFleetJobsRoute({ page: '2' })).toEqual({ state: undefined, page: 2 })
    expect(parseFleetJobsRoute({ state: '', page: '2' })).toEqual({ state: undefined, page: 2 })
    expect(parseFleetJobsRoute({ state: 'FAILED', page: '0' })).toEqual({ state: 'FAILED', page: 1 })
    expect(parseFleetJobsRoute({ state: 'FAILED', page: 'abc' })).toEqual({ state: 'FAILED', page: 1 })
    expect(parseFleetJobsRoute({ state: ['FAILED', 'COMPLETED'], page: ['2'] })).toEqual({ state: 'FAILED', page: 2 })
    expect(parseFleetJobsRoute(undefined)).toEqual({ state: undefined, page: 1 })
  })

  test('writes only what it takes to restore the list, leaving the defaults out', () => {
    expect(fleetJobsRouteQuery({ state: undefined, page: 1 })).toEqual({})
    expect(fleetJobsRouteQuery({ state: 'FAILED', page: 1 })).toEqual({ state: 'FAILED' })
    expect(fleetJobsRouteQuery({ state: 'FAILED', page: 2 })).toEqual({ state: 'FAILED', page: '2' })
  })
})

describe('US-010 run history: filters and page live in the URL', () => {
  test('AC-1: choosing state Failed and page 2 writes state=FAILED and page=2 to the route query', async () => {
    const m = mountRunHistory({ hasNext: true })
    try {
      await settle()
      clickChip(m.app, 'FAILED')
      await settle()
      const next = buttonByText(m.app, 'Next')
      if (!next) throw new Error('Next button missing')
      ;(next.props.onClick as () => void)()
      await settle()

      const queries = m.replace.mock.calls.map(call => (call[0] as { query: Record<string, unknown> }).query)
      expect(queries).toContainEqual({ state: 'FAILED' })
      expect(queries[queries.length - 1]).toEqual({ state: 'FAILED', page: '2' })
    } finally {
      m.app.unmount()
    }
  })

  test('AC-2: mounting with state=FAILED&page=2 loads that filter and page, which is HTTP current=2', async () => {
    const m = mountRunHistory({ query: { state: 'FAILED', page: '2' } })
    try {
      await settle()
      expect(m.loads).toHaveLength(1)
      expect(m.loads[0]).toMatchObject({ state: 'FAILED', page: 2 })
      // The existing serializer turns page 2 into `current=2`; `current` is not a filter property.
      expect(buildJobQuery(m.loads[0])).toEqual({ state: 'FAILED', size: '20', current: '2' })
      expect('current' in m.loads[0]).toBe(false)
    } finally {
      m.app.unmount()
    }
  })

  test('AC-3: mounting with an unknown state requests the unfiltered first page', async () => {
    const m = mountRunHistory({ query: { state: 'BOGUS' } })
    try {
      await settle()
      expect(m.loads).toHaveLength(1)
      expect(m.loads[0]).toEqual({
        state: undefined, group: undefined, linked: undefined, repoId: undefined,
        runnerId: undefined, requestedById: undefined, page: 1,
      })
      expect(buildJobQuery(m.loads[0])).toEqual({ size: '20' })
      // The invalid value is dropped rather than carried: the All-runs chip is the one pressed.
      expect(m.app.one('[data-testid="fleet-filter-chip-__all__"]')?.props['aria-pressed']).toBe(true)
    } finally {
      m.app.unmount()
    }
  })

  test('AC-3: an unknown state paired with a later page still requests page 1, not page 2', async () => {
    const m = mountRunHistory({ query: { state: 'BOGUS', page: '2' } })
    try {
      await settle()
      expect(m.loads).toHaveLength(1)
      expect(m.loads[0]).toMatchObject({ state: undefined, page: 1 })
      expect(m.loads[0]).not.toMatchObject({ page: 2 })
      expect(buildJobQuery(m.loads[0])).toEqual({ size: '20' })
    } finally {
      m.app.unmount()
    }
  })

  /**
   * The finding's own journey (06-04): choose Failed, advance to page two, then move through the
   * history. Each restoration is one request for the URL's state and page, and no navigation back.
   */
  test('Back and Forward restore the filter and page the URL names, with one request each', async () => {
    const m = mountRunHistory({ hasNext: true })
    try {
      await settle()
      clickChip(m.app, 'FAILED')
      await settle()
      const next = buttonByText(m.app, 'Next')
      if (!next) throw new Error('Next button missing')
      ;(next.props.onClick as () => void)()
      await settle()
      const writesBeforeBack = m.replace.mock.calls.length

      // Back to the page-one view of the same filter.
      m.route.query = { state: 'FAILED' }
      await settle()
      expect(m.loads).toHaveLength(4)
      expect(m.loads[3]).toMatchObject({ state: 'FAILED', page: 1 })

      // Forward again to page two.
      m.route.query = { state: 'FAILED', page: '2' }
      await settle()
      expect(m.loads).toHaveLength(5)
      expect(m.loads[4]).toMatchObject({ state: 'FAILED', page: 2 })

      // A restored URL is adopted, never written back.
      expect(m.replace.mock.calls).toHaveLength(writesBeforeBack)
    } finally {
      m.app.unmount()
    }
  })

  /**
   * The other filters (repo, runner, requester, linked) stay in the page, as they were. Changing one
   * still starts at page 1 and reloads, even when the URL already names the state and the page.
   */
  test('a filter that lives outside the URL still reloads from page 1 beside a restored state', async () => {
    const m = mountRunHistory({ query: { state: 'FAILED', page: '2' } })
    try {
      await settle()
      expect(m.loads[0]).toMatchObject({ state: 'FAILED', page: 2 })

      const repoFilter = m.app.find('[data-stub="select"]')[0]
      if (!repoFilter) throw new Error('repo select missing')
      ;(repoFilter.props['onUpdate:modelValue'] as (value: string) => void)('r1')
      await settle()

      expect(m.loads).toHaveLength(2)
      expect(m.loads[1]).toMatchObject({ state: 'FAILED', repoId: 'r1', page: 1 })
      // The page reset is in the URL too, so a reload does not ask for page 2 again.
      const queries = m.replace.mock.calls.map(call => (call[0] as { query: Record<string, unknown> }).query)
      expect(queries[queries.length - 1]).toEqual({ state: 'FAILED' })
    } finally {
      m.app.unmount()
    }
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// The search page: the selected source lives in the URL (finding 25-01)
// ─────────────────────────────────────────────────────────────────────────────

interface SearchOptions {
  query?: Record<string, string>
  /** The permission keys the viewer has; a source it does not grant is unreadable. */
  grants?: string[]
}

const SEARCH_GRANTS: Record<string, string> = {
  documents: 'kb.search', repositories: 'fleet.knowledge.read', memory: 'memory.read',
  code: 'codeintel.read', tickets: 'ticket.read',
}

/** Mounts the real search page and the real useProjectSearch behind it, over a reactive route. */
function mountSearch(options: SearchOptions = {}) {
  const grants = options.grants ?? [SEARCH_GRANTS.tickets, SEARCH_GRANTS.documents]
  const route = reactive({ params: { project: 'pulse' }, path: '/pulse/search', query: { ...(options.query ?? {}) } })
  const replace = jest.fn(async () => undefined)
  const push = jest.fn(async () => undefined)
  const permissions = ref({ has: (key: string) => grants.includes(key) })
  const $api = {
    get: jest.fn(async (path: string) => (path.endsWith('/tickets')
      ? { records: [{ ref: 'PULSE-101', title: 'Restore session', status: 'CREATED' }], hasNext: false }
      : { records: [], hasNext: false })),
    post: jest.fn(async () => ({ results: [{ source: 'doc', sourceId: 'Runbook', content: 'restore steps' }] })),
  }
  const app = mountSfc(webFile('pages', '[project]', 'search.vue'), {
    globals: {
      useRoute: () => route,
      useRouter: () => ({ replace, push }),
      useApi: () => ({ $api }),
      useI18n: () => enI18n(),
      useProjectPermissions: () => ({ permissions, pending: ref(false), error: ref(null), refresh: jest.fn() }),
      navigateTo: () => undefined,
    },
    components: { ...uiStubs },
  })
  return { app, route, replace, push }
}

const searchGroupButton = (app: ReturnType<typeof mountSearch>['app'], label: string) =>
  app.find('[data-stub="button"]').find(button => app.textOf(button).startsWith(label))

describe('US-010 search: the selected source lives in the URL', () => {
  test('AC-4: choosing source Tickets writes source=tickets to the route query alongside q', async () => {
    const m = mountSearch({ query: { q: 'restoreSession' } })
    try {
      await settle()
      const tickets = searchGroupButton(m.app, 'Tickets')
      if (!tickets) throw new Error('Tickets source chip missing')
      ;(tickets.props.onClick as () => void)()
      await settle()

      const queries = m.replace.mock.calls.map(call => (call[0] as { query: Record<string, unknown> }).query)
      expect(queries).toContainEqual({ q: 'restoreSession', source: 'tickets' })
    } finally {
      m.app.unmount()
    }
  })

  test('AC-5: mounting with q=x&source=tickets shows only the Tickets group', async () => {
    const m = mountSearch({ query: { q: 'restoreSession', source: 'tickets' } })
    try {
      await settle()
      const text = m.app.text()
      expect(text).toContain('Restore session')
      expect(m.app.one('[data-testid="search-tickets"]')).toBeDefined()
      expect(m.app.one('[data-testid="search-documents"]')).toBeUndefined()
    } finally {
      m.app.unmount()
    }
  })

  test('AC-6: mounting with a source the viewer cannot read shows all available sources', async () => {
    const m = mountSearch({ query: { q: 'restoreSession', source: 'memory' } })
    try {
      await settle()
      expect(m.app.one('[data-testid="search-tickets"]')).toBeDefined()
      expect(m.app.one('[data-testid="search-documents"]')).toBeDefined()
      // The query is kept: the results are still the reader's search, not a reset page.
      expect(m.app.text()).toContain('restoreSession')
      // No source is narrowed, so the All chip is the pressed one.
      const all = searchGroupButton(m.app, 'All')
      expect(all?.props['aria-pressed']).toBe(true)
    } finally {
      m.app.unmount()
    }
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// The ticket board: creation keeps every loaded page (finding 03-03)
// ─────────────────────────────────────────────────────────────────────────────

interface BoardTicket {
  id: string
  ref: string
  title: string
}

const boardTicket = (id: string, title: string): BoardTicket => ({ id, ref: `PULSE-${id}`, title })
const ticketPage = (records: BoardTicket[], current: number, hasNext: boolean) => ({
  records, total: 4, current, size: 100, hasNext, hasPrev: current > 1,
})

/**
 * Mounts the real board page with the real useTicketBoardPages behind it: only the API and the
 * `useAsyncData` envelope are doubled, so the page's own refresh path is what the test drives.
 */
function mountBoard(pages: Record<number, ReturnType<typeof ticketPage>>) {
  const calls: Array<{ path: string; query: Record<string, unknown> }> = []
  const get = jest.fn(async (path: string, options?: { query?: Record<string, unknown> }) => {
    calls.push({ path, query: options?.query ?? {} })
    return pages[Number(options?.query?.current ?? 1)]
  })
  const refresh = jest.fn(async () => undefined)
  const firstPage = ref(pages[1])
  const app = mountSfc(webFile('pages', '[project]', 'index.vue'), {
    globals: {
      useRoute: () => ({ params: { project: 'pulse' } }),
      useRouter: () => ({ push: jest.fn() }),
      useI18n: () => enI18n(),
      useApi: () => ({ $api: { get } }),
      useAppToast: () => toastRecorder(),
      useAsyncData: (key: string) => (key.startsWith('tickets-')
        ? { data: firstPage, pending: ref(false), error: ref(null), refresh }
        : { data: ref(null), pending: ref(false), error: ref(null), refresh: jest.fn() }),
      useProjectEvents: () => undefined,
      navigateTo: () => undefined,
    },
    alias: {
      '~/composables/useVisiblePolling': { useVisiblePolling: () => ({ start: () => undefined, stop: () => undefined }) },
      '~/composables/useProjectRef': { useProjectRef: () => ({ id: ref(null), name: ref(null), load: noop, }) },
      '~/components/ProjectSetupChecklist.vue': { __esModule: true, default: { name: 'StubChecklist', setup: () => () => null } },
    },
    components: {
      ...uiStubs,
      // Renders the ticket titles it is handed: the page-two match has to still be on screen.
      TicketBoard: {
        name: 'StubTicketBoard',
        props: ['tickets', 'filtering'],
        setup(props: { tickets?: BoardTicket[] }, { attrs }) {
          return () => h('x-ticket-board', { ...attrs, 'data-stub': 'ticket-board' },
            (props.tickets ?? []).map(ticket => h('span', { key: ticket.id }, ticket.title)))
        },
      },
      CreateTicketDialog: {
        name: 'StubCreateTicketDialog',
        props: ['open', 'projectSlug'],
        setup(_props: unknown, { attrs }) {
          return () => h('x-create-ticket-dialog', { ...attrs, 'data-stub': 'create-ticket-dialog' })
        },
      },
    },
  })
  return { app, calls, refresh, firstPage }
}

describe('US-010 board: creating a ticket keeps the loaded pages', () => {
  test('AC-7: after creating a ticket with two pages loaded, both pages are refreshed and page two stays visible', async () => {
    const m = mountBoard({
      1: ticketPage([boardTicket('1', 'First page match'), boardTicket('3', 'Brand new ticket')], 1, true),
      2: ticketPage([boardTicket('2', 'Second page match')], 2, false),
    })
    try {
      await settle()
      // Load page two the way a reader does.
      const loadMore = buttonByText(m.app, 'Load more')
      if (!loadMore) throw new Error('Load more button missing')
      ;(loadMore.props.onClick as () => void)()
      await settle()
      expect(m.app.text()).toContain('Second page match')

      const beforeCreate = m.calls.length
      const dialog = m.app.one('[data-stub="create-ticket-dialog"]')
      if (!dialog) throw new Error('create dialog stub missing')
      ;(dialog.props.onCreated as () => void)()
      await settle()

      const asked = m.calls.slice(beforeCreate).map(call => call.query.current)
      expect(asked).toEqual([1, 2])
      // The silent reload replaces page 1 in place; the useAsyncData refresh would collapse to page 1.
      expect(m.refresh).not.toHaveBeenCalled()
      const text = m.app.text()
      expect(text).toContain('Second page match')
      expect(text).toContain('Brand new ticket')
    } finally {
      m.app.unmount()
    }
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// The run rows' repository label (finding 06-07)
// ─────────────────────────────────────────────────────────────────────────────

const repoFixture = (id: string, name: string, host: string) => ({
  id, projectId: 'p1', provider: 'github' as const, owner: 'demo', name, host, defaultBranch: 'main',
})

/**
 * Mounts the run history over the REAL `useFleetDispatchOptions`, so the row label is whatever the
 * composable derives from the repos it loads — the same source the repo choosers label from.
 */
function mountRunHistoryWithRepos(repos: ReturnType<typeof repoFixture>[], jobs: FleetJobDto[]) {
  const get = jest.fn(async (path: string) => ({
    records: path.endsWith('/repos') ? repos : [], total: repos.length, current: 1, size: 100, hasNext: false, hasPrev: false,
  }))
  const module = loadSourceModule(webFile('composables', 'useFleetDispatchOptions.ts'), {
    useApi: () => ({ $api: { get } }),
  }) as { useFleetDispatchOptions: (slug: string) => unknown }
  return mountRunHistory({ jobs, dispatch: (slug: string) => module.useFleetDispatchOptions(slug) })
}

describe('US-010 run rows: the repository label is disambiguated', () => {
  test('AC-8: two repos named demo/web on different hosts show the fleet-repo-choices labels', async () => {
    const repos = [repoFixture('r1', 'web', 'east.example'), repoFixture('r2', 'web', 'west.example')]
    const m = mountRunHistoryWithRepos(repos, [
      jobFixture({ id: 'j1', repoId: 'r1' }),
      jobFixture({ id: 'j2', repoId: 'r2' }),
    ])
    try {
      await settle()
      const labels = repoChoices(repos)
      const east = labels.find(choice => choice.value === 'r1')?.label ?? ''
      const west = labels.find(choice => choice.value === 'r2')?.label ?? ''
      expect(east).toBe('demo/web (east.example)')
      expect(west).toBe('demo/web (west.example)')

      const rowOne = m.app.one('[data-testid="fleet-job-row-j1"]')
      const rowTwo = m.app.one('[data-testid="fleet-job-row-j2"]')
      if (!rowOne || !rowTwo) throw new Error('run rows missing')
      expect(m.app.textOf(rowOne)).toContain(east)
      expect(m.app.textOf(rowTwo)).toContain(west)
      expect(m.app.textOf(rowTwo)).not.toContain(east)
    } finally {
      m.app.unmount()
    }
  })

  test('AC-9: a uniquely named repository shows its name without a host', async () => {
    const repos = [repoFixture('r1', 'web', 'east.example')]
    const m = mountRunHistoryWithRepos(repos, [jobFixture({ id: 'j1', repoId: 'r1' })])
    try {
      await settle()
      const row = m.app.one('[data-testid="fleet-job-row-j1"]')
      if (!row) throw new Error('run row missing')
      const text = m.app.textOf(row)
      expect(text).toContain('demo/web')
      expect(text).not.toContain('east.example')
    } finally {
      m.app.unmount()
    }
  })
})
