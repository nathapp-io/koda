import { afterEach, describe, expect, jest, test } from '@jest/globals'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { LiveMux } from '~/lib/live-mux'
import type { EventSourceLike } from '~/lib/project-event-stream'

/**
 * US-009: the per-tab multiplexer singleton. The mux itself (US-005..US-008) is framework-free and takes its
 * physical `EventSource` factory and timers as dependencies; this module supplies the browser's, so the tests
 * here install a global `EventSource` stub exactly as the composable specs do.
 */
class StubEventSource implements EventSourceLike {
  static instances: StubEventSource[] = []
  readyState = 0
  closed = false
  onopen: ((ev: unknown) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null
  private listeners = new Map<string, (ev: { data: string }) => void>()

  constructor(readonly url: string) {
    StubEventSource.instances.push(this)
  }

  addEventListener(type: string, listener: (ev: { data: string }) => void): void {
    this.listeners.set(type, listener)
  }

  close(): void {
    this.closed = true
  }

  /** Deliver one SSE frame under its wire name (`channel/type`), as the mux route would. */
  emit(type: string, data: unknown = {}): void {
    this.listeners.get(type)?.({ data: JSON.stringify(data) })
  }
}

const g = globalThis as Record<string, unknown>

/**
 * A fresh instance of `composables/useLiveMux.ts`. The multiplexer is a module singleton, so each test needs
 * its own module instance; `mountSfc` instantiates every imported module afresh, which is why the probe specs
 * hand one module instance to all the composables through an alias.
 */
function freshLiveMuxModule(): { useLiveMux: () => LiveMux } {
  jest.resetModules()
  return require(webFile('composables', 'useLiveMux.ts')) as { useLiveMux: () => LiveMux }
}

/** The mux coalesces channel-set changes with a zero-delay timer: give the real timer a turn to fire. */
const waitForTimer = async (): Promise<void> => {
  await new Promise((resolve) => { setTimeout(resolve, 5) })
}

/**
 * Every thread read resolves at once, so each thread load finishes before the zero-delay connect timer; the
 * settle helper below then waits for that timer, which is when the shared connection is constructed.
 */
function apiStub(): jest.Mock<(path: string) => Promise<unknown>> {
  return jest.fn(async (path: string) => {
    if (path === '/projects/web/threads/th1') return { id: 'th1', title: 'Plan the auth flow' }
    if (path === '/projects/web/threads/th1/messages') return { items: [] }
    if (path === '/threads/t1') return { id: 't1', kind: 'WORKSPACE', title: 'Plan the rollout' }
    if (path === '/threads/t1/messages') return { items: [] }
    throw new Error(`unexpected path ${path}`)
  })
}

/** The Jest environment is `node`: the real poller reads `window`/`document`, so the probe gets an inert one. */
const POLLING_MODULE = {
  useVisiblePolling: () => ({
    start: () => undefined,
    stop: () => undefined,
    runNow: async () => undefined,
    isActive: () => true,
  }),
}

/** Lets the composables mount, the thread reads settle, and the mux's zero-delay connect timer fire. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => { setImmediate(resolve) })
  await waitForTimer()
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => { setImmediate(resolve) })
}

interface ProbeMount {
  app: ReturnType<typeof mountSfc>
  /** Every physical EventSource the tab constructed, in order. */
  sources: () => StubEventSource[]
  urls: () => string[]
}

/**
 * Mounts the probe with one multiplexer module instance shared by all four composables, which is what the
 * alias is for: `mountSfc` instantiates every imported module afresh, so without it each composable would get
 * its own singleton and its own connection.
 */
async function mountProbe(props: Record<string, unknown>): Promise<ProbeMount> {
  g.EventSource = StubEventSource
  g.useApi = () => ({ $api: { get: apiStub(), post: jest.fn(), patch: jest.fn() } })
  g.useAuth = () => ({ refresh: jest.fn(async () => true), refreshSession: jest.fn(async () => 'ok') })
  const app = mountSfc(webFile('tests', 'fixtures', 'live-streams-probe.vue'), {
    props,
    alias: {
      '~/composables/useLiveMux': freshLiveMuxModule(),
      '~/composables/useVisiblePolling': POLLING_MODULE,
    },
    globals: { useApi: g.useApi, useAuth: g.useAuth },
  })
  await settle()
  return {
    app,
    sources: () => StubEventSource.instances,
    urls: () => StubEventSource.instances.map((source) => source.url),
  }
}

describe('useLiveMux (US-009): the per-tab singleton', () => {
  afterEach(() => {
    StubEventSource.instances = []
    delete g.EventSource
  })

  test('AC-1: useLiveMux() returns the same object on two calls in one module instance', () => {
    const { useLiveMux } = freshLiveMuxModule()

    expect(useLiveMux()).toBe(useLiveMux())
  })

  test('AC-2: with no global EventSource the zero-delay connect timer creates no physical source and throws nothing', async () => {
    delete g.EventSource
    const { useLiveMux } = freshLiveMuxModule()

    const source = useLiveMux().createEventSource('/api/me/events')
    expect(source.readyState).toBe(0)
    // The connect timer is what would construct the physical EventSource. With none in the environment a
    // construction attempt can only throw (a ReferenceError inside the timer, which fails this test).
    await waitForTimer()
    expect(source.readyState).toBe(0)
    expect(g.EventSource).toBeUndefined()
  })

  test('resolves the global EventSource when it opens a physical source, not when the module loads', async () => {
    delete g.EventSource
    const mux = freshLiveMuxModule().useLiveMux()
    mux.createEventSource('/api/me/events')
    await waitForTimer()
    expect(StubEventSource.instances).toHaveLength(0)

    // Installed after the singleton was created: the lookup happens at open time, so this connection opens.
    g.EventSource = StubEventSource
    mux.createEventSource('/api/projects/web/events')
    await waitForTimer()

    expect(StubEventSource.instances.map((source) => source.url))
      .toEqual(['/api/live?channel=me&channel=project%3Aweb'])
  })
})

describe('useLiveMux (#610): follows the page lifecycle in a browser', () => {
  afterEach(() => {
    StubEventSource.instances = []
    delete g.EventSource
    delete g.window
  })

  /** The Jest environment is `node`: a minimal `window` that records and fires page lifecycle listeners. */
  function installWindow() {
    const listeners: Record<string, Array<(ev: { persisted?: boolean }) => void>> = {}
    g.window = {
      addEventListener: (type: string, listener: (ev: { persisted?: boolean }) => void) => {
        listeners[type] = [...(listeners[type] ?? []), listener]
      },
    }
    const fire = (type: string, ev: { persisted?: boolean }) => {
      for (const listener of listeners[type] ?? []) listener(ev)
    }
    return { listeners, fire }
  }

  test('binds pagehide and pageshow once, however often the singleton is read', () => {
    const w = installWindow()
    const { useLiveMux } = freshLiveMuxModule()
    useLiveMux()
    useLiveMux()
    expect(w.listeners.pagehide).toHaveLength(1)
    expect(w.listeners.pageshow).toHaveLength(1)
  })

  test('pagehide closes the physical connection and a back/forward restore reopens it', async () => {
    g.EventSource = StubEventSource
    const w = installWindow()
    const mux = freshLiveMuxModule().useLiveMux()
    mux.createEventSource('/api/me/events')
    await waitForTimer()
    expect(StubEventSource.instances).toHaveLength(1)

    w.fire('pagehide', { persisted: true })
    expect(StubEventSource.instances[0]?.closed).toBe(true)

    w.fire('pageshow', { persisted: true })
    await waitForTimer()
    expect(StubEventSource.instances.map((source) => source.url))
      .toEqual(['/api/live?channel=me', '/api/live?channel=me'])
  })

  test('without a window (SSR) it binds nothing and throws nothing', () => {
    delete g.window
    const { useLiveMux } = freshLiveMuxModule()
    expect(() => useLiveMux()).not.toThrow()
  })
})

const THREE_CHANNELS = '/api/live?channel=me&channel=project%3Aweb&channel=thread%3Aweb%3Ath1'
const TWO_CHANNELS = '/api/live?channel=me&channel=project%3Aweb'

describe('useLiveMux (US-009): every live stream in the tab rides one connection', () => {
  afterEach(() => {
    StubEventSource.instances = []
    delete g.EventSource
    delete g.useApi
    delete g.useAuth
  })

  test('AC-3: the bell and a project page share one /api/live connection carrying both channels', async () => {
    const { app, urls } = await mountProbe({ user: true, projectSlug: 'web' })

    expect(urls()).toEqual([TWO_CHANNELS])

    app.unmount()
  })

  test('AC-4: a project thread joins the same connection instead of opening its own', async () => {
    const { app, urls } = await mountProbe({ user: true, projectSlug: 'web', threadId: 'th1', showThread: true })

    expect(urls()).toEqual([THREE_CHANNELS])

    app.unmount()
  })

  test('AC-5: a workspace thread joins the bell on one connection', async () => {
    const { app, urls } = await mountProbe({ user: true, workspaceThreadId: 't1' })

    expect(urls()).toEqual(['/api/live?channel=me&channel=workspace-thread%3At1'])

    app.unmount()
  })

  test('AC-6: leaving the thread closes the three-channel connection', async () => {
    const { app, sources } = await mountProbe({ user: true, projectSlug: 'web', threadId: 'th1', showThread: true })
    expect(sources().map((source) => source.url)).toEqual([THREE_CHANNELS])
    const threeChannels = sources()[0]
    expect(threeChannels.closed).toBe(false)

    app.setProps({ showThread: false })
    await settle()

    expect(threeChannels.closed).toBe(true)

    app.unmount()
  })

  test('AC-7: the re-trigger reconnects the remaining channels and leaves one open connection', async () => {
    const { app, sources } = await mountProbe({ user: true, projectSlug: 'web', threadId: 'th1', showThread: true })

    app.setProps({ showThread: false })
    await settle()

    expect(sources().map((source) => source.url)).toEqual([THREE_CHANNELS, TWO_CHANNELS])
    expect(sources()[sources().length - 1].closed).toBe(false)
    expect(sources().filter((source) => !source.closed)).toHaveLength(1)

    app.unmount()
  })

  test('AC-8: a fleet_job frame on the project channel reaches useProjectEvents’ onFleetJob once', async () => {
    const { app, sources } = await mountProbe({ user: true, projectSlug: 'web' })
    const payload = {
      id: 'e1',
      type: 'fleet_job',
      projectId: 'p1',
      jobId: 'j1',
      state: 'RUNNING',
      at: '2026-11-30T00:00:00.000Z',
    }

    sources()[0].emit('project:web/fleet_job', payload)
    await settle()

    const probe = app.one('[data-testid="live-streams-probe"]')
    expect(JSON.parse(String(probe?.props['data-fleet-jobs']))).toEqual([payload])

    app.unmount()
  })

  test('AC-9: a notification frame on the me channel calls the useUserEvents callback', async () => {
    const { app, sources } = await mountProbe({ user: true, projectSlug: 'web' })
    expect(Number(app.one('[data-testid="live-streams-probe"]')?.props['data-user-events'])).toBe(0)

    sources()[0].emit('me/notification', {
      id: 'n1',
      type: 'notification',
      userId: 'u1',
      at: '2026-11-30T00:00:00.000Z',
    })
    await settle()

    expect(Number(app.one('[data-testid="live-streams-probe"]')?.props['data-user-events'])).toBe(1)

    app.unmount()
  })

  test('AC-10: a ready frame on the thread channel makes the thread controller live', async () => {
    const { app, sources } = await mountProbe({ user: true, projectSlug: 'web', threadId: 'th1', showThread: true })
    expect(app.one('[data-testid="thread-live"]')?.props['data-live']).toBe('false')

    sources()[0].emit('thread:web:th1/ready')
    await settle()

    expect(app.one('[data-testid="thread-live"]')?.props['data-live']).toBe('true')

    app.unmount()
  })
})
