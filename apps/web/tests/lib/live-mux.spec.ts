/**
 * US-005 — the client multiplexer: virtual EventSourceLike sources over one physical /api/live connection.
 *
 *   AC-1:  two virtual sources in one tick produce one physical source at the mux URL
 *   AC-2:  a listener on project:web receives project:web/ticket
 *   AC-3:  a listener on me does not receive project:web/ticket
 *   AC-4:  a listener added after the physical source was created receives the next matching event
 *   AC-5:  project:web/@open sets the project:web virtual readyState to 1
 *   AC-6:  that event calls only the project:web onopen, once
 *   AC-7:  project:web/@closed sets readyState 2 and calls onerror once
 *   AC-8:  that event leaves the me virtual readyState unchanged
 *   AC-9:  a URL with no channel returns what deps.createEventSource returned
 *   AC-10: that fallback opens no physical source at /api/live
 *
 * The physical EventSource and the timer are fakes injected through LiveMuxDeps, as the stream clients do.
 */
import { describe, expect, jest, test } from '@jest/globals'
import { createLiveMux, type LiveMuxDeps } from '~/lib/live-mux'
import { EVENT_SOURCE_CLOSED, type EventSourceLike } from '~/lib/project-event-stream'

class FakeEventSource implements EventSourceLike {
  readyState = 0
  onopen: ((ev: unknown) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null
  closed = false
  private listeners: Record<string, Array<(ev: { data: string }) => void>> = {}

  constructor(readonly url: string) {}

  addEventListener(type: string, listener: (ev: { data: string }) => void): void {
    this.listeners = { ...this.listeners, [type]: [...(this.listeners[type] ?? []), listener] }
  }

  close(): void {
    this.closed = true
    this.readyState = EVENT_SOURCE_CLOSED
  }

  /** How many listeners the mux registered on this physical source for one wire event name. */
  listenerCount(name: string): number {
    return (this.listeners[name] ?? []).length
  }

  /** Dispatches one server frame: `event: <name>` with the given `data:` payload. */
  dispatch(name: string, data: string): void {
    for (const listener of this.listeners[name] ?? []) listener({ data })
  }
}

/**
 * A mux over fake physical sources and a fake timer queue.
 * `runTimers()` runs every due timer and returns their delays, in order.
 */
function setup() {
  const physicals: FakeEventSource[] = []
  let timers: Array<{ fn: () => void; ms: number }> = []
  const deps: LiveMuxDeps = {
    createEventSource: (url) => {
      const source = new FakeEventSource(url)
      physicals.push(source)
      return source
    },
    setTimer: (fn, ms) => {
      const timer = { fn, ms }
      timers = [...timers, timer]
      return timer
    },
    clearTimer: (handle) => {
      timers = timers.filter((t) => t !== handle)
    },
  }
  const mux = createLiveMux(deps)
  const runTimers = (): number[] => {
    const due = timers
    timers = []
    due.forEach((t) => t.fn())
    return due.map((t) => t.ms)
  }
  const urls = (): string[] => physicals.map((p) => p.url)
  const latest = (): FakeEventSource => {
    const source = physicals[physicals.length - 1]
    if (!source) throw new Error('no physical source was created')
    return source
  }
  /** The tab's usual pair — the bell's user stream and a project page's stream — opened in one tick. */
  const openBoth = () => {
    const me = mux.createEventSource('/api/me/events')
    const project = mux.createEventSource('/api/projects/web/events')
    runTimers()
    return { me, project }
  }
  return { physicals, mux, runTimers, urls, latest, openBoth }
}

describe('US-005 AC-1: one physical source per tick', () => {
  test('AC-1: two virtual sources in one tick coalesce into one physical /api/live connection', () => {
    const s = setup()

    s.mux.createEventSource('/api/me/events')
    s.mux.createEventSource('/api/projects/web/events')
    // Nothing is opened synchronously: the reconnect waits for the zero-delay timer.
    expect(s.physicals).toHaveLength(0)

    expect(s.runTimers()).toEqual([0])
    expect(s.urls()).toEqual(['/api/live?channel=me&channel=project%3Aweb'])
  })
})

describe('US-005 AC-2/AC-3: channel isolation', () => {
  test('AC-2: a project:web ticket listener receives the project:web/ticket frame data', () => {
    const s = setup()
    const { project } = s.openBoth()
    const onTicket = jest.fn()
    project.addEventListener('ticket', onTicket)

    s.latest().dispatch('project:web/ticket', '{"id":"e1","type":"ticket"}')

    expect(onTicket).toHaveBeenCalledTimes(1)
    expect(onTicket).toHaveBeenCalledWith({ data: '{"id":"e1","type":"ticket"}' })
  })

  test('AC-3: a me ticket listener is not called for a project:web/ticket frame', () => {
    const s = setup()
    const { me, project } = s.openBoth()
    const onMeTicket = jest.fn()
    const onProjectTicket = jest.fn()
    me.addEventListener('ticket', onMeTicket)
    project.addEventListener('ticket', onProjectTicket)

    s.latest().dispatch('project:web/ticket', '{"id":"e1","type":"ticket"}')

    // The frame did reach its own channel, so the me listener's silence is isolation, not a missing dispatch.
    expect(onProjectTicket).toHaveBeenCalledTimes(1)
    expect(onMeTicket).not.toHaveBeenCalled()
  })
})

describe('US-005 AC-4: a listener added after the physical source opened', () => {
  test('AC-4: a late ticket listener receives the next matching physical event', () => {
    const s = setup()
    const { project } = s.openBoth()
    const physical = s.latest()
    // The physical source was created before any ticket listener existed, so it carries none yet.
    expect(physical.listenerCount('project:web/ticket')).toBe(0)

    const onTicket = jest.fn()
    project.addEventListener('ticket', onTicket)
    expect(physical.listenerCount('project:web/ticket')).toBe(1)

    physical.dispatch('project:web/ticket', '{"id":"e2"}')

    expect(onTicket).toHaveBeenCalledTimes(1)
    expect(onTicket).toHaveBeenCalledWith({ data: '{"id":"e2"}' })
  })
})

describe('US-005 AC-5/AC-6: the @open control frame', () => {
  test('AC-5: project:web/@open sets the project:web virtual readyState to 1', () => {
    const s = setup()
    const { project } = s.openBoth()
    expect(project.readyState).toBe(0)

    s.latest().dispatch('project:web/@open', '{}')

    expect(project.readyState).toBe(1)
  })

  test('AC-6: that event calls the project:web onopen once and not the me onopen', () => {
    const s = setup()
    const { me, project } = s.openBoth()
    const onProjectOpen = jest.fn()
    const onMeOpen = jest.fn()
    project.onopen = onProjectOpen
    me.onopen = onMeOpen

    s.latest().dispatch('project:web/@open', '{}')

    expect(onProjectOpen).toHaveBeenCalledTimes(1)
    expect(onMeOpen).not.toHaveBeenCalled()
  })
})

describe('US-005 AC-7/AC-8: the @closed control frame', () => {
  test('AC-7: project:web/@closed sets readyState 2 and calls onerror once', () => {
    const s = setup()
    const { project } = s.openBoth()
    const onProjectError = jest.fn()
    project.onerror = onProjectError
    s.latest().dispatch('project:web/@open', '{}')

    s.latest().dispatch('project:web/@closed', '{"status":403}')

    expect(project.readyState).toBe(EVENT_SOURCE_CLOSED)
    expect(onProjectError).toHaveBeenCalledTimes(1)
  })

  test('AC-8: that event leaves the me virtual readyState unchanged', () => {
    const s = setup()
    const { me } = s.openBoth()
    s.latest().dispatch('me/@open', '{}')
    s.latest().dispatch('project:web/@open', '{}')
    expect(me.readyState).toBe(1)

    s.latest().dispatch('project:web/@closed', '{"status":403}')

    expect(me.readyState).toBe(1)
  })
})

describe('US-005 AC-9/AC-10: a URL with no channel', () => {
  const LOGS_URL = '/api/projects/web/fleet/jobs/j1/logs'

  test('AC-9: the fallback returns the object deps.createEventSource returned for that URL', () => {
    const s = setup()

    const fallback = s.mux.createEventSource(LOGS_URL)

    expect(s.urls()).toEqual([LOGS_URL])
    expect(fallback).toBe(s.physicals[0])
  })

  test('AC-10: the fallback schedules no reconnect and opens no /api/live source', () => {
    const s = setup()

    s.mux.createEventSource(LOGS_URL)

    expect(s.runTimers()).toEqual([])
    expect(s.urls().filter((url) => url.startsWith('/api/live'))).toEqual([])
  })
})

/**
 * Supplementary coverage of the other half of the channel-set rule the brief states for this story: a close is
 * coalesced the same way an open is, a repeated close is a no-op, and a set with no channels opens no physical source.
 */
describe('US-005: closing a virtual source', () => {
  test('a close in its own tick replaces the connection with one carrying the remaining channel', () => {
    const s = setup()
    const { project } = s.openBoth()

    project.close()
    expect(s.runTimers()).toEqual([0])

    expect(s.urls()).toEqual(['/api/live?channel=me&channel=project%3Aweb', '/api/live?channel=me'])
    expect(s.physicals[0].closed).toBe(true)
  })

  test('closing every virtual source in one tick opens no physical source at all', () => {
    const s = setup()
    const me = s.mux.createEventSource('/api/me/events')
    const project = s.mux.createEventSource('/api/projects/web/events')
    s.runTimers()

    me.close()
    me.close()
    project.close()
    expect(s.runTimers()).toEqual([0])

    expect(s.urls()).toEqual(['/api/live?channel=me&channel=project%3Aweb'])
    expect(s.physicals[0].closed).toBe(true)
  })
})

/** Supplementary coverage: the usual order, where a stream client subscribes before the first tick opens the wire. */
describe('US-005: a listener added before the connection opens', () => {
  test('it receives the next matching physical event', () => {
    const s = setup()
    s.mux.createEventSource('/api/me/events')
    const project = s.mux.createEventSource('/api/projects/web/events')
    const onTicket = jest.fn()
    const onOtherTicket = jest.fn()
    project.addEventListener('ticket', onTicket)
    project.addEventListener('ticket', onOtherTicket)

    s.runTimers()
    s.latest().dispatch('project:web/ticket', '{"id":"e0"}')

    expect(onTicket).toHaveBeenCalledWith({ data: '{"id":"e0"}' })
    // Two virtual listeners share one wire registration.
    expect(onOtherTicket).toHaveBeenCalledWith({ data: '{"id":"e0"}' })
    expect(s.latest().listenerCount('project:web/ticket')).toBe(1)
  })

  test('a second listener of the same type added after the open shares that one wire registration', () => {
    const s = setup()
    const { project } = s.openBoth()
    const first = jest.fn()
    const second = jest.fn()

    project.addEventListener('ticket', first)
    project.addEventListener('ticket', second)
    s.latest().dispatch('project:web/ticket', '{"id":"e3"}')

    expect(first).toHaveBeenCalledTimes(1)
    expect(second).toHaveBeenCalledTimes(1)
    expect(s.latest().listenerCount('project:web/ticket')).toBe(1)
  })
})

/**
 * Branch fix B2: a source its channel's `@closed` frame already marked closed stays in the mux's source list,
 * because `close()` returned early on that state. The stream client closes that very source in its terminal
 * path, so nothing ever released it: the object and its listeners outlived the stream, and a physical failure
 * could call its `onerror` again after the client had closed it.
 */
describe('US-005: a source the @closed frame already closed', () => {
  test('B2: close() releases it, so a later physical failure cannot reach it again', () => {
    const s = setup()
    const { project } = s.openBoth()
    const onProjectError = jest.fn()
    project.onerror = onProjectError
    s.latest().dispatch('project:web/@closed', '{"status":429}')
    expect(project.readyState).toBe(EVENT_SOURCE_CLOSED)
    expect(onProjectError).toHaveBeenCalledTimes(1)

    // The stream client's terminal path closes the source it was handed; that close must release it.
    project.close()

    const physical = s.latest()
    physical.readyState = EVENT_SOURCE_CLOSED
    physical.onerror?.({})
    expect(onProjectError).toHaveBeenCalledTimes(1)
  })
})
