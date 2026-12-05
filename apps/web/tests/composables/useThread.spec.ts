import { afterEach, describe, expect, jest, test } from '@jest/globals'
import { ref } from 'vue'
import { mountSfc, webFile } from '../helpers/mount-sfc'
import type { EventSourceLike } from '~/lib/project-event-stream'
import type { ChatMessageDto, ThreadDetailDto } from '~/lib/thread-types'

const THREAD_PATH = '/projects/web/threads/th1'
const MESSAGES_PATH = '/projects/web/threads/th1/messages'

/**
 * Global EventSource stub: records every physical URL it was constructed with, and every frame the test
 * asks the stream to deliver. Since US-009 the tab's streams ride the multiplexer, so the one physical
 * source is `/api/live` and its frames are named `<channel>/<type>`.
 */
class StubEventSource implements EventSourceLike {
  static instances: StubEventSource[] = []
  readyState = 0
  onopen: ((ev: unknown) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null
  private listeners = new Map<string, (ev: { data: string }) => void>()

  constructor(readonly url: string) {
    StubEventSource.instances.push(this)
  }

  addEventListener(type: string, listener: (ev: { data: string }) => void): void {
    this.listeners.set(type, listener)
  }

  close(): void {}

  /** Deliver one SSE frame of `type` (the browser's dispatch), as the API's stream would. */
  emit(type: string, data: unknown = {}): void {
    this.listeners.get(type)?.({ data: JSON.stringify(data) })
  }
}

const thread = (overrides: Record<string, unknown> = {}): ThreadDetailDto => ({
  id: 'th1',
  repoId: 'r1',
  baseRef: 'main',
  feature: 'f1',
  title: 'Plan the auth flow',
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
  sendRefusal: null,
  ...overrides,
})

/** One transcript message (the API's ChatMessageDto shape the probe renders). */
const chatMessage = (overrides: Record<string, unknown> = {}): ChatMessageDto => ({
  id: 'm1',
  seq: 1,
  jobId: 'j1',
  turnId: 't1',
  role: 'assistant',
  authorUserId: 'u1',
  clientMessageId: null,
  content: 'Partial response',
  toolSummary: null,
  status: 'streaming',
  errorReason: null,
  usage: null,
  costUsd: null,
  costSource: null,
  createdAt: '2026-10-14T00:00:00.000Z',
  ...overrides,
})

/**
 * The review's delayed-subscription server (finding 11): the thread and its messages answer from state
 * the test can move, so the turn can finish *after* the initial GET and *before* the subscription.
 */
function threadServer(
  initial: ChatMessageDto[],
  finished: ChatMessageDto[],
): { get: jest.Mock; finishTurn: () => void } {
  let items = initial
  const get = jest.fn(async (path: string) => {
    if (path === THREAD_PATH) return thread()
    if (path === MESSAGES_PATH) return { items }
    throw new Error(`unexpected path ${path}`)
  })
  return { get, finishTurn: () => { items = finished } }
}

const g = globalThis as Record<string, unknown>

const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => { setImmediate(resolve) })
  // US-009: the mux coalesces the channel set with a zero-delay timer, so the physical source exists only
  // after a real timer turn — `setImmediate` alone can return before it fires.
  await new Promise((resolve) => { setTimeout(resolve, 5) })
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => { setImmediate(resolve) })
}

/** The one physical connection the thread's channel rides (US-009: the tab's multiplexer). */
const THREAD_STREAM_URL = '/api/live?channel=thread%3Aweb%3Ath1'

describe('useThread (US-003)', () => {
  afterEach(() => {
    StubEventSource.instances = []
    delete g.EventSource
    delete g.useApi
    delete g.useAuth
  })

  test('US-003 AC06: mounted useThread opens one EventSource on the thread events route via createThreadEventStream', async () => {
    const get = jest.fn(async (path: string) => {
      if (path === THREAD_PATH) return thread()
      if (path === MESSAGES_PATH) return { items: [] }
      throw new Error(`unexpected path ${path}`)
    })
    g.EventSource = StubEventSource
    g.useApi = () => ({ $api: { get, post: jest.fn(), patch: jest.fn() } })
    g.useAuth = () => ({ refresh: jest.fn(async () => true), refreshSession: jest.fn(async () => 'ok') })

    const app = mountSfc(webFile('tests', 'fixtures', 'thread-client-probe.vue'), {
      globals: { useApi: g.useApi, useAuth: g.useAuth },
    })
    await settle()

    expect(StubEventSource.instances.map(source => source.url)).toEqual([THREAD_STREAM_URL])
    expect(get).toHaveBeenCalledWith(THREAD_PATH)
    expect(get).toHaveBeenCalledWith(MESSAGES_PATH, { query: { afterSeq: '0', limit: '200' } })

    app.unmount()
  })

  test('US-007 AC-14: a terminal stream error recovers through useAuth().refreshSession', async () => {
    const get = jest.fn(async (path: string) => {
      if (path === THREAD_PATH) return thread()
      if (path === MESSAGES_PATH) return { items: [] }
      throw new Error(`unexpected path ${path}`)
    })
    const refresh = jest.fn(async () => false)
    const refreshSession = jest.fn(async () => 'unauthorized')
    g.EventSource = StubEventSource
    g.useApi = () => ({ $api: { get, post: jest.fn(), patch: jest.fn() } })
    g.useAuth = () => ({ refresh, refreshSession })

    const app = mountSfc(webFile('tests', 'fixtures', 'thread-client-probe.vue'), {
      globals: { useApi: g.useApi, useAuth: g.useAuth },
    })
    await settle()
    expect(StubEventSource.instances).toHaveLength(1)

    const source = StubEventSource.instances[0]
    source.readyState = 2 // EVENT_SOURCE_CLOSED: a terminal failure, not a transient drop
    jest.useFakeTimers()
    try {
      source.onerror?.({})
      // The refresh waits for the 1 s backoff, so a navigating page never sends it.
      expect(refreshSession).not.toHaveBeenCalled()
      // The mux re-evaluates the channel set on a zero-delay timer once the stream closed.
      jest.advanceTimersByTime(1)
      jest.advanceTimersByTime(1000)
      // Any timer the recovery path armed has now run, so the instance count below is final.
      jest.advanceTimersByTime(1)
    }
    finally {
      jest.useRealTimers()
    }
    await settle()

    expect(refreshSession).toHaveBeenCalledTimes(1)
    // The session is gone, so the stream stops instead of reopening; the boolean wrapper is unused.
    expect(refresh).not.toHaveBeenCalled()
    expect(StubEventSource.instances).toHaveLength(1)

    app.unmount()
  })
})

describe('useThread (US-003): failed loads recover without another stream', () => {
  afterEach(() => {
    StubEventSource.instances = []
    delete g.EventSource
    delete g.useApi
    delete g.useAuth
  })

  test.each([403, 404])('AC-1/AC-2: HTTP %i is classified as unavailable without exposing a detail', async (status) => {
    const get = jest.fn(async () => { throw Object.assign(new Error('forbidden'), { statusCode: status }) })
    g.EventSource = StubEventSource
    g.useApi = () => ({ $api: { get, post: jest.fn(), patch: jest.fn() } })
    g.useAuth = () => ({ refresh: jest.fn(async () => true), refreshSession: jest.fn(async () => 'ok') })
    const app = mountSfc(webFile('tests', 'fixtures', 'thread-client-probe.vue'), {
      globals: { useApi: g.useApi, useAuth: g.useAuth },
    })
    await settle()
    expect(app.one('[data-testid="thread-unavailable"]')).toBeDefined()
    expect(app.one('[data-testid="thread-retry"]')).toBeUndefined()
    expect(app.text()).not.toContain('Plan the auth flow')
    expect(StubEventSource.instances).toHaveLength(1)
    app.unmount()
  })

  test('AC-5: retrying failed initial detail uses one subscription', async () => {
    let detailReads = 0
    const get = jest.fn(async (path: string) => {
      if (path === THREAD_PATH) {
        detailReads += 1
        if (detailReads === 1) throw Object.assign(new Error('unavailable'), { statusCode: 503 })
        return thread({ title: 'Recovered thread' })
      }
      if (path === MESSAGES_PATH) return { items: [] }
      throw new Error(`unexpected path ${path}`)
    })
    g.EventSource = StubEventSource
    g.useApi = () => ({ $api: { get, post: jest.fn(), patch: jest.fn() } })
    g.useAuth = () => ({ refresh: jest.fn(async () => true), refreshSession: jest.fn(async () => 'ok') })
    const app = mountSfc(webFile('tests', 'fixtures', 'thread-client-probe.vue'), {
      globals: { useApi: g.useApi, useAuth: g.useAuth },
    })
    await settle()
    expect(app.one('[data-testid="thread-load-failed"]')).toBeDefined()
    expect(StubEventSource.instances).toHaveLength(1)

    const retry = app.one('[data-testid="thread-retry"]')
    expect(retry).toBeDefined()
    if (retry?.props.onClick) (retry.props.onClick as () => void)()
    await settle()
    expect(app.text()).toContain('Recovered thread')
    expect(app.one('[data-testid="thread-load-failed"]')).toBeUndefined()
    expect(StubEventSource.instances).toHaveLength(1)
    app.unmount()
  })

  test('AC-6: a valid live thread reload clears the error from the failed initial load', async () => {
    let detailReads = 0
    const get = jest.fn(async (path: string) => {
      if (path === THREAD_PATH) {
        detailReads += 1
        if (detailReads === 1) throw Object.assign(new Error('unavailable'), { statusCode: 503 })
        return thread({ title: 'Live recovery' })
      }
      if (path === MESSAGES_PATH) return { items: [] }
      throw new Error(`unexpected path ${path}`)
    })
    g.EventSource = StubEventSource
    g.useApi = () => ({ $api: { get, post: jest.fn(), patch: jest.fn() } })
    g.useAuth = () => ({ refresh: jest.fn(async () => true), refreshSession: jest.fn(async () => 'ok') })
    const app = mountSfc(webFile('tests', 'fixtures', 'thread-client-probe.vue'), {
      globals: { useApi: g.useApi, useAuth: g.useAuth },
    })
    await settle()
    expect(app.one('[data-testid="thread-load-failed"]')).toBeDefined()
    StubEventSource.instances[0].emit('thread:web:th1/thread', { id: 'event-1', threadId: 'th1', type: 'thread', at: '2026-10-14T00:00:00.000Z' })
    await settle()
    expect(app.text()).toContain('Live recovery')
    expect(app.one('[data-testid="thread-load-failed"]')).toBeUndefined()
    app.unmount()
  })
})

describe('useThread (US-003): the adapter’s own failure shapes are classified', () => {
  /**
   * ofetch's non-2xx contract: an error carrying `status` and the parsed envelope under `data`. This is the
   * shape the page really receives — the earlier fixtures hand-made `{ statusCode }`, which is neither what
   * `useApi` throws nor what it throws *for* an enveloped answer (an `ApiError` whose `code` is the envelope
   * `ret`: a refused permission is `40003`, not 403).
   */
  function failingFetch(status: number, body: unknown) {
    return jest.fn(async () => {
      throw Object.assign(new Error('Request failed'), { status, data: body })
    })
  }

  async function mountOverRealAdapter(): Promise<ReturnType<typeof mountSfc>> {
    const useApiModule = await import(webFile('composables', 'useApi.ts'))
    // The real adapter reads the locale and the fetch instance from the Nuxt auto-import scope.
    g.useI18n = () => ({ locale: ref('en') })
    g.useRuntimeConfig = () => ({ public: { apiBaseUrl: '/api' }, apiInternalUrl: 'http://localhost:3100' })
    g.EventSource = StubEventSource
    g.useAuth = () => ({ refresh: jest.fn(async () => true), refreshSession: jest.fn(async () => 'ok') })
    return mountSfc(webFile('tests', 'fixtures', 'thread-client-probe.vue'), {
      globals: { useApi: useApiModule.useApi, useAuth: g.useAuth },
    })
  }

  afterEach(() => {
    StubEventSource.instances = []
    delete g.EventSource
    delete g.useApi
    delete g.useAuth
    delete g.useI18n
    delete g.useRuntimeConfig
    delete g.$fetch
  })

  test.each([
    [403, { ret: 40003, message: 'permissions' }],
    [404, { ret: 404, message: 'threads.notFound' }],
  ])('AC-1/AC-2: an enveloped %i answered through useApi is unavailable, not retryable', async (status, body) => {
    g.$fetch = failingFetch(status, body)
    const app = await mountOverRealAdapter()
    await settle()

    expect(app.one('[data-testid="thread-unavailable"]')).toBeDefined()
    expect(app.one('[data-testid="thread-load-failed"]')).toBeUndefined()
    expect(app.one('[data-testid="thread-retry"]')).toBeUndefined()
    expect(app.text()).not.toContain('Plan the auth flow')
    // The failed initial read must still leave the one live subscription (US-002/US-003 seam).
    expect(StubEventSource.instances).toHaveLength(1)
    app.unmount()
  })

  test('AC-3: a transient 503 through useApi is retryable rather than unavailable', async () => {
    g.$fetch = failingFetch(503, { ret: 50000, message: 'downstream down' })
    const app = await mountOverRealAdapter()
    await settle()

    expect(app.one('[data-testid="thread-load-failed"]')).toBeDefined()
    expect(app.one('[data-testid="thread-unavailable"]')).toBeUndefined()
    expect(app.one('[data-testid="thread-retry"]')).toBeDefined()
    app.unmount()
  })

  test.each([
    ['a normalized forbidden ApiError', 40003],
    ['an HTTP-status forbidden ApiError', 403],
    ['a normalized missing ApiError', 404],
    ['the mirrored missing code', 40004],
  ])('AC-1/AC-2: %s is unavailable', async (_label, code) => {
    const useApiModule = await import(webFile('composables', 'useApi.ts'))
    const get = jest.fn(async () => { throw new useApiModule.ApiError(code, 'refused') })
    g.EventSource = StubEventSource
    g.useApi = () => ({ $api: { get, post: jest.fn(), patch: jest.fn() } })
    g.useAuth = () => ({ refresh: jest.fn(async () => true), refreshSession: jest.fn(async () => 'ok') })
    const app = mountSfc(webFile('tests', 'fixtures', 'thread-client-probe.vue'), {
      globals: { useApi: g.useApi, useAuth: g.useAuth },
    })
    await settle()

    expect(app.one('[data-testid="thread-unavailable"]')).toBeDefined()
    expect(app.one('[data-testid="thread-load-failed"]')).toBeUndefined()
    app.unmount()
  })
})

describe('useThread (US-002): the ready frame catches up the initial GET-to-subscription gap', () => {
  afterEach(() => {
    StubEventSource.instances = []
    delete g.EventSource
    delete g.useApi
    delete g.useAuth
  })

  /** Mounts the project probe over `finishTurn()`-able server state (the review's delayed-subscription case). */
  async function mountDelayedSubscription(): Promise<{
    app: ReturnType<typeof mountSfc>
    server: ReturnType<typeof threadServer>
  }> {
    const server = threadServer(
      [chatMessage()],
      [chatMessage({ status: 'complete', content: 'Final response' })],
    )
    g.EventSource = StubEventSource
    g.useApi = () => ({ $api: { get: server.get, post: jest.fn(), patch: jest.fn() } })
    g.useAuth = () => ({ refresh: jest.fn(async () => true), refreshSession: jest.fn(async () => 'ok') })
    const app = mountSfc(webFile('tests', 'fixtures', 'thread-client-probe.vue'), {
      globals: { useApi: g.useApi, useAuth: g.useAuth },
    })
    await settle()
    return { app, server }
  }

  test('US-002 AC-1: a turn that finished between the initial GET and the subscription is reconciled when ready arrives', async () => {
    const { app, server } = await mountDelayedSubscription()
    try {
      // The initial GET saw the turn mid-stream; the composer is waiting on it.
      expect(app.one('[data-message="m1"]')?.props['data-status']).toBe('streaming')
      expect(app.text()).toContain('Partial response')
      expect(server.get.mock.calls.filter(([path]) => path === MESSAGES_PATH)).toHaveLength(1)

      // The runner finishes after the snapshot and before the server accepts the subscription.
      server.finishTurn()
      const source = StubEventSource.instances[0]
      expect(source.url).toBe(THREAD_STREAM_URL)
      source.emit('thread:web:th1/ready')
      await settle()

      // The ready frame itself reconciled the thread and its messages: no reconnect needed.
      expect(server.get.mock.calls.filter(([path]) => path === MESSAGES_PATH)).toHaveLength(2)
      expect(app.one('[data-message="m1"]')?.props['data-status']).toBe('complete')
      expect(app.text()).toContain('Final response')
    } finally {
      app.unmount()
    }
  })

  // thread-steer US-007: a running turn no longer blocks a send — the message steers that turn or waits for the next
  // one — so the composer stays open and what heals on the ready frame is the turn state itself.
  test('US-002 AC-2, US-007: the composer stays open while the turn state heals after ready reconciles the finished turn', async () => {
    const { app, server } = await mountDelayedSubscription()
    try {
      expect(app.one('[data-testid="composer"]')?.props.disabled).toBe(false)
      expect(app.one('[data-testid="composer"]')?.props['data-turn-running']).toBe(true)

      server.finishTurn()
      StubEventSource.instances[0].emit('thread:web:th1/ready')
      await settle()

      expect(app.one('[data-testid="composer"]')?.props.disabled).toBe(false)
      expect(app.one('[data-testid="composer"]')?.props['data-turn-running']).toBe(false)
    } finally {
      app.unmount()
    }
  })
})