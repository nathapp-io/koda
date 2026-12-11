import { afterEach, describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { ref, computed, watch, nextTick } from 'vue'
import { mountSfc, webFile, loadSfc } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { uiStubs, i18nStub, toastRecorder } from '../helpers/fleet-harness'
import * as apiModule from '../../composables/useApi'
import { useThreads } from '~/composables/useThreads'
import { projectPermissionsStub } from '../helpers/permission-nav'
import type { ThreadDto } from '~/lib/thread-types'

const g = globalThis as Record<string, unknown>

const pageFile = webFile('pages', '[project]', 'threads', 'index.vue')

const listItem = (overrides: Record<string, unknown> = {}): ThreadDto => ({
  id: 'th1',
  repoId: 'r1',
  baseRef: 'main',
  feature: 'f1',
  title: 'Auth spec',
  createdById: 'u1',
  runnerId: 'rn1',
  backend: { kind: 'native', model: 'gpt-5' },
  status: 'ACTIVE',
  archivedAt: null,
  skills: [],
  maxCostUsd: '5',
  costUsd: '0',
  tokens: null,
  specPath: '.nax/features/f1/prd.json',
  pendingQuestion: null,
  session: null,
  lastActivityAt: '2026-10-14T00:00:00.000Z',
  createdAt: '2026-10-14T00:00:00.000Z',
  activeJob: null,
  ...overrides,
})

/**
 * Permissions P1 US-007: the New-thread link follows the project `thread.create` key (still plus the
 * project's threads feature flag), so the mounts vary the key set instead of a role name.
 */
const CAN_CREATE: readonly string[] = ['thread.create']
const NO_KEYS: readonly string[] = []

/**
 * The page under test is `pages/[project]/threads/index.vue` (US-004). It auto-imports useThreads,
 * useProjectPermissions (US-007) and useProjectMemberNames; the test overrides those through
 * mount-sfc globals, exactly as mount-sfc's NUXT_AUTO_IMPORTS addition is meant to allow. The real
 * ThreadListTable is registered as a component so the row is produced by the component's own
 * template, not by a stub.
 */
function mountPage(over: {
  projectPermissions?: readonly string[]
  threadsEnabled?: boolean
  threads?: ThreadDto[]
  load?: jest.Mock
  /** When given, the page gets the REAL useThreads over this `$api`, so a race is decided for real. */
  api?: { get: jest.Mock }
  /** When given, the members read is settled by the test instead of answering at once. */
  membersLoad?: jest.Mock
  /** The route query the page opens with (R3-23: `?status=CLOSED` opens the Closed tab). */
  query?: Record<string, string>
} = {}) {
  // `useThreads` resolves true once its read applied (koda#294); the default stub reports that.
  const load: jest.Mock<() => Promise<boolean>> = over.load ?? jest.fn<() => Promise<boolean>>(async () => true)
  const replace = jest.fn(async (_to: unknown) => undefined)
  const stubList = {
    threads: ref(over.threads ?? [listItem()]),
    threadsEnabled: ref(over.threadsEnabled ?? true),
    status: ref<'ACTIVE' | 'CLOSED' | 'ARCHIVED'>('ACTIVE'),
    current: ref(1),
    hasNext: ref(false),
    loadingMore: ref(false),
    loadMore: jest.fn(async () => undefined),
    load,
  }
  const get = over.api?.get ?? jest.fn(async () => ({}))
  // The real useThreads reads its `$api` through the Nuxt auto-import, which resolves on
  // globalThis when the composable is imported directly by the test instead of by mount-sfc.
  if (over.api) g.useApi = () => ({ $api: { get } })
  const app = mountSfc(pageFile, {
    components: {
      ...uiStubs,
      FleetThreadsThreadListTable: loadSfc(webFile('components', 'fleet', 'threads', 'ThreadListTable.vue'), { useI18n: () => i18nStub() }),
    },
    alias: { '~/composables/useApi': apiModule },
    globals: {
      ref, computed, watch, nextTick,
      onMounted: Vue.onMounted,
      definePageMeta: () => undefined,
      useI18n: () => i18nStub(),
      useAppToast: () => toastRecorder(),
      useApi: () => ({ $api: { get } }),
      useRoute: () => ({ params: { project: 'web' }, query: over.query ?? {} }),
      useRouter: () => ({ replace }),
      useAuth: () => ({ user: ref({ id: 'me', email: 'a@k.t', role: 'MEMBER' }) }),
      useProjectPermissions: () => projectPermissionsStub(over.projectPermissions ?? NO_KEYS),
      useProjectMemberNames: () => ({ load: over.membersLoad ?? jest.fn(async () => undefined), nameOf: () => 'Dana' }),
      useThreads: over.api ? useThreads : () => stubList,
    },
  })
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 6; i += 1) {
      await new Promise((resolve) => { setImmediate(resolve) })
      await Vue.nextTick()
    }
  }
  return { app, load, replace, settle }
}

/** The first node whose `to` or `href` is the given path. */
function linkTo(app: Mounted, to: string): FakeNode | undefined {
  const found: FakeNode[] = []
  const walk = (node: FakeNode): void => {
    if (node.props.to === to || node.props.href === to) found.push(node)
    node.children.forEach(walk)
  }
  walk(app.root)
  return found[0]
}

/** Clicks the first node whose rendered text includes `label` (the Active|Archived switch). */
function clickByLabel(app: Mounted, label: string): void {
  const found: FakeNode[] = []
  const walk = (node: FakeNode): void => {
    if (typeof node.props.onClick === 'function' && app.textOf(node).includes(label)) found.push(node)
    node.children.forEach(walk)
  }
  walk(app.root)
  expect(found.length).toBeGreaterThan(0)
  ;(found[0].props.onClick as () => void)()
}

/** The `aria-pressed` of the first button whose text includes `label` (the Active|Archived switch). */
function pressed(app: Mounted, label: string): unknown {
  const found = app.find('button').find(node => app.textOf(node).includes(label))
  expect(found).toBeDefined()
  return found?.props['aria-pressed']
}

afterEach(() => {
  jest.useRealTimers()
  delete g.useApi
})

/**
 * R3-23 (US-010): the list's status switch has three tabs, not two. Active means "not archived", which
 * included threads whose runner session had already closed; Closed is the tab those belong to. The
 * labels are asserted through the key-echo i18n stub, so a wrong key shows up as a wrong label.
 */
const TAB_LABELS = ['fleet.threads.list.active', 'fleet.threads.list.closed', 'fleet.threads.list.archived'] as const

describe('US-010 AC-1..AC-3, AC-5: the project threads page status tabs', () => {
  /** The status group's three native buttons, in render order (`<Button>` stubs are a different tag). */
  const tabLabels = (app: Mounted): string[] => app.find('button').map(node => app.textOf(node))

  test('AC-1: the status group renders the Active, Closed and Archived labels in that order', async () => {
    const m = mountPage({ projectPermissions: CAN_CREATE })
    await m.settle()

    expect(tabLabels(m.app)).toEqual([...TAB_LABELS])
    m.app.unmount()
  })

  test('AC-2: clicking the Closed tab loads the thread list with the status CLOSED', async () => {
    const m = mountPage({ projectPermissions: CAN_CREATE })
    await m.settle()
    // The mount's own Active read must not stand in for the click's read.
    m.load.mockClear()

    clickByLabel(m.app, 'fleet.threads.list.closed')
    await m.settle()

    expect(m.load.mock.calls).toEqual([['CLOSED']])
    m.app.unmount()
  })

  test('AC-3: clicking the Active tab loads the thread list with the status ACTIVE', async () => {
    const m = mountPage({ projectPermissions: CAN_CREATE })
    await m.settle()
    m.load.mockClear()

    // Closed first, so the Active read this asserts is the switch back, not the mount's own read.
    clickByLabel(m.app, 'fleet.threads.list.closed')
    await m.settle()
    clickByLabel(m.app, 'fleet.threads.list.active')
    await m.settle()

    expect(m.load.mock.calls).toEqual([['CLOSED'], ['ACTIVE']])
    m.app.unmount()
  })

  test('AC-5: opening the page with ?status=CLOSED loads the Closed tab first, and never Active', async () => {
    const m = mountPage({ projectPermissions: CAN_CREATE, query: { status: 'CLOSED' } })
    await m.settle()

    expect(m.load.mock.calls).toEqual([['CLOSED']])
    m.app.unmount()
  })

  test('AC-5 (edge): a query status that is not a tab still opens the Active list', async () => {
    const m = mountPage({ projectPermissions: CAN_CREATE, query: { status: 'NOPE' } })
    await m.settle()

    expect(m.load.mock.calls).toEqual([['ACTIVE']])
    m.app.unmount()
  })
})

describe('US-002 project thread list filters', () => {
  test('AC-7: search waits 300ms and then loads once with the trimmed query', async () => {
    jest.useFakeTimers()
    const m = mountPage()
    await Promise.resolve(); await Vue.nextTick()
    m.load.mockClear()
    const input = m.app.find('[data-testid="thread-list-search"]')[0]
    ;(input.props.onInput as (event: unknown) => void)({ target: { value: 'neg' } })
    await jest.advanceTimersByTimeAsync(299)
    expect(m.load).not.toHaveBeenCalled()
    await jest.advanceTimersByTimeAsync(1)
    expect(m.load).toHaveBeenCalledTimes(1)
    expect(m.load).toHaveBeenCalledWith('ACTIVE', { q: 'neg' })
    m.app.unmount()
    jest.useRealTimers()
  })

  test('AC-8/9: Mine toggles URL and route-seeded filters load and populate controls', async () => {
    const m = mountPage({ query: { q: 'neg', mine: '1' } })
    await m.settle()
    expect(m.load).toHaveBeenCalledWith('ACTIVE', { q: 'neg', mine: true })
    expect(m.app.find('[data-testid="thread-list-search"]')[0]?.props.value).toBe('neg')
    const mine = m.app.find('[data-testid="thread-list-mine"]')[0]
    expect(mine?.props['aria-pressed']).toBe(true)
    m.app.unmount()

    const toggled = mountPage()
    await toggled.settle()
    ;(toggled.app.find('[data-testid="thread-list-mine"]')[0]?.props.onClick as () => void)()
    await toggled.settle()
    expect(toggled.replace).toHaveBeenCalledWith({ query: { status: undefined, mine: '1' } })
    toggled.app.unmount()
  })

  test('AC-10/11: filtered empty results show clear action that removes filters', async () => {
    const m = mountPage({ query: { q: 'neg', mine: '1' }, threads: [] })
    await m.settle()
    expect(m.app.text()).toContain('fleet.threads.list.noMatch')
    const clear = m.app.find('[data-testid="thread-list-clear"]')[0]
    expect(clear).toBeDefined()
    ;(clear?.props.onClick as () => void)()
    await m.settle()
    expect(m.replace).toHaveBeenLastCalledWith({ query: { status: undefined } })
    expect(m.load).toHaveBeenLastCalledWith('ACTIVE')
    m.app.unmount()
  })

  test('AC-13: rejected search retains its URL query and displays the error state', async () => {
    jest.useFakeTimers()
    const load = jest.fn(async () => { throw new Error('network') })
    const m = mountPage({ load })
    await Promise.resolve(); await Vue.nextTick()
    const input = m.app.find('[data-testid="thread-list-search"]')[0]
    ;(input.props.onInput as (event: unknown) => void)({ target: { value: 'neg' } })
    await jest.advanceTimersByTimeAsync(300)
    await Promise.resolve(); await Vue.nextTick()
    expect(m.replace).toHaveBeenCalledWith({ query: { status: undefined, q: 'neg' } })
    expect(m.app.find('[data-stub="error-state"]')).toHaveLength(1)
    m.app.unmount()
    jest.useRealTimers()
  })

  test('AC-14: filtering does not repeat the initial members request', async () => {
    jest.useFakeTimers()
    const membersLoad = jest.fn(async () => undefined)
    const m = mountPage({ membersLoad })
    await Promise.resolve(); await Vue.nextTick()
    const input = m.app.find('[data-testid="thread-list-search"]')[0]
    ;(input.props.onInput as (event: unknown) => void)({ target: { value: 'neg' } })
    await jest.advanceTimersByTimeAsync(300)
    await Promise.resolve(); await Vue.nextTick()
    expect(membersLoad).toHaveBeenCalledTimes(1)
    m.app.unmount()
    jest.useRealTimers()
  })

  test('F2: navigating away cancels a pending search debounce', async () => {
    jest.useFakeTimers()
    const m = mountPage()
    await Promise.resolve(); await Vue.nextTick()
    m.load.mockClear(); m.replace.mockClear()
    const input = m.app.find('[data-testid="thread-list-search"]')[0]
    ;(input.props.onInput as (event: unknown) => void)({ target: { value: 'neg' } })
    m.app.unmount()
    await jest.advanceTimersByTimeAsync(300)
    expect(m.load).not.toHaveBeenCalled()
    expect(m.replace).not.toHaveBeenCalled()
    jest.useRealTimers()
  })

  test('AC-15: status tab retains active filter in load and URL', async () => {
    const m = mountPage({ query: { q: 'neg' } })
    await m.settle()
    m.load.mockClear()
    clickByLabel(m.app, 'fleet.threads.list.closed')
    await m.settle()
    expect(m.load).toHaveBeenCalledWith('CLOSED', { q: 'neg' })
    expect(m.replace).toHaveBeenCalledWith({ query: { status: 'CLOSED', q: 'neg' } })
    m.app.unmount()
  })
})

describe('US-004 AC11-AC15: the project threads list page', () => {
  test('AC11: thread.create with threadsEnabled true sees the New thread link to /web/threads/new', async () => {
    const m = mountPage({ projectPermissions: CAN_CREATE, threadsEnabled: true })
    await m.settle()

    expect(linkTo(m.app, '/web/threads/new')).toBeDefined()
    m.app.unmount()
  })

  test('AC12: threadsEnabled false hides the New thread link even with thread.create', async () => {
    const m = mountPage({ projectPermissions: CAN_CREATE, threadsEnabled: false })
    await m.settle()

    expect(linkTo(m.app, '/web/threads/new')).toBeUndefined()
    m.app.unmount()
  })

  test('AC13: threadsEnabled true does not show the New thread link without thread.create', async () => {
    const m = mountPage({ projectPermissions: NO_KEYS, threadsEnabled: true })
    await m.settle()

    expect(linkTo(m.app, '/web/threads/new')).toBeUndefined()
    m.app.unmount()
  })

  test('AC14: switching the page to Archived calls useThreads().load with the status ARCHIVED', async () => {
    const m = mountPage({ projectPermissions: CAN_CREATE })
    await m.settle()

    clickByLabel(m.app, 'fleet.threads.list.archived')
    await m.settle()

    expect(m.load).toHaveBeenCalledWith('ARCHIVED')
    m.app.unmount()
  })

  test.each(['ACTIVE', 'ARCHIVED'] as const)('AC-1/2/3: %s list loads page two from its mounted control, renders row 101 once, then hides control', async (status) => {
    const firstPage = Array.from({ length: 100 }, (_, i) => listItem({ id: `${status}-${i + 1}`, status }))
    const finalRow = listItem({ id: `${status}-101`, title: `${status}-101`, status })
    const get = jest.fn(async (_path: string, options?: { query?: Record<string, string> }) =>
      options?.query?.page === '2' ? { items: [finalRow], threadsEnabled: true } : { items: firstPage, threadsEnabled: true })
    const m = mountPage({ api: { get } })
    await m.settle()
    if (status === 'ARCHIVED') {
      clickByLabel(m.app, 'fleet.threads.list.archived')
      await m.settle()
    }
    const button = m.app.find('[data-testid="threads-load-more"]')[0]
    expect(button).toBeDefined()
    ;(button?.props.onClick as () => void)()
    await m.settle()
    expect(get).toHaveBeenLastCalledWith('/projects/web/threads', { query: { status, size: '100', page: '2' } })
    expect(m.app.textOf(m.app.root).split(`${status}-101`)).toHaveLength(2)
    expect(m.app.find('[data-testid="threads-load-more"]')).toHaveLength(0)
    m.app.unmount()
  })

  test('AC15: a stubbed useThreads holding [t] renders a ThreadListTable row linking to /web/threads/th1', async () => {
    const m = mountPage({ projectPermissions: CAN_CREATE, threads: [listItem()] })
    await m.settle()

    expect(linkTo(m.app, '/web/threads/th1')).toBeDefined()
    m.app.unmount()
  })
})

interface ThreadsResponse {
  items: ThreadDto[]
  threadsEnabled: boolean
}

interface QueuedRead {
  status: string
  query: Record<string, string>
  resolve: (value: ThreadsResponse) => void
  reject: (error: Error) => void
}

/** A `$api.get` that answers nothing until the test settles that read, in the order it chooses. */
function queuedApi(): { get: jest.Mock; reads: QueuedRead[] } {
  const reads: QueuedRead[] = []
  const get = jest.fn((_path: string, options?: { query?: Record<string, string> }) => {
    let resolve!: (value: ThreadsResponse) => void
    let reject!: (error: Error) => void
    const promise = new Promise<ThreadsResponse>((done, fail) => {
      resolve = done
      reject = fail
    })
    const query = options?.query ?? {}
    reads.push({ status: query.status ?? '', query, resolve, reject })
    return promise
  })
  return { get, reads }
}

/**
 * koda#294 (2aw-D13): Archived then Active, clicked quickly. The page mounts the REAL useThreads over
 * a `$api` the test settles by hand, so the test sees the whole chain — the composable's generation
 * guard decides which read applied, and the page's own token decides which read may touch the URL,
 * the error state and the spinner.
 */
describe('koda#294: out-of-order status reads on the project threads page', () => {
  const activeRows = [listItem({ id: 'th1' })]
  test('ignores a failed Load More from a previous tab', async () => {
    const api = queuedApi()
    const m = mountPage({ api })
    api.reads[0].resolve({ items: Array.from({ length: 100 }, (_, i) => listItem({ id: String(i) })), threadsEnabled: true })
    await m.settle()
    const more = m.app.find('[data-testid="threads-load-more"]')[0]
    ;(more.props.onClick as () => void)()
    clickByLabel(m.app, 'fleet.threads.list.archived')
    api.reads[2].resolve({ items: [], threadsEnabled: true })
    await m.settle()
    api.reads[1].reject(new Error('old page failed'))
    await m.settle()
    expect(m.app.textOf(m.app.root)).not.toContain('fleet.threads.list.loadMoreFailed')
    m.app.unmount()
  })

  const archivedRows = [listItem({ id: 'th-old', status: 'ARCHIVED' })]

  /** Mount, settle the initial ACTIVE read, then click Archived and Active without settling either. */
  async function startRace() {
    const api = queuedApi()
    const m = mountPage({ projectPermissions: CAN_CREATE, api: { get: api.get } })
    await m.settle()
    // The page's own first read: ACTIVE, from the empty query.
    expect(api.reads.map(read => read.status)).toEqual(['ACTIVE'])
    api.reads[0].resolve({ items: activeRows, threadsEnabled: true })
    await m.settle()

    clickByLabel(m.app, 'fleet.threads.list.archived')
    clickByLabel(m.app, 'fleet.threads.list.active')
    expect(api.reads.map(read => read.status)).toEqual(['ACTIVE', 'ARCHIVED', 'ACTIVE'])
    return { m, api, archived: api.reads[1], active: api.reads[2] }
  }

  test('AC-6: the Active read answering first leaves the Active toggle pressed', async () => {
    const { m, archived, active } = await startRace()

    active.resolve({ items: activeRows, threadsEnabled: true })
    await m.settle()
    archived.resolve({ items: archivedRows, threadsEnabled: true })
    await m.settle()

    expect(pressed(m.app, 'fleet.threads.list.active')).toBe(true)
    expect(pressed(m.app, 'fleet.threads.list.archived')).toBe(false)
    m.app.unmount()
  })

  test('AC-7: the URL query ends on Active (status absent), not on ARCHIVED', async () => {
    const { m, archived, active } = await startRace()

    active.resolve({ items: activeRows, threadsEnabled: true })
    await m.settle()
    archived.resolve({ items: archivedRows, threadsEnabled: true })
    await m.settle()

    const queries = m.replace.mock.calls.map(([to]) => (to as { query: Record<string, unknown> }).query)
    // The overtaken Archived read replaces nothing: only the applied Active read touched the URL.
    expect(queries).toHaveLength(1)
    expect(queries[0]?.status).toBeUndefined()
    m.app.unmount()
  })

  test('AC-8: a stale Archived read that fails after the Active read applied shows no error state', async () => {
    const { m, archived, active } = await startRace()

    active.resolve({ items: activeRows, threadsEnabled: true })
    await m.settle()
    archived.reject(new Error('network'))
    await m.settle()

    expect(m.app.find('[data-stub="error-state"]')).toHaveLength(0)
    expect(linkTo(m.app, '/web/threads/th1')).toBeDefined()
    expect(m.replace.mock.calls.map(([to]) => (to as { query: Record<string, unknown> }).query.status)).toEqual([undefined])
    m.app.unmount()
  })

  test('AC-9: a stale read that answers first does not clear the newer read\'s loading state', async () => {
    const { m, archived, active } = await startRace()

    // The older ARCHIVED read answers while the newer ACTIVE read is still in flight.
    archived.resolve({ items: archivedRows, threadsEnabled: true })
    await m.settle()

    expect(m.app.find('[data-stub="loading-state"]')).toHaveLength(1)
    // Nothing is drawn from the stale read either.
    expect(linkTo(m.app, '/web/threads/th-old')).toBeUndefined()

    // The newer read still owns the state: its own answer is what ends the spinner.
    active.resolve({ items: activeRows, threadsEnabled: true })
    await m.settle()

    expect(m.app.find('[data-stub="loading-state"]')).toHaveLength(0)
    expect(linkTo(m.app, '/web/threads/th1')).toBeDefined()
    m.app.unmount()
  })

  /**
   * The members read is a second request inside `loadPage`, and it answers on its own schedule. An
   * Archived load whose thread read applied *before* Active was clicked only releases from its
   * `Promise.all` when its members request answers — which can be after Active has run to
   * completion. That finished-but-overtaken load must not write the URL back to Archived.
   */
  test('AC-7 (regression): an overtaken load released late by its members read writes nothing', async () => {
    const members: Array<{ resolve: () => void }> = []
    const membersLoad = jest.fn(() => new Promise<void>((resolve) => { members.push({ resolve }) }))
    const api = queuedApi()
    const m = mountPage({ projectPermissions: CAN_CREATE, api: { get: api.get }, membersLoad })
    await m.settle()

    // The page's own first read, with its members read settled so the page is idle before the race.
    api.reads[0].resolve({ items: activeRows, threadsEnabled: true })
    await m.settle()
    members[0].resolve()
    await m.settle()

    const queries = (): Array<Record<string, unknown>> =>
      m.replace.mock.calls.map(([to]) => (to as { query: Record<string, unknown> }).query)
    // The first read only fills the list; only a toggle writes the URL.
    expect(queries()).toHaveLength(0)

    // Archived: its thread read applies at once, its members read stays pending.
    clickByLabel(m.app, 'fleet.threads.list.archived')
    api.reads[1].resolve({ items: archivedRows, threadsEnabled: true })
    await m.settle()
    expect(queries()).toHaveLength(0)

    // Active overtakes it and runs all the way to completion.
    clickByLabel(m.app, 'fleet.threads.list.active')
    api.reads[2].resolve({ items: activeRows, threadsEnabled: true })
    await m.settle()
    members[2].resolve()
    await m.settle()
    expect(queries()).toEqual([{ status: undefined }])

    // The late members answer releases the overtaken Archived load: it writes nothing at all.
    members[1].resolve()
    await m.settle()

    expect(queries()).toEqual([{ status: undefined }])
    expect(pressed(m.app, 'fleet.threads.list.active')).toBe(true)
    expect(linkTo(m.app, '/web/threads/th1')).toBeDefined()
    expect(linkTo(m.app, '/web/threads/th-old')).toBeUndefined()
    m.app.unmount()
  })
})

/**
 * B1 (branch review, US-002 AC-15): a search that has not fired yet must not undo a tab click.
 *
 * The status the page used to reload with was `threadsList.status`, which only moves once a read
 * applies. Typing and clicking Closed before the 300 ms debounce let the debounce start an ACTIVE read
 * while the Closed read was held; that newer generation discarded the Closed answer, so the tab and
 * the URL fell back to Active. The page now drops the pending search on a tab click and takes a filter
 * change's status from the requested tab rather than the applied one.
 */
describe('B1: a pending search debounce versus the status tabs (US-002 AC-15)', () => {
  const activeRows = [listItem({ id: 'th1' })]
  const closedRows = [listItem({ id: 'th-closed', status: 'CLOSED' })]

  /** Mount over a queued `$api`, settle the page's own ACTIVE read, and hand back the idle page. */
  async function mountIdle() {
    // `setImmediate` stays real: `settle()` drains the promise chain through it.
    jest.useFakeTimers({ doNotFake: ['setImmediate'] })
    const api = queuedApi()
    const m = mountPage({ projectPermissions: CAN_CREATE, api: { get: api.get } })
    await m.settle()
    api.reads[0].resolve({ items: activeRows, threadsEnabled: true })
    await m.settle()
    return { m, api }
  }

  test('B1: the tab click cancels the pending search, so the held tab read still lands', async () => {
    const { m, api } = await mountIdle()

    // Type, then click Closed before the 300 ms debounce: only the Closed read is in flight, and held.
    const input = m.app.find('[data-testid="thread-list-search"]')[0]
    ;(input.props.onInput as (event: unknown) => void)({ target: { value: 'neg' } })
    clickByLabel(m.app, 'fleet.threads.list.closed')
    await m.settle()
    // The typed filter travels with the tab it was set on.
    expect(api.reads.map(read => read.query)).toEqual([
      { status: 'ACTIVE', size: '100' },
      { status: 'CLOSED', size: '100', q: 'neg' },
    ])

    // The debounce is gone: nothing asks for the status the click is leaving.
    await jest.advanceTimersByTimeAsync(300)
    await m.settle()
    expect(api.reads.map(read => read.status)).toEqual(['ACTIVE', 'CLOSED'])

    // And the held answer is the newest read, so it is the one that lands — tab, rows and URL.
    api.reads[1].resolve({ items: closedRows, threadsEnabled: true })
    await m.settle()
    expect(pressed(m.app, 'fleet.threads.list.closed')).toBe(true)
    expect(pressed(m.app, 'fleet.threads.list.active')).toBe(false)
    expect(m.replace).toHaveBeenCalledWith({ query: { status: 'CLOSED', q: 'neg' } })
    expect(linkTo(m.app, '/web/threads/th-closed')).toBeDefined()
    m.app.unmount()
    jest.useRealTimers()
  })

  test('B1: a filter change during a held tab read keeps the clicked tab', async () => {
    const { m, api } = await mountIdle()

    clickByLabel(m.app, 'fleet.threads.list.closed')
    await m.settle()
    expect(api.reads.map(read => read.status)).toEqual(['ACTIVE', 'CLOSED'])

    // The Closed read is still held: Mine must reload Closed again, not the applied Active tab.
    ;(m.app.find('[data-testid="thread-list-mine"]')[0]?.props.onClick as () => void)()
    await m.settle()
    expect(api.reads.map(read => read.query)).toEqual([
      { status: 'ACTIVE', size: '100' },
      { status: 'CLOSED', size: '100' },
      { status: 'CLOSED', size: '100', mine: '1' },
    ])
    expect(m.replace).toHaveBeenCalledWith({ query: { status: 'CLOSED', mine: '1' } })

    // The newest read applies and the tab sticks; the read it overtook releases later and writes nothing.
    api.reads[2].resolve({ items: [listItem({ id: 'th-closed-mine', status: 'CLOSED' })], threadsEnabled: true })
    await m.settle()
    api.reads[1].resolve({ items: closedRows, threadsEnabled: true })
    await m.settle()

    expect(pressed(m.app, 'fleet.threads.list.closed')).toBe(true)
    expect(m.replace.mock.calls.map(([to]) => (to as { query: Record<string, unknown> }).query))
      .toEqual([{ status: 'CLOSED', mine: '1' }])
    expect(linkTo(m.app, '/web/threads/th-closed-mine')).toBeDefined()
    expect(linkTo(m.app, '/web/threads/th-closed')).toBeUndefined()
    m.app.unmount()
    jest.useRealTimers()
  })
})
