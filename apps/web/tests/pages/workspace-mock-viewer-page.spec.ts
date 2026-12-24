import { afterEach, describe, expect, jest, test } from '@jest/globals'
import { readFileSync } from 'fs'
import { nextTick, reactive, ref } from 'vue'
import { loadSfc, mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import { ApiError } from '~/composables/useApi'
import { buildMockSrcdoc } from '~/lib/mock-frame'
import type { EventSourceLike } from '~/lib/project-event-stream'
import type { MockDto } from '~/lib/mock-types'
import type { MockCommentDto } from '~/lib/mock-comment-types'
import { permissionSet } from '~/lib/permissions'
import { comment } from '../helpers/mock-comment-fixtures'

/** pages/threads/[id]/mocks/[mockId].vue, mounted with the real shared viewer, composables and event stream. */

const pageFile = webFile('pages', 'threads', '[id]', 'mocks', '[mockId].vue')
const g = globalThis as Record<string, unknown>
const BASE = '/threads/th1/mocks/m1'
const HELD_KEYS = [
  'mock.workspace.read', 'mock.workspace.comment', 'mock.workspace.manage', 'thread.workspace.message.send.own',
]

class FakeSource implements EventSourceLike {
  readyState = 0
  closed = false
  onopen: ((ev: unknown) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null
  private listeners: Record<string, ((ev: { data: string }) => void)[]> = {}

  constructor(readonly url: string) {}

  addEventListener(type: string, listener: (ev: { data: string }) => void): void {
    this.listeners = { ...this.listeners, [type]: [...(this.listeners[type] ?? []), listener] }
  }

  emit(type: string): void {
    for (const listener of this.listeners[type] ?? []) listener({ data: JSON.stringify({ id: 'e1', threadId: 'th1', at: 'now', type }) })
  }

  close(): void { this.closed = true }
}

const mockDto = (over: Partial<MockDto> = {}): MockDto => ({
  id: 'm1', title: 'Inbox row', slug: 'inbox-row', status: 'ACTIVE', latestVersion: 2, threadId: 'th1', ticketId: null,
  updatedAt: '2026-12-23T00:00:00.000Z',
  versions: [2, 1].map(n => ({
    version: n, bytes: 10, note: `note ${n}`, toolCallId: null, createdAt: '2026-12-23T00:00:00.000Z', expired: false,
  })),
  openComments: 0, unsentComments: 0, threadArchived: false, threadTurnOpen: false,
  approvedVersion: null, approvedAt: null, approvedBy: null, targetRepoIds: [],
  ...over,
})

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise(resolve => setImmediate(resolve))
  await nextTick()
}

let mounted: Mounted | null = null
const { FleetNativeSelect: _stubbed, ...stubs } = uiStubs

interface Setup {
  permissions?: string[]
  comments?: MockCommentDto[]
  /** Read on every comment list request, for a list that changes under the page. */
  listComments?: () => MockCommentDto[]
  dto?: MockDto
  getMock?: () => Promise<MockDto>
  send?: () => Promise<unknown>
}

async function mountPage(setup: Setup = {}) {
  const sources: FakeSource[] = []
  const comments = setup.comments ?? []
  const get = jest.fn(async (path: string, _options?: Record<string, unknown>): Promise<unknown> => {
    if (/\/versions\/\d+\/content$/.test(path)) return '<p>workspace</p>'
    if (path.endsWith('/comments')) return setup.listComments?.() ?? comments
    if (path === '/threads/th1') return { costUsd: '0.5', maxCostUsd: '5' }
    return setup.getMock ? setup.getMock() : setup.dto ?? mockDto()
  })
  const post = jest.fn(async (_path: string, _body?: unknown): Promise<unknown> =>
    setup.send ? setup.send() : { sent: 1, messageId: 'msg' })
  const patch = jest.fn(async (_path: string, _body?: unknown): Promise<unknown> => ({}))
  const put = jest.fn(async (_path: string, _body?: unknown): Promise<unknown> => ({}))
  const remove = jest.fn(async (_path: string): Promise<unknown> => undefined)
  const navigateTo = jest.fn(async (_to: string): Promise<void> => undefined)
  const keys = setup.permissions ?? HELD_KEYS
  g.window = { addEventListener: () => undefined, removeEventListener: () => undefined }
  g.EventSource = class {}
  const route = reactive({ params: { id: 'th1', mockId: 'm1' }, query: {} as Record<string, string> })
  const globals = {
    useI18n: enI18n,
    useApi: () => ({ $api: { get, post, patch, put, delete: remove } }),
    useGlobalPermissions: () => ({ permissions: ref(permissionSet(keys)) }),
    useRoute: () => route,
    useRouter: () => ({ replace: jest.fn(async () => undefined) }),
    useAuth: () => ({ refreshSession: async () => 'ok', user: ref({ id: 'u1' }) }),
    navigateTo,
  }
  const crumb = ref<{ id: string; title: string } | null>(null)
  const app = mountSfc(pageFile, {
    globals,
    components: { ...stubs, FleetMocksMockFrame: loadSfc(webFile('components', 'fleet', 'mocks', 'MockFrame.vue'), globals) },
    fleetComponents: ['FleetNativeSelect'],
    alias: {
      '~/lib/mock-crumb': { mockCrumb: crumb },
      '~/composables/useLiveMux': {
        useLiveMux: () => ({
          createEventSource: (url: string) => {
            const source = new FakeSource(url)
            sources.push(source)
            return source
          },
        }),
      },
    },
  })
  mounted = app
  await flush()
  return { app, get, post, patch, put, remove, navigateTo, sources, crumb }
}

const maybe = (app: Mounted, id: string): FakeNode | undefined => app.one(`[data-testid="${id}"]`)
const byTestId = (app: Mounted, id: string): FakeNode => {
  const node = maybe(app, id)
  if (!node) throw new Error(`not rendered: ${id}`)
  return node
}
const click = async (node: FakeNode): Promise<void> => {
  (node.props.onClick as (event: unknown) => void)({ stopPropagation: () => undefined })
  await flush()
}
const type = async (app: Mounted, id: string, value: string): Promise<void> => {
  (byTestId(app, id).props['onUpdate:modelValue'] as (v: string) => void)(value)
  await flush()
}
/** A menu choice runs once the menu has closed. */
const choose = async (app: Mounted, id: string): Promise<void> => {
  (byTestId(app, id).props.onSelect as () => void)()
  const closed = (node: FakeNode): FakeNode | undefined =>
    node.props.onCloseAutoFocus ? node : node.children.map(closed).find(Boolean)
  ;(closed(byTestId(app, 'mock-manage'))?.props.onCloseAutoFocus as (event: unknown) => void)({ preventDefault: () => undefined })
  await flush()
}
const linksOf = (app: Mounted): unknown[] => app.find('[data-stub="nuxt-link"]').map(link => link.props.to)

afterEach(() => {
  mounted?.unmount()
  mounted = null
  delete g.EventSource
  delete g.window
  jest.restoreAllMocks()
})

describe('workspace mock viewer page', () => {
  test('loads the mock, its document and comments through the thread routes and names it for the breadcrumb', async () => {
    const { app, get, crumb } = await mountPage()
    expect(get).toHaveBeenCalledWith(BASE)
    expect(get).toHaveBeenCalledWith(`${BASE}/versions/2/content`, { responseType: 'text' })
    expect(get).toHaveBeenCalledWith(`${BASE}/comments`)
    expect(app.one('iframe')?.props.srcdoc).toBe(buildMockSrcdoc('<p>workspace</p>'))
    expect(app.one('iframe')?.props.sandbox).toBe('allow-scripts')
    expect(crumb.value).toEqual({ id: 'm1', title: 'Inbox row' })
  })

  test('comments and sends through the thread routes', async () => {
    const { app, post } = await mountPage({ comments: [comment('c1', { mockId: 'm1' })] })
    await click(byTestId(app, 'mock-comment-whole'))
    await type(app, 'mock-composer-input', 'Nice')
    await click(byTestId(app, 'mock-composer-save'))
    expect(post).toHaveBeenCalledWith(`${BASE}/comments`, { version: 2, body: 'Nice' })
    await click(byTestId(app, 'mock-send'))
    expect(post).toHaveBeenCalledWith(`${BASE}/comments/send`, {})
  })

  test('takes a held answer under the workspace key as held, and links its request in the global inbox', async () => {
    let held = false
    const { app } = await mountPage({
      listComments: () => [comment('c1', { mockId: 'm1', pendingSend: held })],
      send: async () => {
        held = true
        return { id: 'req1', permissionKey: 'thread.workspace.message.send', status: 'pending' }
      },
    })
    await click(byTestId(app, 'mock-send'))
    expect(byTestId(app, 'mock-send-pending-link').props.to).toBe('/approvals?id=req1')
  })

  test('subscribes to the workspace thread stream and reads the mock again on its events', async () => {
    const { app, sources, get } = await mountPage()
    expect(sources.map(source => source.url)).toEqual(['/api/threads/th1/events'])
    const reads = () => get.mock.calls.filter(([path]) => path === BASE).length
    const before = reads()
    sources[0]?.emit('thread')
    await flush()
    expect(reads()).toBe(before + 1)
    app.unmount()
    mounted = null
    expect(sources[0]?.closed).toBe(true)
  })

  test('links back to the thread, and to nothing under a project', async () => {
    const { app } = await mountPage()
    expect(linksOf(app)).toEqual(['/threads/th1'])
  })

  test('has no approval, targets or publish controls, and asks no approval, targets or project URL', async () => {
    const { app, get, post, put, remove, sources } = await mountPage({
      // Even an answer that carried them shows nothing.
      dto: mockDto({ approvedVersion: 2, targetRepoIds: ['r1'] }),
      permissions: [...HELD_KEYS, 'mock.approve', 'mock.manage'],
    })
    for (const id of ['mock-approval', 'mock-approve', 'mock-withdraw', 'mock-publish-status', 'mock-targets', 'mock-targets-line']) {
      expect([id, maybe(app, id)]).toEqual([id, undefined])
    }
    expect(app.find('option').map(option => app.textOf(option))).toEqual(['v2 - note 2', 'v1 - note 1'])
    const asked = [
      ...[get, post, put, remove].flatMap(call => call.mock.calls.map(([path]) => path)),
      ...sources.map(source => source.url),
    ]
    expect(asked.filter(path => /approval|targets|\/projects\//.test(path))).toEqual([])
  })

  test('renames, archives and deletes through the thread routes, then returns to the thread', async () => {
    const { app, patch, post, remove, navigateTo } = await mountPage()
    await choose(app, 'mock-rename')
    await type(app, 'mock-rename-input', 'Outbox row')
    ;(byTestId(app, 'mock-rename-form').props.onSubmit as (event: unknown) => void)({ preventDefault: () => undefined })
    await flush()
    expect(patch).toHaveBeenCalledWith(BASE, { title: 'Outbox row' })

    await choose(app, 'mock-archive')
    expect(post).toHaveBeenCalledWith(`${BASE}/archive`, {})
    await choose(app, 'mock-delete')
    expect(remove).toHaveBeenCalledWith(BASE)
    expect(navigateTo).toHaveBeenCalledWith('/threads/th1')
  })

  test.each([
    ['mock.workspace.read only', ['mock.workspace.read'], false, false, false],
    ['comment without send', ['mock.workspace.comment'], true, false, false],
    ['send without comment', ['thread.workspace.message.send.own'], false, false, false],
    ['project keys only', ['mock.comment', 'mock.manage', 'thread.message.send'], false, false, false],
    ['every workspace key', HELD_KEYS, true, true, true],
  ])('offers controls by the global keys: %s', async (_name, permissions, comments, send, manage) => {
    const { app } = await mountPage({ permissions, comments: [comment('c1', { mockId: 'm1' })] })
    const sendButton = maybe(app, 'mock-send')
    expect({
      comments: maybe(app, 'mock-comment-mode') !== undefined,
      send: sendButton !== undefined && sendButton.props.disabled === false,
      manage: maybe(app, 'mock-manage') !== undefined,
    }).toEqual({ comments, send, manage })
  })

  test('a mock that is not there shows the not-found state with a way back to the thread, and nothing else', async () => {
    const { app, sources, crumb } = await mountPage({
      getMock: async () => { throw new ApiError(404, 'nope', undefined, 404) },
    })
    expect(app.text()).toContain('This mock does not exist, or you cannot open it.')
    expect(app.one('iframe')).toBeUndefined()
    expect(app.one('h1')).toBeUndefined()
    expect(linksOf(app)).toEqual(['/threads/th1'])
    expect(sources).toHaveLength(0)
    expect(crumb.value).toBeNull()
  })

  test('builds no HTML from a string', () => {
    for (const file of [pageFile, webFile('components', 'fleet', 'mocks', 'MockViewer.vue')]) {
      expect(readFileSync(file, 'utf8')).not.toMatch(/v-html|innerHTML/)
    }
  })
})
