import { afterEach, describe, expect, jest, test } from '@jest/globals'
import * as Vue from 'vue'
import { ref, watch, nextTick, computed } from 'vue'
import { mountSfc, loadSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { uiStubs, i18nStub } from '../helpers/fleet-harness'
import * as apiModule from '../../composables/useApi'
import { useUnifiedThreads } from '~/composables/useUnifiedThreads'
import type { ThreadDto } from '~/lib/thread-types'

/**
 * US-005 AC-1..AC-5: pages/threads/index.vue — the signed-in user's own thread list.
 *
 * The page auto-imports the real `useUnifiedThreads` (US-004), which reads the top-level
 * `/threads/history` through `useApi()`. The test wires that real composable in and stubs `$api`, so the
 * assertion is on the request the page actually sends, not on a composable double.
 */
const pageFile = webFile('pages', 'threads', 'index.vue')

/** A WORKSPACE thread as `GET /threads` returns it: personal, project-less, with a home project. */
const workspaceItem = (overrides: Record<string, unknown> = {}): ThreadDto => ({
  id: 'th1',
  kind: 'WORKSPACE',
  repoId: null,
  baseRef: null,
  feature: null,
  homeProject: { slug: 'web', name: 'Sandbox' },
  title: 'Plan the rollout',
  createdById: 'u1',
  runnerId: null,
  backend: { kind: 'native', model: 'gpt-5' },
  status: 'ACTIVE',
  archivedAt: null,
  skills: [],
  maxCostUsd: '5',
  costUsd: '0',
  tokens: null,
  specPath: null,
  pendingQuestion: null,
  session: null,
  lastActivityAt: '2026-10-14T00:00:00.000Z',
  createdAt: '2026-10-14T00:00:00.000Z',
  activeJob: null,
  writtenPaths: [],
  publishedSha: null,
  specPublished: false,
  lastWrite: null,
  ...overrides,
})

const g = globalThis as Record<string, unknown>

interface GetCall {
  path: string
  query: Record<string, string> | undefined
}

/**
 * Mounts the real page with the real useUnifiedThreads over a stubbed `$api`. `useApi` must be
 * reachable both as a mount-sfc global (the page's own `useApi`?) and as a global for the directly
 * imported composable, whose `useApi()` reference is a Nuxt auto-import — hence `g.useApi`.
 */
function mountPage(over: { items?: ThreadDto[]; moreItems?: ThreadDto[]; threadsEnabled?: boolean; archived?: Promise<{ items: ThreadDto[], threadsEnabled: boolean }>; query?: Record<string, string> } = {}) {
  const calls: GetCall[] = []
  const replace = jest.fn(async (_to: unknown) => undefined)
  const get = jest.fn(async (path: string, options?: { query?: Record<string, string> }) => {
    calls.push({ path, query: options?.query })
    if (over.archived && options?.query?.status === 'ARCHIVED') return over.archived
    if (options?.query?.page === '2') return { hasNext: false, items: over.moreItems ?? [], threadsEnabled: over.threadsEnabled ?? true }
    return { hasNext: Boolean(over.moreItems?.length), items: over.items ?? [workspaceItem()], threadsEnabled: over.threadsEnabled ?? true }
  })
  g.useApi = () => ({ $api: { get } })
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
      useApi: () => ({ $api: { get } }),
      useRoute: () => ({ params: {}, query: over.query ?? {} }),
      useRouter: () => ({ replace }),
      useAuth: () => ({ user: ref({ id: 'u1', name: 'Dana', email: 'dana@k.t' }) }),
      useUnifiedThreads,
    },
  })
  const settle = async (): Promise<void> => {
    for (let i = 0; i < 6; i += 1) {
      await new Promise((resolve) => { setImmediate(resolve) })
      await Vue.nextTick()
    }
  }
  return { app, get, calls, replace, settle }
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

afterEach(() => {
  delete g.useApi
})

describe('US-005 AC-1..AC-5: pages/threads/index.vue', () => {
  test('AC-1: mounting the page reads GET /threads/history with status ACTIVE', async () => {
    const m = mountPage()
    await m.settle()

    expect(m.get).toHaveBeenCalledWith('/threads/history', { query: { status: 'ACTIVE', scope: 'all', page: '1', size: '20' } })
    expect(m.calls[0]?.path).toBe('/threads/history')
    m.app.unmount()
  })

  test('restores the audience and search from the URL and routes project results correctly', async () => {
    const m = mountPage({
      query: { scope: 'projects', q: '  deploy  ', status: 'CLOSED' },
      items: [workspaceItem({ kind: 'PROJECT', projectSlug: 'store', projectName: 'Store ERP' })],
    })
    await m.settle()
    expect(m.calls[0]?.query).toEqual({ scope: 'projects', q: 'deploy', status: 'CLOSED', page: '1', size: '20' })
    expect(linkTo(m.app, '/store/threads/th1')).toBeDefined()
    clickByLabel(m.app, 'fleet.threads.start.personal')
    await m.settle()
    expect(m.calls[1]?.query).toMatchObject({ scope: 'personal', q: 'deploy', status: 'CLOSED' })
    expect(m.replace).toHaveBeenCalledWith({ query: { scope: 'personal', q: 'deploy', status: 'CLOSED' } })
    m.app.unmount()
  })

  test('search debounces to one read and clearing filters removes stale URL keys', async () => {
    const m = mountPage({ query: { scope: 'personal', q: 'old' } })
    await m.settle()
    const input = m.app.one('[data-testid="thread-list-search"]')?.props.onInput as (event: unknown) => void
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
    try {
      input({ target: { value: 'au' } })
      input({ target: { value: ' auth ' } })
      jest.advanceTimersByTime(249)
      expect(m.calls).toHaveLength(1)
      jest.advanceTimersByTime(1)
      await m.settle()
      expect(m.calls[1]?.query).toMatchObject({ scope: 'personal', q: 'auth' })
      input({ target: { value: '' } })
      clickByLabel(m.app, 'fleet.threads.start.all')
      jest.advanceTimersByTime(250)
      await m.settle()
      expect(m.calls).toHaveLength(3)
      expect(m.calls[2]?.query).toEqual({ scope: 'all', status: 'ACTIVE', page: '1', size: '20' })
      expect(m.replace).toHaveBeenLastCalledWith({ query: { scope: undefined, q: undefined, status: undefined } })
    } finally {
      jest.useRealTimers()
      m.app.unmount()
    }
  })

  test('AC-2: each listed thread renders a row link to /threads/<id>', async () => {
    const m = mountPage({ items: [workspaceItem({ id: 'th1' }), workspaceItem({ id: 'th2', title: 'Second' })] })
    await m.settle()

    expect(linkTo(m.app, '/threads/th1')).toBeDefined()
    expect(linkTo(m.app, '/threads/th2')).toBeDefined()
    m.app.unmount()
  })

  test('AC-3: a WORKSPACE row labels its personal audience and host separately', async () => {
    const m = mountPage({ items: [workspaceItem({ homeProject: { slug: 'web', name: 'Sandbox' } })] })
    await m.settle()

    expect(m.app.text()).toContain('fleet.threads.history.personal')
    expect(m.app.text()).toContain('fleet.threads.history.host')
    expect(m.app.text()).not.toContain('feat/')
    m.app.unmount()
  })

  test('AC-4: switching to archived reloads GET /threads/history with status ARCHIVED', async () => {
    const m = mountPage()
    await m.settle()

    clickByLabel(m.app, 'fleet.threads.list.archived')
    await m.settle()

    expect(m.calls.map(call => call.query?.status)).toEqual(['ACTIVE', 'ARCHIVED'])
    m.app.unmount()
  })

  /**
   * Out-of-order switches: Archived is clicked, then Active, and Active answers first. The stale
   * Archived read is discarded, so it must not rewrite the URL to status=ARCHIVED over the Active list.
   */
  test('AC-4 (edge): a discarded Archived read leaves the URL on the Active list', async () => {
    let resolveArchived!: (value: { items: ThreadDto[], threadsEnabled: boolean }) => void
    const archived = new Promise<{ items: ThreadDto[], threadsEnabled: boolean }>((done) => { resolveArchived = done })
    const m = mountPage({ archived })
    await m.settle()

    clickByLabel(m.app, 'fleet.threads.list.archived')
    clickByLabel(m.app, 'fleet.threads.list.active')
    await m.settle()
    resolveArchived({ items: [workspaceItem({ id: 'old', status: 'ARCHIVED' })], threadsEnabled: true })
    await m.settle()

    const statuses = m.replace.mock.calls.map(([to]) => (to as { query: Record<string, unknown> }).query.status)
    expect(statuses).toEqual([undefined])
    m.app.unmount()
  })

  /** The same race through the error path: a discarded read that fails must not replace the list. */
  test('AC-4 (edge): a discarded Archived read that fails leaves the Active list on screen', async () => {
    let rejectArchived!: (error: Error) => void
    const archived = new Promise<{ items: ThreadDto[], threadsEnabled: boolean }>((_done, fail) => { rejectArchived = fail })
    const m = mountPage({ archived })
    await m.settle()

    clickByLabel(m.app, 'fleet.threads.list.archived')
    clickByLabel(m.app, 'fleet.threads.list.active')
    await m.settle()
    rejectArchived(new Error('network'))
    await m.settle()

    expect(m.app.find('error-state')).toHaveLength(0)
    expect(m.app.find('loading-state')).toHaveLength(0)
    expect(linkTo(m.app, '/threads/th1')).toBeDefined()
    m.app.unmount()
  })

  test('R3-24: an empty history shows the empty hint', async () => {
    const m = mountPage({ items: [] })
    await m.settle()

    expect(m.app.text()).toContain('fleet.threads.workspace.emptyHint')
    m.app.unmount()
  })

  test('R3-24 (control): a list with rows shows no empty hint', async () => {
    const m = mountPage({ items: [workspaceItem()] })
    await m.settle()

    expect(m.app.text()).not.toContain('fleet.threads.workspace.emptyHint')
    m.app.unmount()
  })

  test('AC-5: threadsEnabled false renders no link to /threads/new', async () => {
    const m = mountPage({ threadsEnabled: false })
    await m.settle()

    expect(linkTo(m.app, '/threads/new')).toBeUndefined()
    m.app.unmount()
  })

  test('AC-5 (control): threadsEnabled true renders the link to /threads/new', async () => {
    const m = mountPage({ threadsEnabled: true })
    await m.settle()

    expect(linkTo(m.app, '/threads/new')).toBeDefined()
    m.app.unmount()
  })

  test('B2: a full first page offers Load more, which appends the next page', async () => {
    const firstPage = Array.from({ length: 20 }, (_, index) => workspaceItem({ id: `th${index}`, title: `Thread ${index}` }))
    const m = mountPage({ items: firstPage, moreItems: [workspaceItem({ id: 'older', title: 'Older thread' })] })
    await m.settle()

    // The API signals whether another page exists.
    expect(m.app.one('[data-testid="threads-load-more"]')).toBeDefined()

    clickByLabel(m.app, 'fleet.threads.list.loadMore')
    await m.settle()

    expect(m.calls.map(call => call.query)).toEqual([
      { status: 'ACTIVE', scope: 'all', page: '1', size: '20' },
      { status: 'ACTIVE', scope: 'all', page: '2', size: '20' },
    ])
    expect(linkTo(m.app, '/threads/older')).toBeDefined()
    // Page 2 came back short, so the control goes away.
    expect(m.app.one('[data-testid="threads-load-more"]')).toBeUndefined()
    m.app.unmount()
  })

  test('B2 (edge): a short first page shows no Load more control', async () => {
    const m = mountPage({ items: [workspaceItem()] })
    await m.settle()

    expect(m.app.one('[data-testid="threads-load-more"]')).toBeUndefined()
    expect(m.calls.map(call => call.query)).toEqual([{ status: 'ACTIVE', scope: 'all', page: '1', size: '20' }])
    m.app.unmount()
  })
})

/**
 * R3-23 (US-010 AC-4): the personal list gets the same three tabs as the project one. The page mounts
 * the REAL useUnifiedThreads over a stubbed `$api`, so the assertion is on the query that goes out.
 */
describe('US-010 AC-4: the workspace threads page Closed tab', () => {
  test('AC-4: selecting the Closed tab reads GET /threads/history with status CLOSED', async () => {
    const m = mountPage()
    await m.settle()
    expect(m.calls.map(call => call.query?.status)).toEqual(['ACTIVE'])

    clickByLabel(m.app, 'fleet.threads.list.closed')
    await m.settle()

    expect(m.calls.map(call => ({ path: call.path, query: call.query }))).toEqual([
      { path: '/threads/history', query: { status: 'ACTIVE', scope: 'all', page: '1', size: '20' } },
      { path: '/threads/history', query: { status: 'CLOSED', scope: 'all', page: '1', size: '20' } },
    ])
    m.app.unmount()
  })

  test('AC-4 (edge): opening the page with ?status=CLOSED reads the Closed list first', async () => {
    const m = mountPage({ query: { status: 'CLOSED' } })
    await m.settle()

    expect(m.calls.map(call => call.query?.status)).toEqual(['CLOSED'])
    m.app.unmount()
  })

  test('AC-4 (edge): the status group renders the three tab labels in order', async () => {
    const m = mountPage()
    await m.settle()

    expect(m.app.find('button').map(node => m.app.textOf(node)).filter(text => text.startsWith('fleet.threads.list.'))).toEqual([
      'fleet.threads.list.active',
      'fleet.threads.list.closed',
      'fleet.threads.list.archived',
    ])
    m.app.unmount()
  })
})
