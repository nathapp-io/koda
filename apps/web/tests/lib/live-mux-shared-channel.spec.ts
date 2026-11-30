/** US-006 — virtual sources sharing one mux channel. */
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
    this.listeners[type] = [...(this.listeners[type] ?? []), listener]
  }

  close(): void {
    this.closed = true
    this.readyState = EVENT_SOURCE_CLOSED
  }

  dispatch(type: string, data = '{}'): void {
    for (const listener of this.listeners[type] ?? []) listener({ data })
  }
}

function setup(onCreate: () => void = () => {}) {
  const physicals: FakeEventSource[] = []
  let timers: Array<() => void> = []
  const mux = createLiveMux({
    createEventSource: (url): EventSourceLike => {
      onCreate()
      const source = new FakeEventSource(url)
      physicals.push(source)
      return source
    },
    setTimer: (fn) => {
      timers.push(fn)
      return fn
    },
    clearTimer: (handle) => { timers = timers.filter((fn) => fn !== handle) },
  } satisfies LiveMuxDeps)
  const runTimers = () => {
    const pending = timers
    timers = []
    pending.forEach((fn) => fn())
  }
  const latest = () => {
    const source = physicals[physicals.length - 1]
    if (!source) throw new Error('expected a physical source')
    return source
  }
  return { mux, physicals, runTimers, latest }
}

const PROJECT_URL = '/api/projects/web/events'

describe('US-006: several virtual sources share a channel', () => {
  test('AC-1: both sources receive a physical project:web/ticket event', () => {
    const s = setup()
    const first = s.mux.createEventSource(PROJECT_URL)
    const second = s.mux.createEventSource(PROJECT_URL)
    const firstTicket = jest.fn()
    const secondTicket = jest.fn()
    first.addEventListener('ticket', firstTicket)
    second.addEventListener('ticket', secondTicket)
    s.runTimers()

    s.latest().dispatch('project:web/ticket', '{"id":"e1"}')

    expect(firstTicket).toHaveBeenCalledTimes(1)
    expect(firstTicket).toHaveBeenCalledWith({ data: '{"id":"e1"}' })
    expect(secondTicket).toHaveBeenCalledTimes(1)
    expect(secondTicket).toHaveBeenCalledWith({ data: '{"id":"e1"}' })
  })

  test('AC-2: both sources get onopen for project:web/@open', () => {
    const s = setup()
    const first = s.mux.createEventSource(PROJECT_URL)
    const second = s.mux.createEventSource(PROJECT_URL)
    const firstOpen = jest.fn()
    const secondOpen = jest.fn()
    first.onopen = firstOpen
    second.onopen = secondOpen
    s.runTimers()

    s.latest().dispatch('project:web/@open')

    expect(first.readyState).toBe(1)
    expect(second.readyState).toBe(1)
    expect(firstOpen).toHaveBeenCalledTimes(1)
    expect(secondOpen).toHaveBeenCalledTimes(1)
  })

  test('AC-3: closing one of two sources does not reconnect the channel', () => {
    const s = setup()
    const first = s.mux.createEventSource(PROJECT_URL)
    s.mux.createEventSource(PROJECT_URL)
    s.runTimers()

    first.close()
    s.runTimers()

    expect(s.physicals).toHaveLength(1)
    expect(s.latest().closed).toBe(false)
  })

  test('AC-4: the remaining source still receives ticket events after its peer closes', () => {
    const s = setup()
    const first = s.mux.createEventSource(PROJECT_URL)
    const remaining = s.mux.createEventSource(PROJECT_URL)
    const firstTicket = jest.fn()
    const remainingTicket = jest.fn()
    first.addEventListener('ticket', firstTicket)
    remaining.addEventListener('ticket', remainingTicket)
    s.runTimers()
    first.close()
    s.runTimers()

    s.latest().dispatch('project:web/ticket', '{"id":"e2"}')

    expect(firstTicket).toHaveBeenCalledTimes(0)
    expect(remainingTicket).toHaveBeenCalledTimes(1)
    expect(remainingTicket).toHaveBeenCalledWith({ data: '{"id":"e2"}' })
  })

  test('AC-5: a join after @open reconnects once on the same URL', () => {
    const s = setup()
    s.mux.createEventSource(PROJECT_URL)
    s.runTimers()
    const oldPhysical = s.latest()
    oldPhysical.dispatch('project:web/@open')

    s.mux.createEventSource(PROJECT_URL)
    s.runTimers()

    expect(oldPhysical.closed).toBe(true)
    expect(s.physicals).toHaveLength(2)
    expect(s.latest().url).toBe(oldPhysical.url)
  })

  test('AC-6: the new source becomes open on the replacement @open', () => {
    const s = setup()
    s.mux.createEventSource(PROJECT_URL)
    s.runTimers()
    s.latest().dispatch('project:web/@open')
    const newSource = s.mux.createEventSource(PROJECT_URL)
    s.runTimers()

    const onopen = jest.fn()
    newSource.onopen = onopen
    s.latest().dispatch('project:web/@open')

    expect(newSource.readyState).toBe(1)
    expect(onopen).toHaveBeenCalledTimes(1)
  })

  test('AC-7: existing owner gets reset and error before replacement source creation', () => {
    const order: string[] = []
    const s = setup(() => { if (order.length) order.push('created') })
    const first = s.mux.createEventSource(PROJECT_URL)
    s.runTimers()
    s.latest().dispatch('project:web/@open')
    const onerror = jest.fn(() => {
      expect(first.readyState).toBe(0)
      order.push('error')
    })
    first.onerror = onerror
    const oldPhysical = s.latest()
    s.mux.createEventSource(PROJECT_URL)
    s.runTimers()

    expect(first.readyState).toBe(0)
    expect(onerror).toHaveBeenCalledTimes(1)
    expect(oldPhysical.closed).toBe(true)
    expect(order).toEqual(['error', 'created'])
  })

  test('AC-8: @closed calls each open owner onerror once', () => {
    const s = setup()
    const first = s.mux.createEventSource(PROJECT_URL)
    const second = s.mux.createEventSource(PROJECT_URL)
    const firstError = jest.fn()
    const secondError = jest.fn()
    first.onerror = firstError
    second.onerror = secondError
    s.runTimers()

    s.latest().dispatch('project:web/@closed', '{"status":403}')

    expect(first.readyState).toBe(EVENT_SOURCE_CLOSED)
    expect(second.readyState).toBe(EVENT_SOURCE_CLOSED)
    expect(firstError).toHaveBeenCalledTimes(1)
    expect(secondError).toHaveBeenCalledTimes(1)
  })
})
