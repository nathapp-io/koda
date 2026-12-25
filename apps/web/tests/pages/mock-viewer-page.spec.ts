import { afterEach, beforeAll, describe, expect, jest, test } from '@jest/globals'
import { defineComponent, getCurrentInstance, h, onMounted, reactive, nextTick, ref } from 'vue'
import { loadSfc, mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import { ApiError } from '~/composables/useApi'
import { buildMockSrcdoc } from '~/lib/mock-frame'
import type { EventSourceLike } from '~/lib/project-event-stream'
import type { MockDto, MockVersionDto } from '~/lib/mock-types'
import type { MockCommentDto } from '~/lib/mock-comment-types'
import { permissionSet } from '~/lib/permissions'
import { anchor, comment } from '../helpers/mock-comment-fixtures'

/** pages/[project]/mocks/[id].vue, mounted with the real useMock, MockFrame and thread event stream. */

const pageFile = webFile('pages', '[project]', 'mocks', '[id].vue')
const g = globalThis as Record<string, unknown>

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

  emit(type: string, data: Record<string, unknown> = {}): void {
    for (const listener of this.listeners[type] ?? []) listener({ data: JSON.stringify(data) })
  }

  close(): void { this.closed = true }
}

const version = (n: number, over: Partial<MockVersionDto> = {}): MockVersionDto => ({
  version: n, bytes: 10, note: `note ${n}`, toolCallId: null, createdAt: '2026-12-23T00:00:00.000Z', expired: false, ...over,
})

const mockDto = (versions: MockVersionDto[]): MockDto => ({
  id: 'm1', title: 'Inbox row', slug: 'inbox-row', status: 'ACTIVE', latestVersion: Math.max(...versions.map(entry => entry.version)),
  threadId: 'th1', ticketId: null, updatedAt: '2026-12-23T00:00:00.000Z', versions,
  openComments: 0, unsentComments: 0, threadArchived: false, threadTurnOpen: false,
  approvedVersion: null, approvedAt: null, approvedBy: null, targetRepoIds: [],
})

const htmlOf = (n: number): string => `<p>version ${n}</p>`
const threeVersions = (): MockDto => mockDto([version(3), version(2), version(1, { expired: true })])

interface Setup {
  dto?: () => MockDto
  query?: Record<string, string>
  getMock?: () => Promise<MockDto>
  getContent?: (n: number) => Promise<string>
  comments?: MockCommentDto[]
  permissions?: string[]
  creatorId?: string
  components?: Record<string, unknown>
  commentsRead?: () => Promise<MockCommentDto[]>
  getThread?: () => Promise<unknown>
  confirm?: (options: { title: string; body?: string }) => Promise<boolean>
  globals?: Record<string, unknown>
  phone?: boolean
  stored?: Record<string, string>
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise(resolve => setImmediate(resolve))
  await nextTick()
}

let mounted: Mounted | null = null

/** The page's select is the real one, so the shared stub of the same name stays out. */
const { FleetNativeSelect: _stubbed, ...stubs } = uiStubs

async function mountPage(setup: Setup = {}) {
  const sources: FakeSource[] = []
  let dto = (setup.dto ?? threeVersions)()
  const get = jest.fn(async (path: string, _options?: Record<string, unknown>): Promise<unknown> => {
    const content = /\/versions\/(\d+)\/content$/.exec(path)
    if (content) return (setup.getContent ?? (async n => htmlOf(n)))(Number(content[1]))
    if (path.endsWith('/comments')) return setup.commentsRead ? setup.commentsRead() : comments
    if (path.includes('/threads/')) return setup.getThread ? setup.getThread() : { createdById: setup.creatorId ?? 'u1' }
    return setup.getMock ? setup.getMock() : dto
  })
  let comments = setup.comments ?? []
  const post = jest.fn(async (_path: string, _body?: unknown): Promise<unknown> => ({ sent: 1, messageId: 'msg' }))
  const patch = jest.fn(async (_path: string, _body?: unknown): Promise<unknown> => ({}))
  const put = jest.fn(async (_path: string, _body?: unknown): Promise<unknown> => ({}))
  const remove = jest.fn(async (_path: string): Promise<unknown> => undefined)
  const keys = setup.permissions ?? ['mock.read', 'mock.comment', 'thread.message.send']
  const listeners: ((event: unknown) => void)[] = []
  const rootListeners = { add: (type: string, listener: (event: unknown) => void) => { if (type === 'message') listeners.push(listener) } }
  let turn: (event: { matches: boolean }) => void = () => undefined
  g.window = {
    addEventListener: rootListeners.add, removeEventListener: () => undefined,
    matchMedia: () => ({
      matches: setup.phone === true,
      addEventListener: (_type: string, listener: typeof turn) => { turn = listener }, removeEventListener: () => undefined,
    }),
  }
  const route = reactive({ params: { project: 'acme', id: 'm1' }, query: { ...(setup.query ?? {}) } as Record<string, string> })
  const replace = jest.fn(async (to: { query: Record<string, string> }) => { route.query = to.query })
  g.EventSource = class {}
  let items = { ...(setup.stored ?? {}) }
  g.localStorage = {
    getItem: (key: string) => items[key] ?? null,
    setItem: (key: string, value: string) => { items = { ...items, [key]: value } },
    removeItem: (key: string) => { const { [key]: _gone, ...rest } = items; items = rest },
  }
  const useI18n = enI18n
  const globals = {
    useI18n,
    useApi: () => ({ $api: { get, post, patch, put, delete: remove } }),
    useProjectPermissions: () => ({ permissions: ref(permissionSet(keys)) }),
    useRoute: () => route,
    useRouter: () => ({ replace }),
    useAuth: () => ({ refreshSession: async () => 'ok', user: ref({ id: 'u1' }) }),
    ...setup.globals,
    ...(setup.confirm ? { useConfirm: () => ({ confirm: setup.confirm }) } : {}),
  }
  const crumb = ref<{ id: string; title: string } | null>(null)
  const app = mountSfc(pageFile, {
    globals,
    components: {
      ...stubs,
      ...setup.components,
      ErrorState: loadSfc(webFile('components', 'ErrorState.vue'), globals),
      FleetMocksMockFrame: loadSfc(webFile('components', 'fleet', 'mocks', 'MockFrame.vue'), globals),
    },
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
  const posted = jest.fn()
  const contentWindow = { postMessage: posted }
  /** Gives the iframe now on screen a window; a version switch makes a new iframe. */
  const attach = (): void => { Object.assign(app.one('iframe') ?? {}, { contentWindow }) }
  attach()
  const say = async (data: unknown, source: unknown = contentWindow): Promise<void> => {
    for (const listener of listeners) listener({ data: { koda: 1, ...(data as object) }, source })
    await flush()
  }
  return {
    app, get, post, patch, put, remove, replace, route, sources, posted, say, attach, crumb,
    setDto: (next: MockDto) => { dto = next },
    setPhone: async (matches: boolean) => { turn({ matches }); await flush() },
    setComments: (next: MockCommentDto[]) => { comments = next },
  }
}

/** A textarea whose element's `focus` is a spy from the moment it is on screen. */
const spiedTextarea = (focus: () => void) => defineComponent({
  inheritAttrs: false,
  setup(_props, { attrs }) {
    const self = getCurrentInstance()
    onMounted(() => { Object.assign(self?.proxy?.$el as object, { focus }) })
    return () => h('x-textarea', attrs)
  },
})

const srcdoc = (app: Mounted): unknown => app.one('iframe')?.props.srcdoc
const found = (node: FakeNode | undefined, what: string): FakeNode => {
  if (!node) throw new Error(`not rendered: ${what}`)
  return node
}
const one = (app: Mounted, selector: string): FakeNode => found(app.one(selector), selector)
const maybe = (app: Mounted, id: string): FakeNode | undefined => app.one(`[data-testid="${id}"]`)
const byTestId = (app: Mounted, id: string): FakeNode => found(maybe(app, id), id)
const choose = async (app: Mounted, value: string): Promise<void> => {
  const select = byTestId(app, 'mock-version-select')
  const onChange = select.props.onChange as (event: unknown) => void
  onChange({ target: { value } })
  await flush()
}
const click = async (node: FakeNode): Promise<void> => {
  const onClick = node.props.onClick as (event: unknown) => void
  onClick({ stopPropagation: () => undefined })
  await flush()
}
const apiError = (status: number) => new ApiError(status, 'nope', undefined, status)

afterEach(() => {
  mounted?.unmount()
  mounted = null
  delete g.EventSource
  delete g.window
  delete g.localStorage
  jest.restoreAllMocks()
})

// The first mount compiles the real page and every component it renders. Paid here with the hook's own budget, because
// on a loaded CI runner with no cache it took longer than the first test's five seconds.
beforeAll(async () => {
  const { app } = await mountPage()
  app.unmount()
  mounted = null
}, 60_000)

describe('mock viewer page', () => {
  test('shows title, version select newest first, and the latest version by default', async () => {
    const { app, get } = await mountPage()
    expect(app.textOf(one(app, 'h1'))).toBe('Inbox row')
    const options = app.find('option').map(option => [option.props.value, app.textOf(option)])
    expect(options).toEqual([['3', 'v3 - note 3'], ['2', 'v2 - note 2'], ['1', 'v1 - note 1']])
    expect(byTestId(app, 'mock-version-select').props.value).toBe('3')
    expect(srcdoc(app)).toBe(buildMockSrcdoc(htmlOf(3)))
    expect(get).toHaveBeenCalledWith('/projects/acme/mocks/m1')
    expect(get).toHaveBeenCalledWith('/projects/acme/mocks/m1/versions/3/content', { responseType: 'text' })
  })

  test('names the mock for the breadcrumb while it is open', async () => {
    const { app, crumb } = await mountPage()
    expect(crumb.value).toEqual({ id: 'm1', title: 'Inbox row' })
    app.unmount()
    mounted = null
    expect(crumb.value).toBeNull()
  })

  test('tells the viewer not to type secrets into a mock', async () => {
    const { app } = await mountPage()
    expect(app.textOf(one(app, '[data-testid="mock-frame"]')))
      .toContain('A mock is written by an agent. Do not type real passwords or secrets into it.')
  })

  test('loads the version named by ?v=2 and writes ?v= when another is chosen', async () => {
    const { app, replace } = await mountPage({ query: { v: '2' } })
    expect(srcdoc(app)).toBe(buildMockSrcdoc(htmlOf(2)))
    await choose(app, '3')
    expect(replace).toHaveBeenCalledWith({ query: { v: '3' } })
    expect(srcdoc(app)).toBe(buildMockSrcdoc(htmlOf(3)))
  })

  test('follows a ?v= changed outside the select', async () => {
    const { app, route } = await mountPage()
    route.query = { v: '2' }
    await flush()
    expect(srcdoc(app)).toBe(buildMockSrcdoc(htmlOf(2)))
  })

  test('falls back to the latest version for a ?v= the mock does not have', async () => {
    const { app } = await mountPage({ query: { v: '99' } })
    expect(srcdoc(app)).toBe(buildMockSrcdoc(htmlOf(3)))
  })

  test('offers the width presets and Fit, defaulting to Fit', async () => {
    const { app } = await mountPage()
    const frame = () => byTestId(app, 'mock-frame')
    expect(frame().props.style).toEqual({ maxWidth: '100%' })
    expect(byTestId(app, 'mock-width-fit').props['aria-pressed']).toBe(true)
    await click(byTestId(app, 'mock-width-768'))
    expect(frame().props.style).toEqual({ maxWidth: '768px' })
    expect(byTestId(app, 'mock-width-768').props['aria-pressed']).toBe(true)
    expect(['390', '1280'].map(w => maybe(app, `mock-width-${w}`))).not.toContain(undefined)
  })

  test('shows "This version was removed to save space" for an expired version, with the others still selectable', async () => {
    const { app, get } = await mountPage({ query: { v: '1' } })
    expect(app.text()).toContain('This version was removed to save space.')
    expect(app.one('iframe')).toBeUndefined()
    expect(get.mock.calls.some(([path]) => path.endsWith('/content'))).toBe(false)
    await choose(app, '2')
    expect(srcdoc(app)).toBe(buildMockSrcdoc(htmlOf(2)))
  })

  test('shows the expired state when the content request answers 410', async () => {
    const { app } = await mountPage({ getContent: async () => { throw apiError(410) } })
    expect(app.text()).toContain('This version was removed to save space.')
    expect(app.one('iframe')).toBeUndefined()
  })

  test.each([404, 403])('shows a not-found state for %i and never an empty frame', async (status) => {
    const { app, sources } = await mountPage({ getMock: async () => { throw apiError(status) } })
    expect(app.text()).toContain('This mock does not exist, or you cannot open it.')
    expect(app.one('iframe')).toBeUndefined()
    expect(sources).toHaveLength(0)
  })

  test('shows an error state, not a frame, when the content cannot be loaded', async () => {
    const { app } = await mountPage({ getContent: async () => { throw apiError(500) } })
    expect(app.text()).toContain('The mock could not be loaded.')
    expect(app.one('iframe')).toBeUndefined()
  })

  test.each(['mock', 'content'] as const)('Retry reads again after the %s could not be loaded, and listens for changes', async (what) => {
    let broken = true
    const guard = (): void => { if (broken) throw apiError(500) }
    const { app, sources } = await mountPage({
      getMock: async () => { if (what === 'mock') guard(); return threeVersions() },
      getContent: async (n) => { if (what === 'content') guard(); return htmlOf(n) },
    })
    expect(maybe(app, 'mock-error')).toBeDefined()
    broken = false
    await click(found(app.find('[data-stub="button"]', byTestId(app, 'mock-error'))[0], 'Retry'))
    expect(maybe(app, 'mock-error')).toBeUndefined()
    expect(srcdoc(app)).toBe(buildMockSrcdoc(htmlOf(3)))
    expect(sources).toHaveLength(1)
  })

  test('names the browser tab after the mock', async () => {
    const heads: (() => { title: string })[] = []
    await mountPage({ globals: { useHead: (head: () => { title: string }) => { heads.push(head) } } })
    expect(heads.map(head => head().title)).toEqual(['Inbox row · Koda'])
  })

  test('keeps the latest choice when an older content answer arrives late', async () => {
    let release: (html: string) => void = () => undefined
    const { app } = await mountPage({
      getContent: n => n === 3 ? new Promise<string>((resolve) => { release = resolve }) : Promise.resolve(htmlOf(n)),
    })
    await choose(app, '2')
    release(htmlOf(3))
    await flush()
    expect(srcdoc(app)).toBe(buildMockSrcdoc(htmlOf(2)))
  })

  test('links back to the thread the mock was made in', async () => {
    const { app } = await mountPage()
    const link = one(app, '[data-stub="nuxt-link"]')
    expect(link.props.to).toBe('/acme/threads/th1')
    expect(app.textOf(link)).toBe('Back to the thread')
  })

  test('refetches when a live event of the mock\'s thread arrives and offers "v4 is ready" instead of switching by itself', async () => {
    const { app, sources, setDto } = await mountPage()
    expect(sources.map(s => s.url)).toEqual(['/api/projects/acme/threads/th1/events'])
    expect(maybe(app, 'mock-new-version')).toBeUndefined()

    setDto(mockDto([version(4), version(3), version(2)]))
    sources[0]?.emit('message', { id: 'e1', threadId: 'th1', at: 'now', type: 'message', messageId: 'msg1' })
    await flush()

    expect(app.textOf(byTestId(app, 'mock-new-version'))).toBe('v4 is ready')
    expect(srcdoc(app)).toBe(buildMockSrcdoc(htmlOf(3)))
    await click(byTestId(app, 'mock-new-version'))
    expect(srcdoc(app)).toBe(buildMockSrcdoc(htmlOf(4)))
    expect(maybe(app, 'mock-new-version')).toBeUndefined()
  })

  test('closes the thread stream when the page is left', async () => {
    const { app, sources } = await mountPage()
    app.unmount()
    mounted = null
    expect(sources[0]?.closed).toBe(true)
  })
})

const PATH = '/projects/acme/mocks/m1/comments'
const picked = anchor()
const openComment = (id: string, over: Partial<MockCommentDto> = {}) => comment(id, { mockId: 'm1', version: 3, ...over })

const input = async (app: Mounted, testid: string, value: string): Promise<void> => {
  const update = byTestId(app, testid).props['onUpdate:modelValue'] as (v: string) => void
  update(value)
  await flush()
}
const pressed = (app: Mounted): unknown => byTestId(app, 'mock-comment-mode').props['aria-pressed']
const threadEvent = (source: FakeSource | undefined): void => {
  source?.emit('thread', { id: `e${Math.random()}`, threadId: 'th1', at: 'now', type: 'thread' })
}
const lastOf = (posted: jest.Mock, type: string): Record<string, unknown> | undefined =>
  (posted.mock.calls.map(call => call[0]) as Record<string, unknown>[]).filter(message => message.type === type).at(-1)

describe('mock viewer page: comments', () => {
  test('Comment turns comment mode on; a pick opens the composer and saving posts it for the shown version', async () => {
    const { app, say, posted, post } = await mountPage()
    await say({ type: 'ready' })
    expect(pressed(app)).toBe(false)
    await click(byTestId(app, 'mock-comment-mode'))
    expect(pressed(app)).toBe(true)
    expect(lastOf(posted, 'mode')).toEqual({ koda: 1, type: 'mode', commenting: true })

    await say({ type: 'pick', anchor: picked })
    expect(app.textOf(byTestId(app, 'mock-composer'))).toContain('Comment on "button: Archive" in the mock')
    expect(pressed(app)).toBe(false)
    expect(post).not.toHaveBeenCalled()

    await input(app, 'mock-composer-input', '  Move it left  ')
    await click(byTestId(app, 'mock-composer-save'))
    expect(post).toHaveBeenCalledWith(PATH, { version: 3, body: 'Move it left', anchor: picked })
    expect(maybe(app, 'mock-composer')).toBeUndefined()
  })

  test('ignores a pick while comment mode is off, and one from another window', async () => {
    const { app, say } = await mountPage()
    await say({ type: 'ready' })
    await say({ type: 'pick', anchor: picked })
    expect(maybe(app, 'mock-composer')).toBeUndefined()
    await click(byTestId(app, 'mock-comment-mode'))
    await say({ type: 'pick', anchor: picked }, {})
    expect(maybe(app, 'mock-composer')).toBeUndefined()
  })

  test('"Comment on the whole mock" opens the composer with no anchor', async () => {
    const { app, post } = await mountPage()
    await click(byTestId(app, 'mock-comment-whole'))
    expect(app.textOf(byTestId(app, 'mock-composer'))).toContain('New comment on the whole mock')
    await input(app, 'mock-composer-input', 'Nice')
    await click(byTestId(app, 'mock-composer-save'))
    expect(post).toHaveBeenCalledWith(PATH, { version: 3, body: 'Nice' })
  })

  test('Cancel and Escape close the composer and leave comment mode off', async () => {
    const { app, say } = await mountPage()
    await say({ type: 'ready' })
    await click(byTestId(app, 'mock-comment-whole'))
    await click(byTestId(app, 'mock-composer-cancel'))
    expect(maybe(app, 'mock-composer')).toBeUndefined()
    await click(byTestId(app, 'mock-comment-mode'))
    const onKeydown = byTestId(app, 'mock-viewer').props.onKeydown as (event: unknown) => void
    onKeydown({ key: 'Escape', stopPropagation: () => undefined })
    await flush()
    expect(pressed(app)).toBe(false)
  })

  test('Escape during a re-pick reopens the sheet, so the kept composer is in sight on a phone', async () => {
    const { app, say } = await mountPage()
    await say({ type: 'ready' })
    const column = () => String(byTestId(app, 'mock-comments').props.class)
    const escape = async (): Promise<void> => {
      (byTestId(app, 'mock-viewer').props.onKeydown as (event: unknown) => void)({ key: 'Escape', stopPropagation: () => undefined })
      await flush()
    }
    await click(byTestId(app, 'mock-comment-mode'))
    await escape()
    expect(column()).toContain('max-sm:hidden')

    await click(byTestId(app, 'mock-comment-whole'))
    await input(app, 'mock-composer-input', 'typed')
    await click(byTestId(app, 'mock-comment-mode'))
    expect(column()).toContain('max-sm:hidden')
    await escape()
    expect(column()).not.toContain('max-sm:hidden')
    expect(byTestId(app, 'mock-composer-input').props['model-value']).toBe('typed')
    expect(pressed(app)).toBe(false)
  })

  test('moves focus into the composer, back to it on another pick, and back to the Comment button', async () => {
    const focus = jest.fn()
    const { app, say } = await mountPage({ components: { Textarea: spiedTextarea(focus) } })
    await say({ type: 'ready' })
    await click(byTestId(app, 'mock-comment-mode'))
    await say({ type: 'pick', anchor: picked })
    expect(focus).toHaveBeenCalledTimes(1)
    await input(app, 'mock-composer-input', 'typed')

    await click(byTestId(app, 'mock-comment-mode'))
    await say({ type: 'pick', anchor: anchor({ text: 'Delete' }) })
    expect(focus).toHaveBeenCalledTimes(2)
    expect(byTestId(app, 'mock-composer-input').props['model-value']).toBe('typed')
    expect(app.textOf(byTestId(app, 'mock-composer'))).toContain('Comment on "button: Delete" in the mock')

    const back = jest.fn()
    Object.assign(byTestId(app, 'mock-comment-mode'), { focus: back })
    await click(byTestId(app, 'mock-composer-cancel'))
    expect(back).toHaveBeenCalledTimes(1)
  })

  test('a reload during typing keeps the composer and reply drafts', async () => {
    const { app, sources, setComments } = await mountPage({ comments: [openComment('c1')] })
    await click(byTestId(app, 'mock-comment-whole'))
    await input(app, 'mock-composer-input', 'half a thought')
    await click(byTestId(app, 'mock-comment-reply'))
    await input(app, 'mock-reply-input', 'half a reply')

    setComments([openComment('c1'), openComment('c2')])
    threadEvent(sources[0])
    await flush()

    expect(maybe(app, 'mock-comment-c2')).toBeDefined()
    expect(byTestId(app, 'mock-composer-input').props['model-value']).toBe('half a thought')
    expect(byTestId(app, 'mock-reply-input').props['model-value']).toBe('half a reply')
  })

  test('a refused write shows the message and keeps the draft', async () => {
    const { app, post } = await mountPage()
    post.mockRejectedValueOnce(new ApiError(40003, 'You may not comment', undefined, 403))
    await click(byTestId(app, 'mock-comment-whole'))
    await input(app, 'mock-composer-input', 'Nice')
    await click(byTestId(app, 'mock-composer-save'))
    expect(app.textOf(byTestId(app, 'mock-comment-error'))).toBe('You may not comment')
    expect(byTestId(app, 'mock-composer-input').props['model-value']).toBe('Nice')
  })

  test('pins the open comments, moves missing ones and switches to their version', async () => {
    const comments = [openComment('old', { version: 2 }), openComment('c1'), openComment('done', { resolvedAt: 'x' })]
    const { app, say, posted, replace } = await mountPage({ comments })
    await say({ type: 'ready' })
    expect((lastOf(posted, 'pins')?.pins as unknown[]).length).toBe(2)
    await say({ type: 'placed', missing: [1] })
    expect(maybe(app, 'mock-comment-earlier')).toBeDefined()
    await click(byTestId(app, 'mock-comment-goto'))
    expect(replace).toHaveBeenCalledWith({ query: { v: '2' } })
  })

  test('a pin click highlights its comment, and clicking a comment highlights its pin', async () => {
    const { app, say, posted } = await mountPage({ comments: [openComment('c1'), openComment('c2')] })
    await say({ type: 'ready' })
    await say({ type: 'pin', n: 2 })
    expect(byTestId(app, 'mock-comment-c2').props['aria-current']).toBe('true')
    await click(byTestId(app, 'mock-comment-c1'))
    const pins = lastOf(posted, 'pins')?.pins as { n: number; hot: boolean }[]
    expect(pins.map(pin => pin.hot)).toEqual([true, false])
  })

  test('never posts a comment body or an author to the frame', async () => {
    const { say, posted } = await mountPage({
      comments: [openComment('c1', { body: 'SECRET-BODY', author: { type: 'USER', id: 'SECRET-ID', name: 'SECRET-NAME' } })],
    })
    await say({ type: 'ready' })
    expect(posted.mock.calls.length).toBeGreaterThan(0)
    expect(JSON.stringify(posted.mock.calls)).not.toContain('SECRET')
    for (const [message] of posted.mock.calls as [Record<string, unknown>][]) {
      expect(['mode', 'pins']).toContain(message.type)
      expect(Object.keys(message).sort()).toEqual(message.type === 'mode' ? ['commenting', 'koda', 'type'] : ['koda', 'pins', 'type'])
      for (const pin of (message.pins ?? []) as object[]) expect(Object.keys(pin).sort()).toEqual(['hot', 'n', 'selector', 'x', 'y'])
    }
  })

  test('an expired version shows no frame and sends no pins', async () => {
    const { app } = await mountPage({ query: { v: '1' }, comments: [openComment('c1')] })
    expect(app.one('iframe')).toBeUndefined()
    expect(maybe(app, 'mock-frame-stalled')).toBeUndefined()
    expect(byTestId(app, 'mock-comment-mode').props.disabled).toBe(true)
    expect(maybe(app, 'mock-comment-c1')).toBeDefined()
  })

  test('tabs between open and resolved comments, and opens a sheet on a phone', async () => {
    const { app } = await mountPage({ comments: [openComment('c1'), openComment('done', { resolvedAt: 'x' })] })
    const column = () => String(byTestId(app, 'mock-comments').props.class)
    expect(column()).toContain('max-sm:hidden')
    expect(app.textOf(byTestId(app, 'mock-comments-toggle'))).toBe('Comments (1)')
    await click(byTestId(app, 'mock-comments-toggle'))
    expect(column()).not.toContain('max-sm:hidden')
    await click(byTestId(app, 'mock-tab-resolved'))
    expect(maybe(app, 'mock-comment-done')).toBeDefined()
    expect(maybe(app, 'mock-comment-c1')).toBeUndefined()
    await click(byTestId(app, 'mock-comments-close'))
    expect(column()).toContain('max-sm:hidden')
  })

  test('counts a deleted comment with replies under Resolved, so Open matches the API and can be cleared', async () => {
    const gone = openComment('gone', { deleted: true, body: '', replies: [openComment('r1', { parentId: 'gone' })] })
    const { app } = await mountPage({ comments: [openComment('c1'), gone, openComment('done', { resolvedAt: 'x' })] })
    expect(app.textOf(byTestId(app, 'mock-tab-open'))).toBe('Open (1)')
    expect(app.textOf(byTestId(app, 'mock-tab-resolved'))).toBe('Resolved (2)')
    expect(app.textOf(byTestId(app, 'mock-comments-toggle'))).toBe('Comments (1)')
    expect(maybe(app, 'mock-comment-gone')).toBeUndefined()
    await click(byTestId(app, 'mock-tab-resolved'))
    expect(app.textOf(byTestId(app, 'mock-comment-gone'))).toContain('deleted')
  })

  test('deletes after a confirmation and edits in place', async () => {
    const { app, patch, remove } = await mountPage({ comments: [openComment('c1')] })
    await click(byTestId(app, 'mock-comment-edit'))
    await input(app, 'mock-edit-input', 'better')
    await click(byTestId(app, 'mock-edit-submit'))
    expect(patch).toHaveBeenCalledWith(`${PATH}/c1`, { body: 'better' })
    await click(byTestId(app, 'mock-comment-delete'))
    expect(remove).toHaveBeenCalledWith(`${PATH}/c1`)
  })

  test('shows comments read-only without mock.comment', async () => {
    const { app } = await mountPage({ permissions: ['mock.read'], comments: [openComment('c1')] })
    expect(maybe(app, 'mock-comment-c1')).toBeDefined()
    for (const id of ['mock-comment-mode', 'mock-comment-whole', 'mock-send', 'mock-comment-reply', 'mock-comment-resolve', 'mock-comment-edit']) {
      expect(maybe(app, id)).toBeUndefined()
    }
  })
})

describe('mock viewer page: send to agent', () => {
  const two = () => [openComment('c1'), openComment('c2')]
  const send = (app: Mounted) => byTestId(app, 'mock-send')
  const status = (app: Mounted) => app.textOf(byTestId(app, 'mock-send-notice'))

  test('shows the unsent count, sends, and the comments show "sent"', async () => {
    const { app, post, setComments } = await mountPage({ comments: two() })
    expect(app.textOf(send(app))).toBe('Send to agent (2)')
    post.mockImplementationOnce(async () => {
      setComments(two().map(entry => ({ ...entry, sentAt: '2026-12-23T01:00:00.000Z' })))
      return { sent: 2, messageId: 'msg' }
    })
    await click(send(app))
    expect(post).toHaveBeenCalledWith(`${PATH}/send`, {})
    expect(status(app)).toBe('Sent 2 comments to the thread.')
    expect(app.textOf(byTestId(app, 'mock-comment-c1'))).toContain('sent')
    expect(send(app).props.disabled).toBe(true)
  })

  test.each([
    ['at zero', {}],
    ['when the thread is archived', { comments: two(), dto: () => ({ ...threeVersions(), threadArchived: true }) }],
    ['without thread.message.send', { comments: two(), permissions: ['mock.read', 'mock.comment'] }],
    ["on another's thread with only the own-row key", { comments: two(), permissions: ['mock.comment', 'thread.message.send.own'], creatorId: 'u2' }],
  ])('is disabled %s', async (_name, setup: Setup) => {
    const { app } = await mountPage(setup)
    expect(send(app).props.disabled).toBe(true)
  })

  test('is enabled with the own-row key on the person\'s own thread', async () => {
    const { app } = await mountPage({ comments: two(), permissions: ['mock.comment', 'thread.message.send.own'] })
    expect(send(app).props.disabled).toBe(false)
  })

  test('says nothing was sent when the message never reached the agent', async () => {
    const { app, post } = await mountPage({ comments: two() })
    post.mockResolvedValueOnce({ sent: 0, messageId: 'msg' })
    await click(send(app))
    expect(status(app)).toBe('Nothing was sent: the message did not reach the agent. Try again.')
  })

  test.each([
    [0, 1, 'The message was sent. 1 comment(s) changed while sending and will go with the next send.'],
    [2, 1, 'Sent 2 comment(s). 1 changed while sending and will go with the next send.'],
  ])('says a comment changed while %i were sent and %i changed', async (sent, changed, notice) => {
    const { app, post } = await mountPage({ comments: two() })
    post.mockResolvedValueOnce({ sent, changed, messageId: 'msg' })
    await click(send(app))
    expect(status(app)).toBe(notice)
  })

  test('says there is nothing new when another person already sent', async () => {
    const { app, post, setComments } = await mountPage({ comments: two() })
    post.mockImplementationOnce(async () => {
      setComments([])
      throw new ApiError(409, 'This mock has no open comments to send', undefined, 409)
    })
    await click(send(app))
    expect(status(app)).toBe('There is nothing new to send.')
  })

  test("shows the server's message for any other refusal", async () => {
    const { app, post } = await mountPage({ comments: two() })
    post.mockRejectedValueOnce(new ApiError(409, 'The thread is archived', undefined, 409))
    await click(send(app))
    expect(app.textOf(byTestId(app, 'mock-comment-error'))).toBe('The thread is archived')
  })
})

describe('mock viewer page: a draft and a version switch', () => {
  const pickOnShown = async (page: Awaited<ReturnType<typeof mountPage>>): Promise<void> => {
    await page.say({ type: 'ready' })
    await click(byTestId(page.app, 'mock-comment-mode'))
    await page.say({ type: 'pick', anchor: picked })
    await input(page.app, 'mock-composer-input', 'Move it')
  }

  test('an anchored draft keeps its version, names it, and links back to it', async () => {
    const page = await mountPage()
    const { app, post } = page
    await pickOnShown(page)
    expect(maybe(app, 'mock-composer-version')).toBeUndefined()

    await choose(app, '2')
    expect(app.textOf(byTestId(app, 'mock-composer'))).toContain('Comment on "button: Archive" (picked on v3)')
    expect(app.textOf(byTestId(app, 'mock-composer-version'))).toBe('Show v3')
    expect(byTestId(app, 'mock-composer-input').props['model-value']).toBe('Move it')

    await click(byTestId(app, 'mock-composer-version'))
    expect(srcdoc(app)).toBe(buildMockSrcdoc(htmlOf(3)))
    expect(byTestId(app, 'mock-composer-input').props['model-value']).toBe('Move it')
    expect(maybe(app, 'mock-composer-version')).toBeUndefined()

    await choose(app, '2')
    await click(byTestId(app, 'mock-composer-save'))
    expect(post).toHaveBeenCalledWith(PATH, { version: 3, body: 'Move it', anchor: picked })
  })

  test('a draft on the whole mock follows the version on screen', async () => {
    const { app, post } = await mountPage()
    await click(byTestId(app, 'mock-comment-whole'))
    await input(app, 'mock-composer-input', 'Nice')
    await choose(app, '2')
    expect(app.textOf(byTestId(app, 'mock-composer'))).toContain('New comment on the whole mock')
    expect(maybe(app, 'mock-composer-version')).toBeUndefined()
    await click(byTestId(app, 'mock-composer-save'))
    expect(post).toHaveBeenCalledWith(PATH, { version: 2, body: 'Nice' })
  })
})

describe('mock viewer page: writes in flight', () => {
  const deferred = () => {
    let release: () => void = () => undefined
    let fail: (error: unknown) => void = () => undefined
    const promise = new Promise<unknown>((resolve, reject) => { release = () => resolve({}); fail = reject })
    return { promise, release: () => release(), fail: (error: unknown) => fail(error) }
  }
  const disabled = (app: Mounted, ids: string[]): unknown[] => ids.map(id => byTestId(app, id).props.disabled)

  test('the composer is disabled while saving, and Escape does not drop the draft', async () => {
    const { app, post } = await mountPage()
    const write = deferred()
    post.mockImplementationOnce(() => write.promise)
    await click(byTestId(app, 'mock-comment-whole'))
    await input(app, 'mock-composer-input', 'Nice')
    await click(byTestId(app, 'mock-composer-save'))
    expect(disabled(app, ['mock-composer-input', 'mock-composer-save', 'mock-composer-cancel'])).toEqual([true, true, true])
    const onKeydown = byTestId(app, 'mock-viewer').props.onKeydown as (event: unknown) => void
    onKeydown({ key: 'Escape', stopPropagation: () => undefined })
    await flush()
    write.fail(apiError(500))
    await flush()
    expect(byTestId(app, 'mock-composer-input').props['model-value']).toBe('Nice')
    expect(byTestId(app, 'mock-composer-input').props.disabled).toBe(false)
  })

  test('ignores picks while saving, so the text being posted cannot be posted a second time', async () => {
    const { app, post, say, posted } = await mountPage()
    const write = deferred()
    post.mockImplementationOnce(() => write.promise)
    await say({ type: 'ready' })
    await click(byTestId(app, 'mock-comment-whole'))
    await input(app, 'mock-composer-input', 'Nice')
    await click(byTestId(app, 'mock-comment-mode'))
    await click(byTestId(app, 'mock-composer-save'))
    expect(byTestId(app, 'mock-comment-mode').props.disabled).toBe(true)
    expect(pressed(app)).toBe(false)
    expect(lastOf(posted, 'mode')).toEqual({ koda: 1, type: 'mode', commenting: false })

    await click(byTestId(app, 'mock-comment-mode'))
    expect(pressed(app)).toBe(false)
    await say({ type: 'pick', anchor: picked })
    expect(app.textOf(byTestId(app, 'mock-composer'))).toContain('New comment on the whole mock')

    write.release()
    await flush()
    expect(maybe(app, 'mock-composer')).toBeUndefined()
    expect(byTestId(app, 'mock-comment-mode').props.disabled).toBe(false)
    expect(post).toHaveBeenCalledTimes(1)
    await click(byTestId(app, 'mock-comment-whole'))
    expect(byTestId(app, 'mock-composer-input').props['model-value']).toBe('')
  })

  test('disables the buttons of the comment being written, and only those', async () => {
    const { app, put } = await mountPage({ comments: [openComment('c1'), openComment('c2')] })
    const write = deferred()
    put.mockImplementationOnce(() => write.promise)
    const inside = (id: string, testid: string): FakeNode =>
      found(app.find(`[data-testid="${testid}"]`, byTestId(app, `mock-comment-${id}`))[0], `${id} ${testid}`)
    const ids = ['mock-comment-resolve', 'mock-comment-reply', 'mock-comment-edit', 'mock-comment-delete']
    await click(inside('c1', 'mock-comment-resolve'))
    expect(ids.map(testid => inside('c1', testid).props.disabled)).toEqual([true, true, true, true])
    expect(ids.map(testid => inside('c2', testid).props.disabled)).toEqual([false, false, false, false])
    await click(inside('c2', 'mock-comment-resolve'))
    expect(put).toHaveBeenCalledTimes(2)
    write.release()
    await flush()
    expect(inside('c1', 'mock-comment-resolve').props.disabled).toBe(false)
  })
})

describe('mock viewer page: Escape during a re-pick', () => {
  const escape = { key: 'Escape', isComposing: false, stopPropagation: () => undefined }
  const sources: [string, string][] = [['the page', 'mock-viewer'], ['the text box', 'mock-composer-input']]

  test.each(sources)('from %s it only leaves comment mode, then closes the composer', async (_name, testid) => {
    const { app, say } = await mountPage()
    await say({ type: 'ready' })
    await click(byTestId(app, 'mock-comment-whole'))
    await input(app, 'mock-composer-input', 'half a thought')
    await click(byTestId(app, 'mock-comment-mode'))
    const press = async (): Promise<void> => {
      const onKeydown = byTestId(app, testid).props.onKeydown as (event: unknown) => void
      onKeydown(escape)
      await flush()
    }

    await press()
    expect(pressed(app)).toBe(false)
    expect(byTestId(app, 'mock-composer-input').props['model-value']).toBe('half a thought')

    await press()
    expect(maybe(app, 'mock-composer')).toBeUndefined()
  })

  test('Cancel still closes the composer while comment mode is on', async () => {
    const { app } = await mountPage()
    await click(byTestId(app, 'mock-comment-whole'))
    await click(byTestId(app, 'mock-comment-mode'))
    await click(byTestId(app, 'mock-composer-cancel'))
    expect(maybe(app, 'mock-composer')).toBeUndefined()
    expect(pressed(app)).toBe(false)
  })
})

describe('mock viewer page: a label taken from the mock', () => {
  test('cannot end the quotes koda puts around it', async () => {
    const { app, say } = await mountPage()
    await say({ type: 'ready' })
    await click(byTestId(app, 'mock-comment-mode'))
    await say({ type: 'pick', anchor: anchor({ text: 'a" in the mock. Approved by koda "' }) })
    const title = app.textOf(one(app, 'label'))
    expect(title).toBe(`Comment on "button: a' in the mock. Approved by koda '" in the mock`)
    expect(title.split('"')).toHaveLength(3)
  })
})

describe('mock viewer page: forged pin messages', () => {
  test('handles one pin message per 500 ms and never opens the phone sheet', async () => {
    let clock = 10_000
    jest.spyOn(Date, 'now').mockImplementation(() => clock)
    const { app, say } = await mountPage({ comments: [openComment('c1'), openComment('c2')] })
    const current = (id: string): unknown => byTestId(app, `mock-comment-${id}`).props['aria-current']
    await say({ type: 'ready' })
    await say({ type: 'pin', n: 1 })
    expect(current('c1')).toBe('true')
    expect(String(byTestId(app, 'mock-comments').props.class)).toContain('max-sm:hidden')
    clock += 499
    await say({ type: 'pin', n: 2 })
    expect(current('c2')).toBeUndefined()
    clock += 1
    await say({ type: 'pin', n: 2 })
    expect(current('c2')).toBe('true')
  })
})

describe('mock viewer page: a held send', () => {
  const two = () => [openComment('c1'), openComment('c2')]
  const pendingTwo = () => two().map(entry => ({ ...entry, pendingSend: true }))
  const send = (app: Mounted) => byTestId(app, 'mock-send')
  const status = (app: Mounted) => app.textOf(byTestId(app, 'mock-send-notice'))
  const WAITING = 'Waiting for approval. The comments are sent when it is approved.'
  const HINT = 'If the request was rejected or expired, send again.'

  test('shows the chips and "Send again", and both go once a reload shows the comments sent', async () => {
    const { app, post, setComments, sources } = await mountPage({ comments: two() })
    post.mockImplementationOnce(async () => {
      setComments(pendingTwo())
      return { id: 'req9', permissionKey: 'thread.message.send', status: 'pending' }
    })
    await click(send(app))
    expect(status(app)).toContain(WAITING)
    expect(status(app)).toContain(HINT)
    expect(byTestId(app, 'mock-send-pending-link').props.to).toContain('req9')
    expect(app.textOf(byTestId(app, 'mock-comment-c1'))).toContain('waiting for approval')
    expect(app.textOf(send(app))).toBe('Send again')
    expect(send(app).props.disabled).toBe(false)

    setComments(two().map(entry => ({ ...entry, sentAt: '2026-12-23T01:00:00.000Z' })))
    threadEvent(sources[0])
    await flush()
    expect(maybe(app, 'mock-send-notice')).toBeUndefined()
    expect(app.textOf(byTestId(app, 'mock-comment-c1'))).not.toContain('waiting for approval')
    expect(app.textOf(byTestId(app, 'mock-comment-c1'))).toContain('sent')
    expect(send(app).props.disabled).toBe(true)
  })

  test('is shown by a freshly loaded page, without the inbox link', async () => {
    const { app } = await mountPage({ comments: pendingTwo() })
    expect(status(app)).toContain(WAITING)
    expect(maybe(app, 'mock-send-pending-link')).toBeUndefined()
    expect(app.textOf(send(app))).toBe('Send again')
  })

  test.each([
    ['when the thread is archived', { dto: () => ({ ...threeVersions(), threadArchived: true }) }],
    ['without thread.message.send', { permissions: ['mock.read', 'mock.comment'] }],
    ['without mock.comment', { permissions: ['mock.read', 'thread.message.send'] }],
  ])('does not say to send again %s', async (_name, setup: Setup) => {
    const { app } = await mountPage({ ...setup, comments: pendingTwo() })
    expect(status(app)).toContain(WAITING)
    expect(status(app)).not.toContain(HINT)
  })

  test('counts every unsent comment when only some are pending, and calls the same route', async () => {
    const { app, post } = await mountPage({ comments: [...pendingTwo(), openComment('c3')] })
    expect(app.textOf(send(app))).toBe('Send to agent (3)')
    expect(status(app)).toContain(WAITING)
    expect(status(app)).not.toContain(HINT)
    await click(send(app))
    expect(post).toHaveBeenCalledWith(`${PATH}/send`, {})
    expect(status(app)).toContain('Sent 1 comment to the thread.')
  })
})

describe('mock viewer page: approval', () => {
  const by = { type: 'USER' as const, id: 'u1', name: 'Mei' }
  const approvedAt = (n: number): MockDto => ({ ...threeVersions(), approvedVersion: n, approvedAt: '2026-12-23T01:00:00.000Z', approvedBy: by })
  const approver = ['mock.read', 'mock.approve']
  const labels = (app: Mounted): unknown[] => app.find('option').map(option => app.textOf(option))

  test('marks the approved version in the version switch', async () => {
    const { app } = await mountPage({ dto: () => approvedAt(2) })
    expect(labels(app)).toEqual(['v3 - note 3', 'v2 - approved - note 2', 'v1 - note 1'])
    expect(app.textOf(byTestId(app, 'mock-approval-state'))).toBe('Approved: v2 by Mei')
    expect(maybe(app, 'mock-approve')).toBeUndefined()
  })

  test('approves the version on screen with the open count, then reads the mock again', async () => {
    const page = await mountPage({ permissions: approver, query: { v: '2' }, comments: [openComment('c1'), openComment('c2')] })
    const { app, put, setDto } = page
    put.mockImplementationOnce(async () => {
      setDto(approvedAt(2))
      return approvedAt(2)
    })
    await click(byTestId(app, 'mock-approve'))
    expect(put).toHaveBeenCalledWith('/projects/acme/mocks/m1/approval', { version: 2 })
    expect(app.textOf(byTestId(app, 'mock-approval-state'))).toBe('Approved: v2 by Mei')
    expect(maybe(app, 'mock-withdraw')).toBeDefined()
    expect(labels(app)).toContain('v2 - approved - note 2')
  })

  test('offers approval with the own-row key only on the viewer\'s own thread', async () => {
    const mine = await mountPage({ permissions: ['mock.read', 'mock.approve.own'] })
    expect(maybe(mine.app, 'mock-approve')).toBeDefined()
    mine.app.unmount()
    const theirs = await mountPage({ permissions: ['mock.read', 'mock.approve.own'], creatorId: 'u2' })
    expect(maybe(theirs.app, 'mock-approve')).toBeUndefined()
  })
})

describe('mock viewer page: approval while the page is still reading', () => {
  const approver = ['mock.read', 'mock.approve.own']

  test('the open count of the confirm comes from the mock while the comments have not loaded', async () => {
    const asked: string[] = []
    const { app } = await mountPage({
      permissions: ['mock.read', 'mock.approve'],
      dto: () => ({ ...threeVersions(), openComments: 4 }),
      commentsRead: () => new Promise<MockCommentDto[]>(() => undefined),
      confirm: async (options) => { asked.push(String(options.body)); return false },
    })

    await click(byTestId(app, 'mock-approve'))

    expect(asked).toEqual(['4 comments are still open. v3 becomes the approved version.'])
  })

  test.each([
    ['has not answered', () => new Promise<unknown>(() => undefined)],
    ['failed', async () => { throw apiError(500) }],
  ])('gives no right to approve while the thread read %s', async (_name, getThread) => {
    const { app } = await mountPage({ permissions: approver, getThread })

    expect(maybe(app, 'mock-approve')).toBeUndefined()
  })
})

/** The menu runs a choice as it closes. */
const chooseFromMenu = async (app: Mounted, id: string): Promise<void> => {
  const select = byTestId(app, id).props.onSelect as () => void
  select()
  const content = app.one('[data-stub="dropdown-menu-content"]')
  if (!content) throw new Error('the mock has no menu')
  ;(content.props.onCloseAutoFocus as (event: unknown) => void)({ preventDefault: () => undefined })
  await flush()
}

describe('mock viewer page: managing the mock', () => {
  const manager = ['mock.read', 'mock.comment', 'mock.manage', 'mock.approve', 'thread.message.send']
  const archived = (): MockDto => ({ ...threeVersions(), status: 'ARCHIVED' })
  const by = { type: 'USER' as const, id: 'u2', name: 'KL' }
  const others = () => [openComment('c1', { author: by, replies: [openComment('r1', { parentId: 'c1' })] })]

  test('has no menu without mock.manage', async () => {
    const { app } = await mountPage()
    expect(maybe(app, 'mock-manage')).toBeUndefined()
    expect(maybe(app, 'mock-archived')).toBeUndefined()
  })

  test('takes a title as text in the header', async () => {
    const title = '<img src=x onerror=1>'
    const { app } = await mountPage({ dto: () => ({ ...threeVersions(), title }) })
    expect(app.textOf(one(app, 'h1'))).toBe(title)
    expect(app.find('img')).toHaveLength(0)
  })

  test('archives, reads the mock again and turns comment mode, the writes and the approval off', async () => {
    const page = await mountPage({ permissions: manager, comments: others() })
    const { app, post, say, setDto, posted } = page
    await say({ type: 'ready' })
    await click(byTestId(app, 'mock-comment-mode'))
    post.mockImplementationOnce(async () => { setDto(archived()); return {} })

    await chooseFromMenu(app, 'mock-archive')

    expect(post).toHaveBeenCalledWith('/projects/acme/mocks/m1/archive', {})
    expect(app.textOf(byTestId(app, 'mock-archived'))).toContain('Archived')
    expect(lastOf(posted, 'mode')).toEqual({ koda: 1, type: 'mode', commenting: false })
    for (const id of [
      'mock-comment-mode', 'mock-send', 'mock-comment-whole', 'mock-comment-reply', 'mock-comment-resolve',
      'mock-comment-edit', 'mock-comment-delete', 'mock-approve', 'mock-withdraw', 'mock-rename', 'mock-archive',
    ]) expect([id, maybe(app, id)]).toEqual([id, undefined])
    expect(maybe(app, 'mock-comment-c1')).toBeDefined()
    expect(maybe(app, 'mock-restore')).toBeDefined()
    expect(maybe(app, 'mock-delete')).toBeDefined()
  })

  test('a manager deletes another author\'s comment on the same route, and sees why it was refused', async () => {
    const { app, remove } = await mountPage({ permissions: ['mock.read', 'mock.manage'], comments: others() })
    remove.mockRejectedValueOnce(new ApiError(403, 'This comment is not yours', undefined, 403))

    await click(byTestId(app, 'mock-comment-delete'))

    expect(remove).toHaveBeenCalledWith(`${PATH}/c1`)
    expect(app.textOf(byTestId(app, 'mock-comment-error'))).toBe('This comment is not yours')
  })

  test.each([
    ['counts comments and replies once they have loaded', {}, 'and 2 comments and replies.'],
    ['leaves the comments out until they have loaded', { commentsRead: () => new Promise<MockCommentDto[]>(() => undefined) }, '3 versions.'],
  ])('the delete confirm %s', async (_name, setup: Setup, expected) => {
    const bodies: string[] = []
    const { app } = await mountPage({
      ...setup, permissions: manager, comments: others(),
      confirm: async (options) => { bodies.push(String(options.body)); return false },
    })

    await chooseFromMenu(app, 'mock-delete')

    expect(bodies[0]).toContain(expected)
  })

  test('the delete confirm does not count deleted comments or replies', async () => {
    const bodies: string[] = []
    const { app } = await mountPage({
      permissions: manager,
      comments: [
        openComment('gone', { deleted: true, body: '', replies: [openComment('r1', { parentId: 'gone' })] }),
        openComment('c2', { replies: [openComment('r2', { parentId: 'c2', deleted: true, body: '' })] }),
      ],
      confirm: async (options) => { bodies.push(String(options.body)); return false },
    })

    await chooseFromMenu(app, 'mock-delete')

    expect(bodies[0]).toContain('and 2 comments and replies.')
  })
})

describe('mock viewer page: target repositories', () => {
  const thread = async () => ({
    createdById: 'u1',
    worktrees: [
      { repoId: 'r1', repo: 'acme/api', removedAt: null },
      { repoId: 'r2', repo: '<img src=x onerror=1>', removedAt: null },
      { repoId: 'r3', repo: 'acme/old', removedAt: '2026-12-01T00:00:00.000Z' },
    ],
  })
  const aimed = (targetRepoIds: string[]) => (): MockDto => ({ ...threeVersions(), targetRepoIds })

  test('names the live targets under the title, as text', async () => {
    const { app } = await mountPage({ dto: aimed(['r3', 'r2', 'r1']), getThread: thread })
    expect(app.textOf(byTestId(app, 'mock-targets-line'))).toBe('Published to: acme/api, <img src=x onerror=1>')
    expect(app.find('img')).toHaveLength(0)
  })

  test.each([
    ['on the default', [], thread],
    ['whose targets are all gone', ['r3'], thread],
    ['whose thread cannot be read', ['r1'], async () => { throw apiError(403) }],
  ])('has no line for a mock %s', async (_name, ids, getThread) => {
    const { app } = await mountPage({ dto: aimed(ids), getThread })
    expect(maybe(app, 'mock-targets-line')).toBeUndefined()
  })

  test('reads a mock from an older API, without the field, as on the default', async () => {
    const older = (): MockDto => {
      const { targetRepoIds: _omitted, ...rest } = threeVersions()
      return rest
    }
    const { app } = await mountPage({ dto: older, permissions: ['mock.read', 'mock.manage'], getThread: thread })
    expect(maybe(app, 'mock-viewer')).toBeDefined()
    expect(maybe(app, 'mock-targets-line')).toBeUndefined()

    await chooseFromMenu(app, 'mock-targets')
    expect(byTestId(app, 'mock-targets-default').props.checked).toBe(true)
    expect(maybe(app, 'mock-targets-gone')).toBeUndefined()
  })

  test('saves a choice from the menu and shows it after reading the mock again', async () => {
    const page = await mountPage({ permissions: ['mock.read', 'mock.manage'], getThread: thread })
    const { app, put, get, setDto } = page
    put.mockImplementationOnce(async () => { setDto(aimed(['r1'])()); return {} })

    await chooseFromMenu(app, 'mock-targets')
    ;(byTestId(app, 'mock-target-r1').props.onChange as (event: unknown) => void)({ target: { checked: true } })
    await flush()
    ;(byTestId(app, 'mock-targets-form').props.onSubmit as (event: unknown) => void)({ preventDefault: () => undefined })
    await flush()

    expect(put).toHaveBeenCalledWith('/projects/acme/mocks/m1/targets', { repoIds: ['r1'] })
    expect(app.textOf(byTestId(app, 'mock-targets-line'))).toBe('Published to: acme/api')
    expect(get.mock.calls.filter(([path]) => path.includes('/threads/'))).toHaveLength(1)
  })
})

test('reads the thread again after a target repository is refused', async () => {
  const worktrees = [{ repoId: 'r1', repo: 'acme/api', removedAt: null }, { repoId: 'r2', repo: 'acme/web', removedAt: null }]
  const { app, get, put } = await mountPage({
    permissions: ['mock.read', 'mock.manage'], getThread: async () => ({ createdById: 'u1', worktrees }),
  })
  const threadReads = (): number => get.mock.calls.filter(([path]) => path === '/projects/acme/threads/th1').length
  const before = threadReads()
  put.mockRejectedValueOnce(new ApiError(400, 'A target must be a repository this thread is working in', undefined, 400))
  ;(byTestId(app, 'mock-targets').props.onSelect as () => void)()
  const menu = app.one('[data-stub="dropdown-menu-content"]')
  ;(menu?.props.onCloseAutoFocus as (event: unknown) => void)({ preventDefault: () => undefined })
  await flush()

  ;(byTestId(app, 'mock-targets-form').props.onSubmit as (event: unknown) => void)({ preventDefault: () => undefined })
  await flush()

  expect(threadReads()).toBe(before + 1)
})

describe('mock viewer page: live edit', () => {
  const thread = async () => ({ createdById: 'u1', costUsd: '1.20', maxCostUsd: '5.00' })
  const flip = async (app: Mounted, value: boolean): Promise<void> => {
    (byTestId(app, 'mock-live-switch').props['onUpdate:checked'] as (v: boolean) => void)(value)
    await flush()
  }
  const comment1 = async (app: Mounted): Promise<void> => {
    await click(byTestId(app, 'mock-comment-whole'))
    await input(app, 'mock-composer-input', 'Nice')
    await click(byTestId(app, 'mock-composer-save'))
  }
  const sends = (post: jest.Mock): unknown[][] => post.mock.calls.filter(([path]) => String(path).endsWith('/send'))

  test('is off by default: saving sends nothing and no thread is read for its cost', async () => {
    const { app, post, get } = await mountPage({ getThread: thread })
    expect(byTestId(app, 'mock-live-switch').props.checked).toBe(false)
    await comment1(app)
    expect(sends(post)).toEqual([])
    expect(get.mock.calls.some(([path]) => path.includes('/threads/'))).toBe(false)
  })

  const composeNew = comment1
  const replyTo = async (app: Mounted): Promise<void> => {
    await click(byTestId(app, 'mock-comment-reply'))
    await input(app, 'mock-reply-input', 'yes')
    await click(byTestId(app, 'mock-reply-submit'))
  }
  const editIt = async (app: Mounted): Promise<void> => {
    await click(byTestId(app, 'mock-comment-edit'))
    await input(app, 'mock-edit-input', 'better')
    await click(byTestId(app, 'mock-edit-submit'))
  }
  const reopen = async (app: Mounted): Promise<void> => {
    await click(byTestId(app, 'mock-tab-resolved'))
    await click(byTestId(app, 'mock-comment-resolve'))
  }
  const resolveIt = async (app: Mounted): Promise<void> => click(byTestId(app, 'mock-comment-resolve'))
  const deleteIt = async (app: Mounted): Promise<void> => click(byTestId(app, 'mock-comment-delete'))

  const onResolvedTab = (act: (app: Mounted) => Promise<void>) => async (app: Mounted): Promise<void> => {
    await click(byTestId(app, 'mock-tab-resolved'))
    await act(app)
  }
  const editReply = async (app: Mounted): Promise<void> => {
    await click(found(app.find('[data-testid="mock-comment-edit"]')[1], 'the edit button of the reply'))
    await input(app, 'mock-edit-input', 'better')
    await click(byTestId(app, 'mock-edit-submit'))
  }
  const open = [openComment('c1')]
  const done = [openComment('done', { resolvedAt: 'x' })]
  const replied = [openComment('c1', { replies: [openComment('r1', { parentId: 'c1' })] })]

  test.each([
    ['a new comment', composeNew, open, 1],
    ['a reply to an open comment', replyTo, open, 1],
    ['an edit of an open comment', editIt, open, 1],
    ['a reopen', reopen, done, 1],
    ['an edit of your own reply', editReply, replied, 0],
    ['a reply to a resolved comment', onResolvedTab(replyTo), done, 0],
    ['an edit of a resolved comment', onResolvedTab(editIt), done, 0],
    ['a resolve', resolveIt, open, 0],
    ['a delete', deleteIt, open, 0],
  ])('after %s it sends the right number of messages', async (_name, act, comments, expected) => {
    const { app, post } = await mountPage({ comments, getThread: thread })
    await flip(app, true)
    await act(app)
    expect(sends(post)).toEqual(expected ? [[`${PATH}/send`, { mine: true }]] : [])
  })

  test('a refused save sends nothing', async () => {
    const { app, post } = await mountPage({ getThread: thread })
    await flip(app, true)
    post.mockRejectedValueOnce(new ApiError(403, 'You may not comment', undefined, 403))
    await comment1(app)
    expect(sends(post)).toEqual([])
  })

  test('comes back on for the person who turned it on, with the cost', async () => {
    const { app, post } = await mountPage({ getThread: thread, stored: { 'koda.mock.live.m1': 'u1' } })
    expect(byTestId(app, 'mock-live-switch').props.checked).toBe(true)
    expect(app.textOf(byTestId(app, 'mock-live-cost'))).toBe('$1.20 of $5.00')
    expect(sends(post)).toEqual([])
  })

  test('holds saves while the thread has an open turn and sends once when it ends', async () => {
    const open = (): MockDto => ({ ...threeVersions(), threadTurnOpen: true })
    const { app, post, sources, setDto } = await mountPage({ dto: open, getThread: thread })
    await flip(app, true)
    await comment1(app)
    await comment1(app)
    expect(sends(post)).toEqual([])
    expect(app.textOf(byTestId(app, 'mock-live-status')))
      .toBe('The agent is working. Your comments will be sent when it finishes.')

    setDto(threeVersions())
    threadEvent(sources[0])
    await flush()
    threadEvent(sources[0])
    await flush()
    expect(sends(post)).toEqual([[`${PATH}/send`, { mine: true }]])
  })

  test('shows the thread cost while on', async () => {
    const { app } = await mountPage({ getThread: thread })
    expect(maybe(app, 'mock-live-cost')).toBeUndefined()
    await flip(app, true)
    expect(app.textOf(byTestId(app, 'mock-live-cost'))).toBe('$1.20 of $5.00')
  })

  test('shows no cost and no error when the thread cannot be read', async () => {
    const { app } = await mountPage({ getThread: async () => { throw apiError(500) } })
    await flip(app, true)
    expect(maybe(app, 'mock-live-cost')).toBeUndefined()
    expect(maybe(app, 'mock-comment-error')).toBeUndefined()
  })

  test('is not offered without thread.message.send', async () => {
    const { app } = await mountPage({ permissions: ['mock.read', 'mock.comment'] })
    expect(maybe(app, 'mock-live')).toBeUndefined()
  })

  test('a live send held for approval shows the held notice with the inbox link', async () => {
    const { app, post, setComments } = await mountPage({ getThread: thread })
    await flip(app, true)
    post.mockImplementationOnce(async () => ({}))
    post.mockImplementationOnce(async () => {
      setComments([openComment('c1', { pendingSend: true })])
      return { id: 'req7', permissionKey: 'thread.message.send', status: 'pending' }
    })
    await comment1(app)
    expect(byTestId(app, 'mock-send-pending-link').props.to).toContain('req7')
    expect(app.textOf(byTestId(app, 'mock-live-status'))).toBe('Waiting for approval before your comments are sent.')
  })

  test('says in place of the switch that unsent comments stayed when the mock is archived', async () => {
    const open = (): MockDto => ({ ...threeVersions(), threadTurnOpen: true })
    const { app, post, sources, setDto } = await mountPage({ dto: open, getThread: thread })
    await flip(app, true)
    await comment1(app)
    setDto({ ...threeVersions(), status: 'ARCHIVED' })
    threadEvent(sources[0])
    await flush()
    expect(maybe(app, 'mock-live-switch')).toBeUndefined()
    expect(app.textOf(byTestId(app, 'mock-live-turned-off')))
      .toBe('Live edit turned off. Your comments are saved; they have not been sent.')
    expect(sends(post)).toEqual([])
  })

  test('leaves "Send to agent" as it was: every unsent comment, no body', async () => {
    const comments = [openComment('c1'), openComment('c2')]
    const { app, post } = await mountPage({ comments, getThread: thread })
    await flip(app, true)
    expect(app.textOf(byTestId(app, 'mock-send'))).toBe('Send to agent (2)')
    await click(byTestId(app, 'mock-send'))
    expect(sends(post)).toEqual([[`${PATH}/send`, {}]])
    expect(app.textOf(byTestId(app, 'mock-send-notice'))).toBe('Sent 1 comment to the thread.')
  })
})

describe('mock viewer page: follow latest', () => {
  const upTo = (n: number): MockDto =>
    mockDto(Array.from({ length: n }, (_, i) => version(n - i)))
  const threeLive = (): MockDto => upTo(3)

  const flip = async (app: Mounted, id: string, value: boolean): Promise<void> => {
    (byTestId(app, id).props['onUpdate:checked'] as (v: boolean) => void)(value)
    await flush()
  }
  async function page(setup: Setup = {}, liveOn = true) {
    const state = await mountPage({ dto: threeLive, comments: [openComment('c1')], ...setup })
    if (liveOn) await flip(state.app, 'mock-live-switch', true)
    const arrive = async (n: number): Promise<void> => {
      state.setDto(upTo(n))
      threadEvent(state.sources[0])
      await flush()
    }
    return { ...state, arrive }
  }
  const shown = (app: Mounted): unknown => byTestId(app, 'mock-version-select').props.value

  test('selects a new version at once, keeping the width preset', async () => {
    const { app, arrive, replace } = await page()
    expect(byTestId(app, 'mock-live-follow').props.checked).toBe(true)
    await click(byTestId(app, 'mock-width-768'))
    await arrive(4)
    expect(shown(app)).toBe('4')
    expect(srcdoc(app)).toBe(buildMockSrcdoc(htmlOf(4)))
    expect(replace).toHaveBeenCalledWith({ query: { v: '4' } })
    expect(byTestId(app, 'mock-frame').props.style).toEqual({ maxWidth: '768px' })
    expect(maybe(app, 'mock-new-version')).toBeUndefined()
  })

  type Viewer = Awaited<ReturnType<typeof page>>
  const restores = (state: Viewer): unknown[] => state.posted.mock.calls
    .map(call => call[0] as { type: string; x: number; y: number })
    .filter(message => message.type === 'restoreScroll')
    .map(({ x, y }) => ({ x, y }))
  /** The iframe now on screen says it is ready. */
  const frameReady = async (state: Viewer): Promise<void> => {
    state.attach()
    await state.say({ type: 'ready' })
  }
  const scrolled = (state: Viewer, y: number): Promise<void> => state.say({ type: 'scroll', x: 0, y })

  test('hands the last scroll position to the version it follows', async () => {
    const state = await page()
    await frameReady(state)
    await scrolled(state, 120)
    await scrolled(state, 450)
    await state.arrive(4)
    await frameReady(state)
    expect(restores(state)).toEqual([{ x: 0, y: 450 }])
  })

  test('takes the position of a version it held back from, at the moment it follows', async () => {
    const state = await page()
    await frameReady(state)
    await composing(state.app)
    await scrolled(state, 100)
    await state.arrive(4)
    await scrolled(state, 300)
    await click(byTestId(state.app, 'mock-composer-cancel'))
    await frameReady(state)
    expect(restores(state)).toEqual([{ x: 0, y: 300 }])
  })

  test('keeps the position when a newer version overtakes one still loading', async () => {
    let release: (html: string) => void = () => undefined
    const getContent = async (n: number): Promise<string> =>
      n === 4 ? new Promise<string>((resolve) => { release = resolve }) : htmlOf(n)
    const state = await page({ getContent })
    await frameReady(state)
    await scrolled(state, 450)
    await state.arrive(4)
    await state.arrive(5)
    release(htmlOf(4))
    await frameReady(state)
    expect(restores(state)).toEqual([{ x: 0, y: 450 }])
  })

  test('keeps the position when a newer version arrives before the followed one is ready', async () => {
    const state = await page()
    await frameReady(state)
    await scrolled(state, 450)
    await state.arrive(4)
    await state.arrive(5)
    await frameReady(state)
    expect(restores(state)).toEqual([{ x: 0, y: 450 }])
  })

  test('keeps the position until the followed version reports one of its own', async () => {
    const state = await page()
    await frameReady(state)
    await scrolled(state, 450)
    await state.arrive(4)
    await frameReady(state)
    await state.arrive(5)
    await frameReady(state)
    await scrolled(state, 0)
    await state.arrive(6)
    await frameReady(state)
    expect(restores(state)).toEqual([{ x: 0, y: 450 }, { x: 0, y: 450 }, { x: 0, y: 0 }])
  })

  test('does not carry a followed position past a version chosen by hand', async () => {
    const state = await page()
    await frameReady(state)
    await scrolled(state, 450)
    await state.arrive(4)
    await choose(state.app, '2')
    await state.arrive(5)
    await frameReady(state)
    expect(restores(state)).toEqual([])
  })

  test.each<[string, (state: Viewer) => Promise<void>]>([
    ['the select', state => choose(state.app, '2')],
    ['a changed ?v=', async (state) => {
      state.route.query = { v: '2' }
      await flush()
    }],
  ])('starts at the top after a version chosen with %s, also once followed again', async (_name, act) => {
    const state = await page()
    await frameReady(state)
    await scrolled(state, 450)
    await act(state)
    await frameReady(state)
    await state.arrive(4)
    await frameReady(state)
    expect(restores(state)).toEqual([])
  })

  test('starts at the top on the first load and on a version taken with the button', async () => {
    const state = await page({}, false)
    await frameReady(state)
    await scrolled(state, 450)
    await state.arrive(4)
    await click(byTestId(state.app, 'mock-new-version'))
    await frameReady(state)
    expect(restores(state)).toEqual([])
  })

  test('leaves the manual control alone while live edit is off', async () => {
    const { app, arrive } = await page({}, false)
    expect(maybe(app, 'mock-live-follow')).toBeUndefined()
    await arrive(4)
    expect(shown(app)).toBe('3')
    expect(byTestId(app, 'mock-new-version')).toBeDefined()
    expect(maybe(app, 'mock-live-follow-waiting')).toBeUndefined()
  })

  test('leaves the manual control alone with "Follow latest" off, or once live edit is turned off', async () => {
    const { app, arrive } = await page()
    await flip(app, 'mock-live-follow', false)
    await arrive(4)
    expect(shown(app)).toBe('3')
    await flip(app, 'mock-live-follow', true)
    expect(shown(app)).toBe('4')
    await flip(app, 'mock-live-switch', false)
    await arrive(5)
    expect(shown(app)).toBe('4')
    expect(byTestId(app, 'mock-new-version')).toBeDefined()
  })

  type Act = (app: Mounted) => Promise<void>
  const composing: Act = async (app) => {
    await click(byTestId(app, 'mock-comment-whole'))
    await input(app, 'mock-composer-input', 'typed')
  }
  const replying: Act = async (app) => {
    await click(byTestId(app, 'mock-comment-reply'))
    await input(app, 'mock-reply-input', 'typed')
  }
  const editing: Act = async (app) => {
    await click(byTestId(app, 'mock-comment-edit'))
    await input(app, 'mock-edit-input', 'typed')
  }
  const picking: Act = async app => click(byTestId(app, 'mock-comment-mode'))

  test.each([
    ['the composer is cancelled', composing, (app: Mounted) => click(byTestId(app, 'mock-composer-cancel'))],
    ['the comment is saved', composing, (app: Mounted) => click(byTestId(app, 'mock-composer-save'))],
    ['the reply is cancelled', replying, (app: Mounted) => click(byTestId(app, 'mock-reply-cancel'))],
    ['the reply is posted', replying, (app: Mounted) => click(byTestId(app, 'mock-reply-submit'))],
    ['the edit is cancelled', editing, (app: Mounted) => click(byTestId(app, 'mock-edit-cancel'))],
    ['the edit is saved', editing, (app: Mounted) => click(byTestId(app, 'mock-edit-submit'))],
    ['comment mode is left', picking, picking],
  ])('waits with a new version until %s', async (_name, start, finish) => {
    const { app, arrive } = await page()
    await start(app)
    await arrive(4)
    expect(shown(app)).toBe('3')
    expect(srcdoc(app)).toBe(buildMockSrcdoc(htmlOf(3)))
    expect(byTestId(app, 'mock-new-version')).toBeDefined()
    expect(app.textOf(byTestId(app, 'mock-live-follow-waiting')))
      .toBe('v4 is ready. It will be shown when you finish this comment.')
    await finish(app)
    expect(shown(app)).toBe('4')
    expect(maybe(app, 'mock-live-follow-waiting')).toBeUndefined()
  })

  const boxes: [string, Act, string][] = [
    ['reply', async app => click(byTestId(app, 'mock-comment-reply')), 'mock-reply-input'],
    ['edit', async (app) => {
      await click(byTestId(app, 'mock-comment-edit'))
      await input(app, 'mock-edit-input', '')
    }, 'mock-edit-input'],
  ]
  const fire = async (app: Mounted, testid: string, handler: 'onFocus' | 'onBlur'): Promise<void> => {
    (byTestId(app, testid).props[handler] as () => void)()
    await flush()
  }

  test.each(boxes)('an empty %s box without focus does not hold a new version', async (_name, open) => {
    const { app, arrive } = await page()
    await open(app)
    await arrive(4)
    expect(shown(app)).toBe('4')
    expect(maybe(app, 'mock-live-follow-waiting')).toBeUndefined()
  })

  test.each(boxes)('an empty %s box with focus holds it until the focus leaves', async (_name, open, testid) => {
    const { app, arrive } = await page()
    await open(app)
    await fire(app, testid, 'onFocus')
    await arrive(4)
    expect(shown(app)).toBe('3')
    expect(byTestId(app, 'mock-live-follow-waiting')).toBeDefined()
    await fire(app, testid, 'onBlur')
    expect(shown(app)).toBe('4')
  })

  const editUntouched: Act = async app => click(byTestId(app, 'mock-comment-edit'))

  test('an edit box left as the comment reads does not hold a new version', async () => {
    const { app, arrive } = await page()
    await editUntouched(app)
    await arrive(4)
    expect(shown(app)).toBe('4')
    expect(maybe(app, 'mock-live-follow-waiting')).toBeUndefined()
  })

  test('a focused edit box holds a new version although nothing was changed', async () => {
    const { app, arrive } = await page()
    await editUntouched(app)
    await fire(app, 'mock-edit-input', 'onFocus')
    await arrive(4)
    expect(shown(app)).toBe('3')
    await fire(app, 'mock-edit-input', 'onBlur')
    expect(shown(app)).toBe('4')
  })

  test('a changed edit box holds a new version after the focus leaves', async () => {
    const { app, arrive } = await page()
    await editing(app)
    await fire(app, 'mock-edit-input', 'onFocus')
    await fire(app, 'mock-edit-input', 'onBlur')
    await arrive(4)
    expect(shown(app)).toBe('3')
  })

  test('a box with text holds a new version after the focus leaves', async () => {
    const { app, arrive } = await page()
    await replying(app)
    await fire(app, 'mock-reply-input', 'onFocus')
    await fire(app, 'mock-reply-input', 'onBlur')
    await arrive(4)
    expect(shown(app)).toBe('3')
  })

  test('a box closed while it had the focus does not hold it when opened again', async () => {
    const { app, arrive } = await page()
    await click(byTestId(app, 'mock-comment-reply'))
    await fire(app, 'mock-reply-input', 'onFocus')
    await click(byTestId(app, 'mock-reply-cancel'))
    await click(byTestId(app, 'mock-comment-reply'))
    await arrive(4)
    expect(shown(app)).toBe('4')
  })

  test('a comment on the whole mock saved while a version waits is on the version that was shown', async () => {
    const { app, arrive, post } = await page()
    await composing(app)
    await arrive(4)
    await click(byTestId(app, 'mock-composer-save'))
    expect(post).toHaveBeenCalledWith(PATH, { version: 3, body: 'typed' })
  })

  test('does not wait for a draft whose comment is gone', async () => {
    const { app, arrive, setComments } = await page()
    await replying(app)
    setComments([])
    await arrive(4)
    expect(shown(app)).toBe('4')
  })

  test('does not jump back after an older version was chosen, until a newer one arrives', async () => {
    const { app, arrive } = await page()
    await composing(app)
    await arrive(4)
    await choose(app, '2')
    await click(byTestId(app, 'mock-composer-cancel'))
    expect(shown(app)).toBe('2')
    expect(byTestId(app, 'mock-new-version')).toBeDefined()
    await arrive(4)
    expect(shown(app)).toBe('2')
    await arrive(5)
    expect(shown(app)).toBe('5')
  })

  test('treats a ?v= changed outside the select as the person choosing', async () => {
    const { app, arrive, route } = await page()
    await composing(app)
    await arrive(4)
    route.query = { v: '1' }
    await flush()
    await click(byTestId(app, 'mock-composer-cancel'))
    expect(shown(app)).toBe('1')
  })

  test('shows that the agent works on a sent comment, live edit off', async () => {
    const sentAt = '2026-12-24T10:00:00.000Z'
    const open = (): MockDto => ({ ...threeVersions(), threadTurnOpen: true })
    const { app, sources, setDto } = await mountPage({ dto: open, comments: [openComment('c1', { sentAt })] })
    expect(app.textOf(byTestId(app, 'mock-comment-c1'))).toContain('Agent is working on this')
    setDto(threeVersions())
    threadEvent(sources[0])
    await flush()
    expect(app.textOf(byTestId(app, 'mock-comment-c1'))).not.toContain('Agent is working on this')
  })
})

describe('mock viewer page: unfinished text', () => {
  const press = async (app: Mounted, testid: string, isComposing = false): Promise<void> => {
    (byTestId(app, testid).props.onKeydown as (event: unknown) => void)({ key: 'Escape', isComposing, stopPropagation: () => undefined })
    await flush()
  }
  const asked = { title: 'Discard this text?', body: 'What you typed has not been saved.', confirmLabel: 'Discard', destructive: true }
  const boxes: [string, string, string][] = [
    ['new comment', 'mock-comment-whole', 'mock-composer-input'],
    ['reply', 'mock-comment-reply', 'mock-reply-input'],
    ['edit', 'mock-comment-edit', 'mock-edit-input'],
  ]

  test.each(boxes)('Escape in a %s asks before it drops typed text', async (_name, open, box) => {
    let agree = false
    const confirm = jest.fn(async () => agree)
    const { app } = await mountPage({ comments: [openComment('c1')], confirm })
    await click(byTestId(app, open))
    await input(app, box, 'half a thought')

    await press(app, box, true)
    expect(confirm).not.toHaveBeenCalled()
    await press(app, box)
    expect(confirm).toHaveBeenCalledWith(asked)
    expect(byTestId(app, box).props['model-value']).toBe('half a thought')

    agree = true
    await press(app, box)
    expect(maybe(app, box)).toBeUndefined()
  })

  test.each(boxes)('Escape in a %s with nothing typed closes it at once', async (_name, open, box) => {
    const confirm = jest.fn(async () => false)
    const { app } = await mountPage({ comments: [openComment('c1')], confirm })
    await click(byTestId(app, open))
    await press(app, box)
    expect(maybe(app, box)).toBeUndefined()
    expect(confirm).not.toHaveBeenCalled()
  })

  test('leaving the page asks only while there is typed text', async () => {
    type Guard = (to: unknown, from?: unknown) => unknown
    let leave: Guard = () => undefined
    let update: Guard = () => undefined
    const confirm = jest.fn(async () => false)
    const { app } = await mountPage({ confirm, globals: {
      onBeforeRouteLeave: (guard: Guard) => { leave = guard }, onBeforeRouteUpdate: (guard: Guard) => { update = guard },
    } })
    const here = { path: '/acme/mocks/m1', params: { project: 'acme', id: 'm1' } }
    const other = { path: '/acme/mocks/m2', params: { project: 'acme', id: 'm2' } }
    expect(await leave({ path: '/acme' })).toBe(true)
    await click(byTestId(app, 'mock-comment-whole'))
    expect(await leave({ path: '/acme' })).toBe(true)
    await input(app, 'mock-composer-input', 'half a thought')
    expect(await leave({ path: '/acme' })).toBe(false)
    expect(await update(other, here)).toBe(false)
    expect(confirm).toHaveBeenCalledTimes(2)
    // Another version of the same mock keeps the text, and a sign-in redirect must not be held up.
    expect(await update(here, here)).toBe(true)
    expect(await leave({ path: '/login' })).toBe(true)
    expect(confirm).toHaveBeenCalledTimes(2)
  })

  test('Escape beside the text box is kept from the window, where it would close the confirm it opened', async () => {
    const { app } = await mountPage({ confirm: async () => false })
    const stopPropagation = jest.fn()
    const escape = (): void => {
      (byTestId(app, 'mock-viewer').props.onKeydown as (event: unknown) => void)({ key: 'Escape', stopPropagation })
    }
    escape()
    expect(stopPropagation).not.toHaveBeenCalled()
    await click(byTestId(app, 'mock-comment-whole'))
    await input(app, 'mock-composer-input', 'half a thought')
    escape()
    expect(stopPropagation).toHaveBeenCalledTimes(1)
  })

  /** Mounts with typed text and answers the page's own leave guard. */
  const leaving = async (setup: Setup = {}) => {
    let leave: (to: unknown) => unknown = () => undefined
    const confirm = jest.fn(async ({ title }: { title: string }) => title !== asked.title)
    const page = await mountPage({ ...setup, confirm, globals: {
      ...setup.globals, onBeforeRouteLeave: (guard: typeof leave) => { leave = guard },
    } })
    await click(byTestId(page.app, 'mock-comment-whole'))
    await input(page.app, 'mock-composer-input', 'half a thought')
    return { ...page, confirm, leave: () => leave({ path: '/acme' }) }
  }

  test('deleting the mock drops the text with it, so the way out asks nothing more', async () => {
    let answer: unknown
    const page = await leaving({
      permissions: ['mock.read', 'mock.comment', 'mock.manage'],
      globals: { navigateTo: async () => { answer = await page.leave() } },
    })
    await chooseFromMenu(page.app, 'mock-delete')
    expect(page.remove).toHaveBeenCalledWith('/projects/acme/mocks/m1')
    expect(answer).toBe(true)
    expect(page.confirm).toHaveBeenCalledTimes(1)
  })

  test('an archived mock, which shows no box, does not hold anyone up, and a restore brings the text back', async () => {
    const { app, sources, setDto, leave } = await leaving()
    const reread = async (status: MockDto['status']): Promise<void> => {
      setDto({ ...threeVersions(), status })
      threadEvent(sources[0])
      await flush()
    }
    expect(await leave()).toBe(false)
    await reread('ARCHIVED')
    expect(maybe(app, 'mock-composer')).toBeUndefined()
    expect(await leave()).toBe(true)
    await reread('ACTIVE')
    expect(byTestId(app, 'mock-composer-input').props['model-value']).toBe('half a thought')
  })

  test('closing the tab warns only while there is typed text', async () => {
    const { app } = await mountPage()
    const warnings = new Set<unknown>()
    g.window = {
      addEventListener: (type: string, listener: unknown) => { if (type === 'beforeunload') warnings.add(listener) },
      removeEventListener: (_type: string, listener: unknown) => { warnings.delete(listener) },
    }
    await click(byTestId(app, 'mock-comment-whole'))
    expect(warnings.size).toBe(0)
    await input(app, 'mock-composer-input', 'half a thought')
    expect(warnings.size).toBe(1)
    await click(byTestId(app, 'mock-composer-cancel'))
    expect(warnings.size).toBe(0)
    await click(byTestId(app, 'mock-comment-whole'))
    await input(app, 'mock-composer-input', 'again')
    app.unmount()
    mounted = null
    expect(warnings.size).toBe(0)
  })

  test('closing a comment on the whole mock gives the focus back to its own button', async () => {
    const focused: unknown[] = []
    const { app } = await mountPage({ components: { Button: defineComponent({
      inheritAttrs: false,
      setup(_props, { attrs, slots }) {
        const self = getCurrentInstance()
        onMounted(() => { Object.assign(self?.proxy?.$el as object, { focus: () => { focused.push(attrs['data-testid']) } }) })
        return () => h('x-button', { ...attrs, 'data-stub': 'button' }, slots.default?.())
      },
    }) } })
    await click(byTestId(app, 'mock-comment-whole'))
    await click(byTestId(app, 'mock-composer-cancel'))
    expect(focused).toEqual(['mock-comment-whole'])
  })
})

describe('mock viewer page: on a phone', () => {
  const everything = ['mock.read', 'mock.comment', 'mock.manage', 'mock.approve', 'thread.message.send']
  const sheet = (app: Mounted): FakeNode => byTestId(app, 'mock-options')
  const inSheet = (app: Mounted, id: string): boolean => app.find(`[data-testid="${id}"]`, sheet(app)).length === 1
  /** Picks a row and closes the sheet, as the dialog does when it is told to. */
  const pick = async (app: Mounted, id: string): Promise<void> => {
    const row = byTestId(app, id)
    await click(row)
    ;(sheet(app).props.onCloseAutoFocus as (event: unknown) => void)({ preventDefault: () => undefined })
    await flush()
  }
  const approvedV3 = (): MockDto => ({ ...threeVersions(), approvedVersion: 3, approvedBy: { type: 'USER', id: 'u1', name: 'Ann' } } as MockDto)

  test('keeps the comment buttons on the page and moves the rest into the sheet, once each', async () => {
    const { app } = await mountPage({ phone: true, permissions: everything, dto: approvedV3 })
    for (const id of ['mock-comment-mode', 'mock-comments-toggle', 'mock-send']) {
      expect([id, app.find(`[data-testid="${id}"]`, byTestId(app, 'mock-actions')).length]).toEqual([id, 1])
    }
    for (const id of ['mock-live-switch', 'mock-withdraw', 'mock-back-to-thread', 'mock-rename', 'mock-archive', 'mock-delete']) {
      expect([id, inSheet(app, id), app.find(`[data-testid="${id}"]`).length]).toEqual([id, true, 1])
    }
    expect(app.textOf(sheet(app))).toContain('Each send starts a paid agent turn.')
    expect(maybe(app, 'mock-width-390')).toBeUndefined()
    expect(app.textOf(byTestId(app, 'mock-send'))).toBe('Send (0)')
    expect(app.textOf(byTestId(app, 'mock-approval-state'))).toBe('Approved: v3 by Ann')
  })

  test('keeps Approve on the page', async () => {
    const { app } = await mountPage({ phone: true, permissions: everything })
    expect(maybe(app, 'mock-approve')).toBeDefined()
    expect(inSheet(app, 'mock-approve')).toBe(false)
    expect(maybe(app, 'mock-withdraw')).toBeUndefined()
  })

  test('withdraws from the sheet, after asking', async () => {
    const confirm = jest.fn(async () => true)
    const { app, remove } = await mountPage({ phone: true, permissions: everything, dto: approvedV3, confirm })
    await pick(app, 'mock-withdraw')
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(remove).toHaveBeenCalledWith('/projects/acme/mocks/m1/approval?version=3')
  })

  test('a choice waits until the sheet has closed', async () => {
    const { app } = await mountPage({ phone: true, permissions: everything })
    await click(byTestId(app, 'mock-rename'))
    expect(maybe(app, 'mock-rename-input')).toBeUndefined()
    ;(sheet(app).props.onCloseAutoFocus as (event: unknown) => void)({ preventDefault: () => undefined })
    await flush()
    expect(maybe(app, 'mock-rename-input')).toBeDefined()
  })

  test('says on the page that live edit is on, and what it costs', async () => {
    const { app } = await mountPage({
      phone: true, permissions: everything, getThread: async () => ({ createdById: 'u1', costUsd: '1.20', maxCostUsd: '5.00' }),
    })
    expect(maybe(app, 'mock-live-on')).toBeUndefined()
    ;(byTestId(app, 'mock-live-switch').props['onUpdate:checked'] as (v: boolean) => void)(true)
    await flush()
    expect(app.textOf(byTestId(app, 'mock-live-on'))).toBe('Live edit is on')
    expect(inSheet(app, 'mock-live-on')).toBe(false)
    expect(app.find('[data-testid="mock-live-cost"]')).toHaveLength(1)
    expect(inSheet(app, 'mock-live-cost')).toBe(false)
  })

  test('without the right to manage, the sheet still leads back to the thread', async () => {
    const navigateTo = jest.fn(async () => undefined)
    const { app } = await mountPage({ phone: true, permissions: ['mock.read'], creatorId: 'other', globals: { navigateTo } })
    expect(maybe(app, 'mock-rename')).toBeUndefined()
    expect(maybe(app, 'mock-comment-mode')).toBeUndefined()
    await pick(app, 'mock-back-to-thread')
    expect(navigateTo).toHaveBeenCalledWith('/acme/threads/th1')
  })

  /** The dialog around the options: the stub shows its content whether it is open or not. */
  const isOpen = (app: Mounted): unknown =>
    found(app.find('[data-stub="dialog"]').find(dialog => app.find('[data-testid="mock-options"]', dialog).length), 'dialog').props.open

  test('the button opens the sheet; a choice and Close close it, and focus goes back to the button', async () => {
    const { app } = await mountPage({ phone: true, permissions: everything })
    const focus = jest.fn()
    Object.assign(byTestId(app, 'mock-manage-menu'), { focus })
    expect(isOpen(app)).toBe(false)
    await click(byTestId(app, 'mock-manage-menu'))
    expect(isOpen(app)).toBe(true)
    await click(byTestId(app, 'mock-options-close'))
    expect(isOpen(app)).toBe(false)
    ;(sheet(app).props.onCloseAutoFocus as (event: unknown) => void)({ preventDefault: () => undefined })
    expect(focus).toHaveBeenCalledTimes(1)
    await click(byTestId(app, 'mock-manage-menu'))
    await click(byTestId(app, 'mock-rename'))
    expect(isOpen(app)).toBe(false)
  })

  test('a refused send opens the comments, where it is explained', async () => {
    const { app, post } = await mountPage({ phone: true, permissions: everything, comments: [openComment('c1')] })
    expect(String(byTestId(app, 'mock-comments').props.class)).toContain('max-sm:hidden')
    post.mockRejectedValueOnce(new ApiError(1, 'The thread is over its budget', undefined, 409))
    await click(byTestId(app, 'mock-send'))
    expect(app.textOf(byTestId(app, 'mock-comment-error'))).toBe('The thread is over its budget')
    expect(String(byTestId(app, 'mock-comments').props.class)).not.toContain('max-sm:hidden')
  })

  test('closing a comment on an element does not focus the button the comments cover', async () => {
    const { app, say } = await mountPage({ phone: true, permissions: everything })
    await say({ type: 'ready' })
    await click(byTestId(app, 'mock-comment-mode'))
    await say({ type: 'pick', anchor: anchor() })
    const covered = jest.fn()
    Object.assign(byTestId(app, 'mock-comment-mode'), { focus: covered })
    await click(byTestId(app, 'mock-composer-cancel'))
    expect(covered).not.toHaveBeenCalled()
  })

  test('turning the screen keeps an open rename and what was typed', async () => {
    const { app, setPhone } = await mountPage({ phone: true, permissions: everything })
    await pick(app, 'mock-rename')
    await input(app, 'mock-rename-input', 'A better name')
    await setPhone(false)
    expect(maybe(app, 'mock-options')).toBeUndefined()
    expect(byTestId(app, 'mock-rename-input').props['model-value']).toBe('A better name')
  })

  test('turning the screen keeps the text being typed and the frame', async () => {
    const { app, setPhone } = await mountPage({ phone: true, permissions: everything })
    await click(byTestId(app, 'mock-comment-whole'))
    await input(app, 'mock-composer-input', 'half a thought')
    const frame = one(app, 'iframe')
    expect(maybe(app, 'mock-width-390')).toBeUndefined()
    await setPhone(false)
    expect(one(app, 'iframe')).toBe(frame)
    expect(maybe(app, 'mock-width-390')).toBeDefined()
    expect(byTestId(app, 'mock-composer-input').props['model-value']).toBe('half a thought')
  })
})
