import { afterEach, describe, expect, jest, test } from '@jest/globals'
import { reactive, nextTick } from 'vue'
import { loadSfc, mountSfc, webFile } from '../helpers/mount-sfc'
import type { FakeNode, Mounted } from '../helpers/mount-sfc'
import { enI18n, uiStubs } from '../helpers/fleet-harness'
import { ApiError } from '~/composables/useApi'
import { buildMockSrcdoc } from '~/lib/mock-frame'
import type { EventSourceLike } from '~/lib/project-event-stream'
import type { MockDto, MockVersionDto } from '~/lib/mock-types'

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
  openComments: 0, unsentComments: 0, threadArchived: false,
})

const htmlOf = (n: number): string => `<p>version ${n}</p>`
const threeVersions = (): MockDto => mockDto([version(3), version(2), version(1, { expired: true })])

interface Setup {
  dto?: () => MockDto
  query?: Record<string, string>
  getMock?: () => Promise<MockDto>
  getContent?: (n: number) => Promise<string>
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
    return setup.getMock ? setup.getMock() : dto
  })
  const route = reactive({ params: { project: 'acme', id: 'm1' }, query: { ...(setup.query ?? {}) } as Record<string, string> })
  const replace = jest.fn(async (to: { query: Record<string, string> }) => { route.query = to.query })
  g.EventSource = class {}
  const useI18n = enI18n
  const globals = {
    useI18n,
    useApi: () => ({ $api: { get } }),
    useRoute: () => route,
    useRouter: () => ({ replace }),
    useAuth: () => ({ refreshSession: async () => 'ok' }),
  }
  const app = mountSfc(pageFile, {
    globals,
    components: {
      ...stubs,
      FleetMocksMockFrame: loadSfc(webFile('components', 'fleet', 'mocks', 'MockFrame.vue'), globals),
    },
    fleetComponents: ['FleetNativeSelect'],
    alias: {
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
  return { app, get, replace, route, sources, setDto: (next: MockDto) => { dto = next } }
}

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
  const onClick = node.props.onClick as () => void
  onClick()
  await flush()
}
const apiError = (status: number) => new ApiError(status, 'nope', undefined, status)

afterEach(() => {
  mounted?.unmount()
  mounted = null
  delete g.EventSource
})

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
