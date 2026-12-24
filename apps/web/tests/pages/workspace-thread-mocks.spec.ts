import { afterEach, describe, expect, jest, test } from '@jest/globals'
import { nextTick, ref } from 'vue'
import { loadSfc, loadSourceModule, mountSfc, textOf, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { enI18n, toastRecorder, uiStubs } from '../helpers/fleet-harness'
import { mockDto, mockVersion } from '../helpers/mock-fixtures'
import * as apiModule from '~/composables/useApi'
import { ApiError } from '~/composables/useApi'
import { useProjectRunnerSummaries } from '~/composables/useProjectRunnerSummaries'
import { permissionSet } from '~/lib/permissions'
import type { EventSourceLike } from '~/lib/project-event-stream'
import type { MockDto } from '~/lib/mock-types'

/**
 * pages/threads/[id]/index.vue: a workspace thread's mocks, mounted with the real controller, `useThreadMocks`,
 * timeline, message row, card and list; only the API, the connection and the permission keys are fakes.
 */

const g = globalThis as Record<string, unknown>
const LIST = '/threads/th1/mocks'

class FakeSource implements EventSourceLike {
  readyState = 1
  onopen: ((ev: unknown) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null
  private listeners: Record<string, ((ev: { data: string }) => void)[]> = {}

  constructor(readonly url: string) {}

  addEventListener(type: string, listener: (ev: { data: string }) => void): void {
    this.listeners = { ...this.listeners, [type]: [...(this.listeners[type] ?? []), listener] }
  }

  emit(type: string, id: string): void {
    for (const listener of this.listeners[type] ?? []) listener({ data: JSON.stringify({ id, threadId: 'th1', at: 'now', type }) })
  }

  close(): void {}
}

const thread = {
  id: 'th1', kind: 'WORKSPACE', repoId: null, baseRef: null, feature: null,
  homeProject: { slug: 'acme', name: 'Sandbox' }, title: 'Sketch the inbox', createdById: 'u1', runnerId: 'rn1',
  backend: { kind: 'native', model: 'gpt-5' }, status: 'ACTIVE', archivedAt: null, skills: [], maxCostUsd: '5',
  costUsd: '0', tokens: null, specPath: null, pendingQuestion: null, pendingApprovals: [], session: null,
  lastActivityAt: '2026-12-23T00:00:00.000Z', createdAt: '2026-12-23T00:00:00.000Z', activeJob: null,
  sendRefusal: null, handoff: { plan: null, run: null },
}

const toolMessage = {
  id: 'msg1', seq: 1, jobId: null, turnId: 't1', role: 'assistant', authorUserId: null, clientMessageId: null,
  content: '', status: 'complete', errorReason: null, usage: null, costUsd: null, costSource: null,
  createdAt: '2026-12-23T00:00:00.000Z',
  toolSummary: [{ callId: 'call1', name: 'koda_publish_mock', input: '{}', preview: '', isError: false, decision: null }],
}

const published = (over: Partial<MockDto> = {}): MockDto => mockDto({
  threadId: 'th1', approvedVersion: 2, versions: [{ ...mockVersion(2), toolCallId: 'call1' }, mockVersion(1)], ...over,
})

const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) {
    await new Promise(resolve => setImmediate(resolve))
    await nextTick()
  }
}

let mounted: Mounted | null = null

interface Setup {
  keys?: string[]
  list?: () => Promise<MockDto[]>
}

async function mountPage(setup: Setup = {}) {
  const sources: FakeSource[] = []
  const keys = ref(setup.keys ?? ['mock.workspace.read'])
  const get = jest.fn(async (path: string, _options?: unknown): Promise<unknown> => {
    if (path === '/threads/th1') return thread
    if (path === '/threads/th1/messages') return { items: [toolMessage] }
    if (path === LIST) return setup.list ? setup.list() : [published()]
    if (path === '/projects/acme/fleet/runners') return { records: [], hasNext: false }
    return { keys: [] }
  })
  const toasts = toastRecorder()
  const api = { $api: { get, post: jest.fn(), patch: jest.fn() } }
  const auth = { refreshSession: async () => 'ok', user: ref({ id: 'u1' }) }
  g.EventSource = class {}
  g.useApi = () => api
  g.useAuth = () => auth

  const mux = {
    '~/composables/useLiveMux': {
      useLiveMux: () => ({
        createEventSource: (url: string) => {
          const source = new FakeSource(url)
          sources.push(source)
          return source
        },
      }),
    },
  }
  const stubGlobals = { useApi: g.useApi, useAuth: g.useAuth }
  const { useWorkspaceThread } = loadSourceModule(webFile('composables', 'useWorkspaceThread.ts'), stubGlobals, mux)
  const { useThreadMocks } = loadSourceModule(webFile('composables', 'useThreadMocks.ts'), stubGlobals, mux)
  // The sanitizer does not load under jest; no message here has content for it.
  const markdown = { '~/lib/thread-markdown': { renderThreadMarkdown: (content: string) => content } }
  const component = (name: string) => loadSfc(webFile('components', 'fleet', 'threads', `${name}.vue`), { useI18n: enI18n }, markdown)
  const inert = { template: '<div />' }

  const app = mountSfc(webFile('pages', 'threads', '[id]', 'index.vue'), {
    components: {
      ...uiStubs,
      FleetThreadsThreadTimeline: component('ThreadTimeline'),
      FleetThreadsThreadMessage: component('ThreadMessage'),
      FleetThreadsThreadHeader: inert,
      FleetThreadsThreadControls: inert,
      FleetThreadsThreadKodaToolsNotice: inert,
      FleetThreadsThreadQueuedNotice: inert,
      FleetThreadsThreadTodoPanel: inert,
      FleetThreadsThreadComposer: inert,
      FleetThreadsThreadToolChip: inert,
      FleetThreadsThreadReview: inert,
      FleetThreadsThreadQuestionCard: inert,
      FleetThreadsThreadActionCard: inert,
      FleetThreadsThreadWriteMarker: inert,
      FleetThreadsThreadJobCard: inert,
      'i18n-t': inert,
    },
    alias: { '~/composables/useApi': apiModule },
    globals: {
      definePageMeta: () => undefined,
      useI18n: enI18n,
      useApi: g.useApi,
      useAuth: g.useAuth,
      useRoute: () => ({ params: { id: 'th1' } }),
      useAppToast: () => toasts,
      useHead: () => undefined,
      useWorkspaceThread,
      useThreadMocks,
      useProjectRunnerSummaries: () => useProjectRunnerSummaries(),
      useGlobalPermissions: () => ({ permissions: { get value() { return permissionSet(keys.value) } } }),
    },
  })
  mounted = app
  await flush()
  const reads = (): number => get.mock.calls.filter(([path]) => path === LIST).length
  return { app, get, sources, toasts, keys, reads }
}

const byTestId = (app: Mounted, id: string): FakeNode | undefined => app.one(`[data-testid="${id}"]`)
const toggle = async (app: Mounted): Promise<void> => {
  (byTestId(app, 'thread-mocks-toggle')?.props.onClick as () => void)()
  await flush()
}
const rows = (app: Mounted): FakeNode[] => app.find('[data-testid="thread-mock-row"]')

afterEach(() => {
  mounted?.unmount()
  mounted = null
  delete g.EventSource
  delete g.useApi
  delete g.useAuth
})

describe('workspace thread page mocks', () => {
  test('links the card of the message that published a mock to the workspace viewer', async () => {
    const { app } = await mountPage()
    expect(byTestId(app, 'thread-mock-card')?.props.to).toBe('/threads/th1/mocks/mk1?v=2')
  })

  test('lists the mocks in a collapsed block that opens to links to the workspace viewer', async () => {
    const { app } = await mountPage({ list: async () => [published(), published({ id: 'mk2', latestVersion: 1 })] })
    const button = byTestId(app, 'thread-mocks-toggle')
    expect(textOf(button as FakeNode)).toBe('Mocks (2)')
    expect(button?.props['aria-expanded']).toBe('false')
    expect(rows(app)).toHaveLength(0)
    await toggle(app)
    expect(byTestId(app, 'thread-mocks-toggle')?.props['aria-expanded']).toBe('true')
    expect(rows(app).map(row => row.props.to)).toEqual(['/threads/th1/mocks/mk1?v=2', '/threads/th1/mocks/mk2?v=1'])
  })

  test('names no project in a mock link and shows no approval, whatever the list answers', async () => {
    const { app } = await mountPage()
    await toggle(app)
    const links = [byTestId(app, 'thread-mock-card'), ...rows(app)].map(node => String(node?.props.to))
    expect(links.filter(link => link.includes('acme'))).toEqual([])
    expect(byTestId(app, 'mock-approved-chip')).toBeUndefined()
    expect(app.text()).not.toContain('Approved')
  })

  test("reads the list again on the page's own stream, which stays the only one", async () => {
    let list: MockDto[] = []
    const { app, sources, reads } = await mountPage({ list: async () => list })
    expect(sources.map(source => source.url)).toEqual(['/api/threads/th1/events'])
    expect(byTestId(app, 'thread-mocks-panel')).toBeUndefined()
    expect(byTestId(app, 'thread-mock-card')).toBeUndefined()

    const before = reads()
    list = [published()]
    sources[0]?.emit('thread', 'e1')
    await flush()
    expect(reads()).toBe(before + 1)
    expect(byTestId(app, 'thread-mocks-panel')).toBeDefined()
    expect(byTestId(app, 'thread-mock-card')).toBeDefined()

    sources[0]?.emit('ready', 'e2')
    await flush()
    expect(reads()).toBe(before + 2)
  })

  test('asks for no list without mock.workspace.read, and reads it once the key is known', async () => {
    const { app, keys, reads } = await mountPage({ keys: ['mock.read', 'mock.workspace.comment'] })
    expect(reads()).toBe(0)
    expect(byTestId(app, 'thread-mocks-panel')).toBeUndefined()

    keys.value = ['mock.workspace.read']
    await flush()
    expect(reads()).toBe(1)
    expect(byTestId(app, 'thread-mocks-panel')).toBeDefined()
  })

  test.each([403, 404])('leaves a %s empty and silent', async (status) => {
    const { app, toasts } = await mountPage({ list: async () => { throw new ApiError(status, 'no', undefined, status) } })
    expect(byTestId(app, 'thread-mocks-panel')).toBeUndefined()
    expect(byTestId(app, 'thread-mock-card')).toBeUndefined()
    expect(byTestId(app, 'thread-page')).toBeDefined()
    expect(toasts.errors).toEqual([])
  })
})
