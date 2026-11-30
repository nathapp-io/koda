import { describe, expect, jest, test } from '@jest/globals'
import { createLiveMux } from '~/lib/live-mux'
import { createProjectEventStream } from '~/lib/project-event-stream'
import { createThreadEventStream } from '~/lib/thread-event-stream'
import type { EventSourceLike } from '~/lib/project-event-stream'

class FakeEventSource implements EventSourceLike {
  readyState = 0
  onopen: ((ev: unknown) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null
  closed = false
  private listeners: Record<string, Array<(ev: { data: string }) => void>> = {}
  constructor(readonly url: string) {}
  addEventListener(type: string, listener: (ev: { data: string }) => void): void {
    this.listeners[type] = [...(this.listeners[type] ?? []), listener]
  }
  close(): void { this.closed = true; this.readyState = 2 }
  dispatch(type: string, data = '{}'): void {
    for (const listener of this.listeners[type] ?? []) listener({ data })
  }
  transientError(): void { this.readyState = 0; this.onerror?.({}) }
  terminalError(): void { this.readyState = 2; this.onerror?.({}) }
}

function setup() {
  const physicals: FakeEventSource[] = []
  let timers: Array<() => void> = []
  const mux = createLiveMux({
    createEventSource: (url) => {
      const source = new FakeEventSource(url)
      physicals.push(source)
      return source
    },
    setTimer: (fn) => { timers.push(fn); return fn },
    clearTimer: (handle) => { timers = timers.filter(fn => fn !== handle) },
  })
  return {
    mux,
    physicals,
    runTimers: () => { const due = timers; timers = []; due.forEach(fn => fn()) },
  }
}

const streamDeps = (mux: ReturnType<typeof setup>['mux']) => ({
  createEventSource: mux.createEventSource,
  refreshAuth: async () => 'ok' as const,
  setTimer: () => 1,
  clearTimer: () => {},
})

/** Lets the stream client's async recovery (auth refresh, then reopen) run to its end. */
const flushPromises = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve) })

describe('US-008 live mux transport errors', () => {
  test('AC-1, AC-2: transient error reaches only virtual sources that are not closed', () => {
    const s = setup()
    const me = s.mux.createEventSource('/api/me/events')
    const project = s.mux.createEventSource('/api/projects/web/events')
    const closedProject = s.mux.createEventSource('/api/projects/other/events')
    s.runTimers()
    const meError = jest.fn()
    const projectError = jest.fn()
    const closedProjectError = jest.fn()
    me.onerror = meError
    project.onerror = projectError
    closedProject.onerror = closedProjectError
    s.physicals[0]?.dispatch('project:other/@closed')
    expect(closedProject.readyState).toBe(2)
    expect(closedProjectError).toHaveBeenCalledTimes(1)

    s.physicals[0]?.transientError()
    expect(me.readyState).toBe(0)
    expect(meError).toHaveBeenCalledTimes(1)
    expect(project.readyState).toBe(0)
    expect(projectError).toHaveBeenCalledTimes(1)
    expect(closedProject.readyState).toBe(2)
    expect(closedProjectError).toHaveBeenCalledTimes(1)
  })

  test('AC-3, AC-4: terminal error closes every virtual source without autonomous replacement', () => {
    const s = setup()
    const me = s.mux.createEventSource('/api/me/events')
    const project = s.mux.createEventSource('/api/projects/web/events')
    const closedProject = s.mux.createEventSource('/api/projects/other/events')
    s.runTimers()
    const meError = jest.fn()
    const projectError = jest.fn()
    const closedProjectError = jest.fn()
    me.onerror = meError
    project.onerror = projectError
    closedProject.onerror = closedProjectError
    s.physicals[0]?.dispatch('project:other/@closed')
    expect(closedProject.readyState).toBe(2)
    expect(closedProjectError).toHaveBeenCalledTimes(1)

    s.physicals[0]?.terminalError()
    expect([me.readyState, project.readyState, closedProject.readyState]).toEqual([2, 2, 2])
    expect(meError).toHaveBeenCalledTimes(1)
    expect(projectError).toHaveBeenCalledTimes(1)
    expect(closedProjectError).toHaveBeenCalledTimes(2)
    s.runTimers()
    expect(s.physicals).toHaveLength(1)
  })

  test('AC-5: project stream resyncs once on open after a channel-set reconnect', () => {
    const s = setup()
    const onResync = jest.fn()
    const stream = createProjectEventStream('/api/projects/web/events', { onResync }, streamDeps(s.mux))
    s.runTimers()
    s.physicals[0]?.dispatch('project:web/@open')
    const me = s.mux.createEventSource('/api/me/events')
    s.runTimers()
    me.close()
    s.runTimers()
    const latest = s.physicals.at(-1)
    latest?.dispatch('project:web/@open')
    expect(onResync).toHaveBeenCalledTimes(1)
    stream.close()
  })

  test('AC-6, AC-7: thread ready marks live and resyncs once', () => {
    const s = setup()
    const onLiveChange = jest.fn()
    const onResync = jest.fn()
    const stream = createThreadEventStream('/api/projects/web/threads/th1/events', { onLiveChange, onResync }, streamDeps(s.mux))
    s.runTimers()
    const physical = s.physicals[0]
    physical?.dispatch('thread:web:th1/@open')
    physical?.dispatch('thread:web:th1/ready')
    expect(onLiveChange).toHaveBeenCalledTimes(1)
    expect(onLiveChange).toHaveBeenCalledWith(true)
    expect(onResync).toHaveBeenCalledTimes(1)
    stream.close()
  })

  test('AC-8: listeners registered before replacement receive matching events afterwards', () => {
    const s = setup()
    const me = s.mux.createEventSource('/api/me/events')
    const ticket = jest.fn()
    me.addEventListener('ticket', ticket)
    s.runTimers()
    s.mux.createEventSource('/api/projects/web/events')
    s.runTimers()
    s.physicals.at(-1)?.dispatch('me/@open')
    s.physicals.at(-1)?.dispatch('me/ticket', 'payload')
    expect(ticket).toHaveBeenCalledTimes(1)
    expect(ticket).toHaveBeenCalledWith({ data: 'payload' })
  })

  test('AC-9: thread stream catches up on ready after channel-set reconnect', () => {
    const s = setup()
    const onLiveChange = jest.fn()
    const onResync = jest.fn()
    const stream = createThreadEventStream('/api/projects/web/threads/th1/events', { onLiveChange, onResync }, streamDeps(s.mux))
    s.runTimers()
    s.physicals[0]?.dispatch('thread:web:th1/@open')
    s.physicals[0]?.dispatch('thread:web:th1/ready')
    s.mux.createEventSource('/api/me/events')
    s.runTimers()
    const replacement = s.physicals.at(-1)
    replacement?.dispatch('thread:web:th1/@open')
    replacement?.dispatch('thread:web:th1/ready')
    expect(onResync).toHaveBeenCalledTimes(2)
    expect(onLiveChange.mock.calls.filter(([live]) => live === true)).toHaveLength(2)
    stream.close()
  })

  test('AC-10: a new source after terminal failure starts a fresh physical connection', () => {
    const s = setup()
    const me = s.mux.createEventSource('/api/me/events')
    s.runTimers()
    s.physicals[0]?.terminalError()
    expect(s.physicals).toHaveLength(1)
    const project = s.mux.createEventSource('/api/projects/web/events')
    s.runTimers()
    expect(s.physicals).toHaveLength(2)
    expect(s.physicals[1]?.url).toBe('/api/live?channel=project%3Aweb')
    me.close()
    project.close()
  })
})

/**
 * Branch fix B1: a channel whose upstream is refused before its `@open` (`@closed` 429/502) stays in the
 * connection's channel set, so the stream client's reopen joined a channel the physical source already
 * carried without its `@open` ever coming — no branch of `createEventSource` scheduled a replacement
 * connection and the channel stayed dead while the others kept streaming.
 */
describe('live mux recovery after a refused upstream', () => {
  test('B1: a channel refused before @open reconnects when its stream client reopens a virtual source', async () => {
    const s = setup()
    const streamTimers: Array<() => void> = []
    const onResync = jest.fn()
    const stream = createProjectEventStream('/api/projects/web/events', { onResync }, {
      createEventSource: s.mux.createEventSource,
      refreshAuth: async () => 'ok' as const,
      setTimer: (fn) => { streamTimers.push(fn); return fn },
      clearTimer: () => {},
    })
    const me = s.mux.createEventSource('/api/me/events')
    s.runTimers()
    expect(s.physicals.map((source) => source.url)).toEqual(['/api/live?channel=me&channel=project%3Aweb'])

    // The bell's channel is healthy; the project's upstream is refused before it ever opened.
    const first = s.physicals[0]
    if (!first) throw new Error('expected an initial physical source')
    first.dispatch('me/@open')
    first.dispatch('project:web/@closed', '{"status":429}')
    expect(s.physicals).toHaveLength(1)

    // The project stream client's terminal path: backoff, auth refresh, reopen of a virtual source.
    const due = streamTimers.splice(0)
    due.forEach((fn) => fn())
    await flushPromises()
    s.runTimers()

    // The retry needs a replacement connection: the refused channel never got its @open on the old one.
    expect(s.physicals.map((source) => source.url)).toEqual([
      '/api/live?channel=me&channel=project%3Aweb',
      '/api/live?channel=me&channel=project%3Aweb',
    ])
    expect(first.closed).toBe(true)
    const replacement = s.physicals[1]
    if (!replacement) throw new Error('expected a replacement physical source')

    replacement.dispatch('project:web/@open')
    expect(onResync).toHaveBeenCalledTimes(1)
    // The healthy channel reconnected too and comes back live on its own @open.
    replacement.dispatch('me/@open')
    expect(me.readyState).toBe(1)
    stream.close()
  })

  test('B1: a channel refused with 502 also recovers on the replacement connection', async () => {
    const s = setup()
    const streamTimers: Array<() => void> = []
    const stream = createProjectEventStream('/api/projects/web/events', { onResync: jest.fn() }, {
      createEventSource: s.mux.createEventSource,
      refreshAuth: async () => 'ok' as const,
      setTimer: (fn) => { streamTimers.push(fn); return fn },
      clearTimer: () => {},
    })
    s.runTimers()
    s.physicals[0]?.dispatch('project:web/@closed', '{"status":502}')

    streamTimers.splice(0).forEach((fn) => fn())
    await flushPromises()
    s.runTimers()

    expect(s.physicals).toHaveLength(2)
    expect(s.physicals[1]?.closed).toBe(false)
    stream.close()
  })
})
